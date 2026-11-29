import { checkedSetJSON } from './persist';
import { clearPersistStatus, hasPersistFailure, reportPersistFailure } from './persistStatus';
import { loadJSON } from './storage';
import { Chess } from 'chess.js';
import { CRITICAL_CLASSES, verifyReportAgainstGame, type GameReport, type MoveClass } from './review';
import type { GameRecord } from './types';
import { normalizeSrRecord, scheduleSr, type SrGrade, type SrRecord } from './trainingStore';

/* ============================================================
   mistakeLab — Personal Mistake Lab (Gambit 2.0, milestone 1).

   Turns VERIFIED mistakes from the user's actual games into
   resumable, spaced-repetition practice. Everything here derives
   from data that already exists: the Review cache (`gambit.review.
   <gameId>` — a real engine GameReport) plus the game record. The
   lab NEVER runs its own evaluation and NEVER invents a best
   move — an exercise exists only where a review already judged
   the position with a critical classification AND recorded the
   engine's best move.

   Persistence: gambit.mistakeLab.v1 through checkedSetJSON with
   persistStatus reporting (durable, user-mourned data — the PR-A
   convention). A lost lab write must surface in the banner.
   ============================================================ */

export const MISTAKE_LAB_KEY = 'mistakeLab.v1'; // storage layer adds the gambit. prefix

/** interval (days) at which an exercise is honestly "mastered" */
export const MASTERED_INTERVAL_DAYS = 21;

/** per game, keep only the worst N mistakes (highest cpl) */
export const MAX_PER_GAME = 6;

export interface LabExercise {
  /** `${gameId}:${ply}` — content-stable identity */
  id: string;
  gameId: string;
  opponent: string;
  playedAt: number;
  /** ply index within the game (0-based, matches report.reviews) */
  ply: number;
  /** exact position BEFORE the decision */
  fenBefore: string;
  side: 'w' | 'b';
  /** what the player actually played */
  playedSan: string;
  /** the engine's best move at that position (from the review cache) */
  bestSan: string;
  classification: Extract<MoveClass, 'inaccuracy' | 'mistake' | 'miss' | 'blunder'>;
  cpl: number;
  createdAt: number;
  attempts: number;
  solved: number;
  lastPracticed: number | null;
  sr: SrRecord;
}

export interface LabSession {
  /** UNIQUE session identity (time+random at start; a deterministic
      content fingerprint for legacy sessions) — the stale-action guards
      compare THIS, never a millisecond timestamp */
  id: string;
  /** exercise ids in this session's queue */
  queue: string[];
  index: number;
  startedAt: number;
  /** ids resolved so far in THIS session, with their outcomes */
  results: { id: string; outcome: 'clean' | 'after-wrong' | 'assisted' }[];
  /** in-progress attempt flags per unresolved exercise — persisted so a
      reload mid-exercise cannot turn a bungled start into a clean solve */
  flags: Record<string, { assisted: boolean; firstTry: boolean }>;
}

export interface MistakeLabState {
  version: 1;
  /** optimistic-concurrency generation: bumped by EVERY durable write, so a
      stale tab holding an older snapshot is detected instead of silently
      overwriting newer data (deletions, resets, fresher progress). */
  gen: number;
  exercises: LabExercise[];
  /** interrupted session — resumable */
  session: LabSession | null;
  /** when a harvest last ran (for "last synced" copy) */
  lastHarvestAt: number | null;
}

export function emptyLabState(): MistakeLabState {
  return { version: 1, gen: 0, exercises: [], session: null, lastHarvestAt: null };
}

/** A brand-new exercise schedule: immediately due, no history. */
function freshSrRecord(now: number): SrRecord {
  return { due: now, interval: 0, reps: 0, ease: 2.5, lapses: 0, lastResult: null };
}

/** An exercise is only usable when its ESSENTIAL fields are real: a
    loadable before-position, a valid side, a KNOWN critical
    classification, a finite non-negative CPL, and a best move that is
    actually LEGAL in that position (an unplayable answer is an
    unsolvable exercise). Malformed exercises are QUARANTINED — dropped
    individually, never discarding their valid siblings. */
function isUsableLabExercise(x: unknown): x is LabExercise {
  if (!x || typeof x !== 'object') return false;
  const v = x as Partial<LabExercise>;
  if (typeof v.id !== 'string' || v.id.length === 0) return false;
  if (typeof v.gameId !== 'string' || v.gameId.length === 0) return false;
  if (typeof v.fenBefore !== 'string') return false;
  if (v.side !== 'w' && v.side !== 'b') return false;
  if (typeof v.playedSan !== 'string' || v.playedSan.length === 0) return false;
  if (typeof v.bestSan !== 'string' || v.bestSan.length === 0) return false;
  if (typeof v.classification !== 'string' || !(CRITICAL_CLASSES as string[]).includes(v.classification)) return false;
  if (typeof v.cpl !== 'number' || !Number.isFinite(v.cpl) || v.cpl < 0) return false;
  let position: Chess;
  try {
    position = new Chess(v.fenBefore);
  } catch {
    return false; // an unloadable position would crash the runner board
  }
  // the exercise side must MATCH the position's turn: a black-flagged
  // exercise in a white-to-move position enables the wrong color on the
  // runner board while the move probe keeps enforcing the FEN's turn —
  // an exercise that can never be completed
  if (position.turn() !== v.side) return false;
  try {
    const attempted = position.move(v.bestSan);
    // CANONICAL parity with the harvest boundary (same contract): grading
    // is exact-SAN, so a legal-but-noncanonical stored answer (a dropped
    // check/mate suffix, long notation) would be an exercise that no
    // correct play can ever solve
    if (!attempted || attempted.san !== v.bestSan) return false;
  } catch {
    return false;
  }
  return true;
}

function normalizeState(raw: unknown): MistakeLabState {
  if (!raw || typeof raw !== 'object') return emptyLabState();
  const state = raw as Partial<MistakeLabState>;
  if (!Array.isArray(state.exercises)) return emptyLabState();
  // a progress counter is a finite NON-NEGATIVE INTEGER — anything else
  // (fractional, negative, non-numeric) is corrupt and reads as zero
  const counter = (n: unknown): number =>
    typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : 0;
  const exercises = state.exercises
    .filter(isUsableLabExercise)
    .map((x) => {
      const attempts = counter(x.attempts);
      return {
        ...x,
        // THE normalization boundary for every rendered or arithmetically
        // consumed field: the UI interpolates opponent and ply directly
        // (`vs {opponent} · move {floor(ply/2)+1}`), so a malformed
        // object/array value here would throw "Objects are not valid as a
        // React child" or render NaN. Non-essential fields are safely
        // normalized (the exercise survives); only ESSENTIAL fields
        // (identity, position, answer) quarantine via isUsableLabExercise.
        opponent: typeof x.opponent === 'string' ? x.opponent : '',
        ply: typeof x.ply === 'number' && Number.isInteger(x.ply) && x.ply >= 0 ? x.ply : 0,
        playedAt: typeof x.playedAt === 'number' && Number.isFinite(x.playedAt) ? x.playedAt : 0,
        createdAt: typeof x.createdAt === 'number' && Number.isFinite(x.createdAt) ? x.createdAt : 0,
        attempts,
        // solved can never exceed attempts — a corrupted claim is capped at
        // the (repaired) attempt count, never allowed to stand alone
        solved: Math.min(counter(x.solved), attempts),
        lastPracticed: typeof x.lastPracticed === 'number' ? x.lastPracticed : null,
        // an unreadable schedule means "unknown, treat as due now" — honest
        sr: normalizeSrRecord(x.sr) ?? freshSrRecord(0),
      };
    });
  // the session object survives when its QUEUE is an array; the cursor
  // itself is validated (and recovered) by sanitizeSession below
  const session =
    state.session && Array.isArray(state.session.queue)
      ? {
          ...state.session,
          // identity: a persisted id survives verbatim; a LEGACY session
          // (pre-id) gets a deterministic content fingerprint — stable
          // across loads, so guards captured on one load still match
          id: typeof state.session.id === 'string' && state.session.id.length > 0 ? state.session.id : sessionId(sessionFingerprint(state.session)),
          results: Array.isArray(state.session.results) ? state.session.results : [],
          flags: state.session.flags && typeof state.session.flags === 'object' ? state.session.flags : {},
        }
      : null;
  // a persisted session may reference exercises that failed normalization
  // (corrupt/partial write) — without sanitizing, the page would deadlock:
  // an active session whose current exercise can never render
  const saneSession = sanitizeSession(session, exercises);
  return {
    version: 1,
    gen: counter(state.gen),
    exercises,
    session: saneSession,
    lastHarvestAt: typeof state.lastHarvestAt === 'number' ? state.lastHarvestAt : null,
  };
}

export function loadLab(): MistakeLabState {
  return normalizeState(loadJSON<unknown>(MISTAKE_LAB_KEY, emptyLabState()));
}

/** The generation currently on disk (-1 when unreadable or malformed —
    only a well-formed non-negative integer counts; anything else makes the
    next save self-heal by writing a fresh integer generation). */
function diskGen(): number {
  try {
    const raw = localStorage.getItem(`gambit.${MISTAKE_LAB_KEY}`);
    if (raw === null) return -1;
    const parsed = JSON.parse(raw) as { gen?: unknown } | null;
    return parsed && typeof parsed === 'object' && typeof parsed.gen === 'number' && Number.isInteger(parsed.gen) && parsed.gen >= 0
      ? parsed.gen
      : -1;
  } catch {
    return -1;
  }
}

/** ------------------------------------------------------------------
    REAL cross-tab write coordination. localStorage alone cannot serialize
    writers (check-then-write is not atomic across tabs), so every lab
    mutation runs inside a Web Locks API mutex on the lab key: a second
    tab's conflicting mutation WAITS instead of interleaving.

    FAIL-CLOSED: where the Lock Manager is missing (older browsers) or
    refuses the request, NO durable mutation runs unlocked — an
    unavailable lock must never silently reintroduce the exact race the
    mutex exists to prevent. Callers preserve existing data, surface the
    actionable error through the persist-status banner, and read-only
    paths (loading, export) stay available.
    ------------------------------------------------------------------ */
const LAB_LOCK_NAME = 'gambit.mistakeLab.v1';

interface LockManagerLike {
  request<R>(name: string, callback: () => R | Promise<R>): Promise<R>;
}

/** Raised (and reported to the persist-status banner) when safe
    coordination cannot be established: the mutation did NOT run and the
    existing data is untouched. */
export class LabLockUnavailableError extends Error {
  constructor() {
    super('Safe concurrent editing is unavailable in this browser, so this change was NOT saved to protect your data. Use a current browser to make lab changes.');
    this.name = 'LabLockUnavailableError';
  }
}

export function webLocksAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as Navigator & { locks?: LockManagerLike }).locks;
}

/** Run `fn` while holding the lab's cross-tab mutex — or FAIL CLOSED: an
    unavailable/refused lock rejects with LabLockUnavailableError and `fn`
    is NEVER executed unlocked. An error thrown by `fn` ITSELF propagates
    untouched — the callback must never be re-run (a failed restore running
    twice is worse than failing once). */
export function withLabLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const locks = (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManagerLike }).locks : undefined) as
    | LockManagerLike
    | undefined;
  if (!locks || typeof locks.request !== 'function') {
    return Promise.reject(new LabLockUnavailableError());
  }
  let started = false;
  return locks
    .request(LAB_LOCK_NAME, () => {
      started = true;
      return fn();
    })
    .catch((lockError: unknown) => {
      if (started) throw lockError; // the CALLBACK failed — propagate, never re-run
      throw new LabLockUnavailableError(); // the request was refused — fail closed
    });
}

/** Verified, generation-checked write (PR-A convention + cross-tab safety).
    A snapshot read BEFORE another tab's write is REJECTED here instead of
    silently overwriting that write — the caller rebases through mutateLab.
    MUST be called while holding the lab lock (public saveLab wraps it).
    Returns the state that is now durable-truth (caller refreshes from it). */
function saveLabUnlocked(state: MistakeLabState): { ok: boolean; state: MistakeLabState } {
  const current = diskGen();
  if (current !== -1 && state.gen !== current) {
    // stale snapshot: never overwrite newer durable data
    return { ok: false, state: loadLab() };
  }
  const res = checkedSetJSON(MISTAKE_LAB_KEY, { ...state, gen: state.gen + 1 });
  if (res.ok) {
    clearPersistStatus(`gambit.${MISTAKE_LAB_KEY}`);
    return { ok: true, state: normalizeState({ ...state, gen: state.gen + 1 }) };
  }
  reportPersistFailure(res.kind, `gambit.${MISTAKE_LAB_KEY}`, 'mistake lab', res.detail);
  return { ok: false, state };
}

/** Locked public write — for whole-state writers that computed their state
    OUTSIDE a mutation (emergency/legacy paths). Prefer mutateLab. FAILS
    CLOSED when the lock is unavailable: nothing is written, the existing
    data stands, and the failure is surfaced through the persist banner. */
export async function saveLab(state: MistakeLabState): Promise<{ ok: boolean; state: MistakeLabState }> {
  try {
    return await withLabLock(() => saveLabUnlocked(state));
  } catch (e) {
    if (e instanceof LabLockUnavailableError) {
      reportPersistFailure('lock', `gambit.${MISTAKE_LAB_KEY}`, 'mistake lab', e.message);
      return { ok: false, state: loadLab() };
    }
    throw e;
  }
}

export interface MutateResult {
  ok: boolean;
  /** TRUE only when THIS operation's content was durably committed. A no-op
      (the durable state already reflects the op's result, or the op's own
      guards refused to act on a stale world) commits NOTHING — callers that
      present success to the user MUST require this flag. */
  committed: boolean;
  state: MistakeLabState;
  /** why the mutation did not commit ('lock-unavailable' = fail-closed: the
      Web Locks mutex could not be established, so NOTHING ran) */
  reason?: 'lock-unavailable';
}

/** THE single write path for every lab mutation. The whole read → operation
    → generation-checked save runs INSIDE the lab's Web Lock, so two tabs'
    conflicting mutations are SERIALIZED (the second reads what the first
    wrote) instead of racing a non-atomic check-then-write. The operation is
    applied to a freshly read state; a rejected save rebases (bounded
    retries). The returned `committed` flag distinguishes a genuinely
    durable commit from a no-op. FAILS CLOSED when the lock cannot be
    established: the operation never runs, the data stands, and the failure
    is surfaced through the persist banner. */
export async function mutateLab(operation: (state: MistakeLabState) => MistakeLabState): Promise<MutateResult> {
  try {
    return await withLabLock(async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = loadLab();
        const next = operation(current);
        if (next === current) return { ok: true, committed: false, state: current }; // the op acted on nothing durable
        // the generation is WRITE-PATH infrastructure: it is stamped from the
        // freshly read state, so an operation may build a wholesale-new state
        // (a profile reset, a restore) without knowing about generations
        const res = saveLabUnlocked({ ...next, gen: current.gen });
        if (res.ok) return { ok: true, committed: true, state: res.state };
      }
      // safely rejected after bounded retries — the durable state stands
      return { ok: false, committed: false, state: loadLab() };
    });
  } catch (e) {
    if (e instanceof LabLockUnavailableError) {
      reportPersistFailure('lock', `gambit.${MISTAKE_LAB_KEY}`, 'mistake lab', e.message);
      return { ok: false, committed: false, state: loadLab(), reason: 'lock-unavailable' };
    }
    throw e;
  }
}

/* ---------------- harvest ---------------- */

export interface HarvestResult {
  state: MistakeLabState;
  /** exercises ADDED by this harvest */
  added: number;
  /** decisions whose metadata refreshed (SR progress preserved) */
  updated: number;
  /** decisions whose position/answer changed (progress reset) */
  changed: number;
  /** decisions no longer eligible (removed) */
  removed: number;
  /** games scanned (those with a review cache) */
  gamesScanned: number;
  /** games whose cached review could not be verified against the record */
  gamesRejected: number;
}

function exerciseId(gameId: string, ply: number): string {
  return `${gameId}:${ply}`;
}

function isCritical(c: MoveClass): c is LabExercise['classification'] {
  return (CRITICAL_CLASSES as string[]).includes(c);
}

/**
 * Extract lab exercises from ONE completed game + its cached review.
 * Only plies whose classification is critical AND whose cached eval
 * carries a real engine best move (different from the played move)
 * become exercises. The game's SAN list is replayed to produce the
 * exact before-positions; a replay that diverges from the cached
 * report aborts the game's harvest (never fabricate alignment).
 */
export type GameHarvestStatus = 'ok' | 'rejected';

export interface GameHarvest {
  /** 'rejected' = the cached review could not be verified against the game
      record (length/evals mismatch, illegal replay, or SAN/color drift) —
      distinguishable from a clean game with no eligible mistakes */
  status: GameHarvestStatus;
  exercises: LabExercise[];
}

export function harvestFromGame(record: GameRecord, report: GameReport, now: number, opts: { cap?: number } = {}): GameHarvest {
  // ONE shared, chess-backed verification (review.ts): lengths agree,
  // every stored move replays legally (noncanonical spellings allowed),
  // and each cached review names the same canonical move + mover color.
  // No chess validation is duplicated here.
  const verification = verifyReportAgainstGame(report, record.moves, record.initialFen);
  if (!verification.ok || !verification.fensBefore) return { status: 'rejected', exercises: [] };
  const fensBefore = verification.fensBefore;
  // the full replay verified — candidates are filtered from trusted data:
  const candidates: LabExercise[] = [];
  for (let ply = 0; ply < record.moves.length; ply++) {
    const review = report.reviews[ply];
    const evalBefore = report.evals[ply];
    if (!evalBefore?.bestSan) continue; // no verified best move -> no exercise
    // a personal-mistake lab trains THE PLAYER's decisions only
    if (review.color !== record.playerColor) continue;
    if (!isCritical(review.classification)) continue;
    if (evalBefore.bestSan === review.san) continue; // played the best move — not a mistake to retry
    // the verified answer must be PLAYABLE in the presented position AND
    // canonically identical to what the board will submit: a legal move
    // whose canonical SAN differs from the cached text (a dropped check/
    // mate suffix) would make the exercise unsolvable — skip it (no
    // substitute is invented)
    try {
      const best = new Chess(fensBefore[ply]).move(evalBefore.bestSan);
      if (!best || best.san !== evalBefore.bestSan) continue;
    } catch {
      continue;
    }
    candidates.push({
      id: exerciseId(record.id, ply),
      gameId: record.id,
      opponent: record.opponentName,
      playedAt: record.date,
      ply,
      fenBefore: fensBefore[ply],
      side: review.color,
      playedSan: review.san,
      bestSan: evalBefore.bestSan,
      classification: review.classification,
      cpl: review.cpl,
      createdAt: now,
      attempts: 0,
      solved: 0,
      lastPracticed: null,
      sr: freshSrRecord(now),
    });
  }
  // worst first, then cap: the lab trains the sharpest mistakes
  // (reconciliation passes an UNCAPPED extraction — it decides eligibility
  // per ply and applies the cap only to NEW additions)
  const cap = opts.cap ?? MAX_PER_GAME;
  return { status: 'ok', exercises: candidates.sort((a, b) => b.cpl - a.cpl).slice(0, cap) };
}

/** Drop ids from an active session with a deterministic cursor re-anchor:
    entries removed BEFORE the cursor pull it back (the same exercise stays
    current), an entry AT the cursor serves the next survivor, and results/
    flags of the dropped ids are deleted (their recorded attempt no longer
    describes the exercise). */
function purgeSessionIds(
  session: MistakeLabState['session'],
  ids: ReadonlySet<string>,
  exercises: LabExercise[],
): MistakeLabState['session'] {
  if (!session || ids.size === 0) return session;
  const queue = session.queue.filter((id) => !ids.has(id));
  const removedBefore = session.queue.slice(0, session.index).filter((id) => ids.has(id)).length;
  const index = Math.max(0, Math.min(session.index - removedBefore, queue.length));
  const results = session.results.filter((r) => !ids.has(r.id));
  const flags = { ...session.flags };
  for (const id of ids) delete flags[id];
  return sanitizeSession({ ...session, queue, index, results, flags }, exercises);
}

export interface ReconcileResult {
  state: MistakeLabState;
  /** exercises added (newly eligible decisions) */
  added: number;
  /** exercises removed (no longer eligible) */
  removed: number;
  /** metadata-only refreshes (same position + same canonical answer — SR
      progress survives) */
  updated: number;
  /** position or verified answer CHANGED — content replaced and all
      answer-dependent progress reset (fresh schedule, zero counters, the
      exercise leaves any active session) */
  changed: number;
  /** the report could not be verified — the lab was left UNTOUCHED */
  rejected: boolean;
  /** why the reconciliation was refused ('game-deleted' = the source game
      is gone from the durable profile — another tab deleted it or reset) */
  reason?: 'unverified' | 'game-deleted';
}

/**
 * THE one shared reconciliation contract, used by BOTH Sync (full-profile)
 * and Review's "Send mistakes to the Lab" (single game): rebuild one
 * game's exercises from its VERIFIED report.
 * - an invalid/incomplete report is REJECTED — previously valid exercises
 *   are never destructively replaced;
 * - exercises no longer eligible are removed;
 * - unchanged decisions (same position + same canonical answer) keep their
 *   SR progress and only refresh source metadata;
 * - a changed position or answer resets ALL answer-dependent progress and
 *   pulls the exercise out of any active session (it becomes due fresh);
 * - genuinely new eligible decisions are added, worst-first, up to the
 *   per-game cap (already-stored eligible exercises are grandfathered).
 */
export function reconcileGame(state: MistakeLabState, record: GameRecord, report: GameReport, now: number): ReconcileResult {
  // full verification + per-ply extraction, UNCAPPED: eligibility is per
  // decision, not per cap — the cap only bounds NEW additions below
  let harvest: GameHarvest;
  try {
    harvest = harvestFromGame(record, report, now, { cap: Number.MAX_SAFE_INTEGER });
  } catch {
    return { state, added: 0, removed: 0, updated: 0, changed: 0, rejected: true, reason: 'unverified' };
  }
  if (harvest.status === 'rejected') {
    return { state, added: 0, removed: 0, updated: 0, changed: 0, rejected: true, reason: 'unverified' };
  }
  const freshById = new Map(harvest.exercises.map((x) => [x.id, x]));
  const removedIds: string[] = [];
  const changedIds: string[] = [];
  let updated = 0;
  const reconciled: LabExercise[] = [];
  for (const old of state.exercises.filter((x) => x.gameId === record.id)) {
    const fresh = freshById.get(old.id);
    if (!fresh) {
      removedIds.push(old.id); // decision is no longer eligible (re-graded, or played the best move)
      continue;
    }
    if (fresh.fenBefore === old.fenBefore && fresh.bestSan === old.bestSan) {
      // the SAME decision — refresh metadata ONLY when something actually
      // changed: a no-op refresh would make every repeat send report
      // "reconciled" and never reach the honest "nothing new" branch
      const metadataChanged =
        fresh.playedSan !== old.playedSan ||
        fresh.classification !== old.classification ||
        fresh.cpl !== old.cpl ||
        fresh.opponent !== old.opponent ||
        fresh.playedAt !== old.playedAt;
      reconciled.push(
        metadataChanged
          ? {
              ...old,
              playedSan: fresh.playedSan,
              classification: fresh.classification,
              cpl: fresh.cpl,
              opponent: fresh.opponent,
              playedAt: fresh.playedAt,
            }
          : old,
      );
      if (metadataChanged) updated += 1;
    } else {
      // position or verified answer changed — the old progress describes a
      // different exercise now: reset it completely
      reconciled.push({ ...fresh, createdAt: old.createdAt });
      changedIds.push(old.id);
    }
    freshById.delete(old.id);
  }
  // genuinely new eligible decisions — worst-first, bounded by the cap,
  // counting what the game ALREADY keeps (grandfathered exercises included)
  const additions = [...freshById.values()]
    .sort((a, b) => b.cpl - a.cpl)
    .slice(0, Math.max(0, MAX_PER_GAME - reconciled.length));
  const exercises = [...state.exercises.filter((x) => x.gameId !== record.id), ...reconciled, ...additions];
  const purgedIds = new Set([...removedIds, ...changedIds]);
  const session = purgeSessionIds(state.session, purgedIds, exercises);
  // NOTHING changed (same decisions, same metadata) — return the ORIGINAL
  // state object so mutateLab recognizes the no-op and skips the write
  if (additions.length === 0 && removedIds.length === 0 && updated === 0 && changedIds.length === 0) {
    return { state, added: 0, removed: 0, updated: 0, changed: 0, rejected: false };
  }
  return {
    state: { ...state, exercises, session, lastHarvestAt: now },
    added: additions.length,
    removed: removedIds.length,
    updated,
    changed: changedIds.length,
    rejected: false,
  };
}

/** The game ids that DURABLY exist right now — or null when the durable
    profile is NOT authoritative: absent entirely (fresh install / a harness
    without one), or THIS TAB has a pending profile persist failure (its
    durable copy may predate a just-recorded game — absence then proves
    nothing about deletion). A profile reset WRITES the default profile
    (games: []), so a stale tab's in-memory games are correctly absent. */
function durableGameIds(): Set<string> | null {
  if (hasPersistFailure('gambit.profile')) return null; // this tab's write failed — the durable copy may be stale-old
  const p = loadJSON<{ games?: { id?: unknown }[] }>('profile', {} as { games?: { id?: unknown }[] });
  if (!p || typeof p !== 'object' || !Array.isArray(p.games)) return null;
  return new Set(p.games.map((g) => (g && typeof g === 'object' && typeof g.id === 'string' ? g.id : '')).filter(Boolean));
}

/**
 * Harvest every completed game that HAS a review cache. Each verified game
 * goes through the shared reconciliation contract: unchanged decisions keep
 * their SR progress, refreshed reports update metadata, changed answers
 * reset, and no-longer-eligible exercises leave. Games deleted (or wiped by
 * a profile reset) in ANOTHER tab are never resurrected: the supplied list
 * is reconciled against the DURABLE profile before anything is read.
 */
export function harvestAll(profile: { games: GameRecord[] }, state: MistakeLabState, now: number): HarvestResult {
  let acc = state;
  let added = 0;
  let updated = 0;
  let changed = 0;
  let removed = 0;
  let gamesScanned = 0;
  let gamesRejected = 0;
  const durable = durableGameIds();
  for (const record of profile.games) {
    if (durable && !durable.has(record.id)) continue; // deleted/reset elsewhere — never re-harvest
    const report = loadJSON<unknown>(`review.${record.id}`, null) as GameReport | null;
    if (!report) continue; // no cache — nothing to scan for this game
    // a PRESENT cache counts as scanned even when malformed: the sync note
    // must be able to name it as unusable instead of "no reviewed games"
    gamesScanned += 1;
    if (!Array.isArray((report as { reviews?: unknown }).reviews) || !Array.isArray((report as { evals?: unknown }).evals)) {
      gamesRejected += 1; // malformed cache — reconciliation refuses it below
      continue;
    }
    const res = reconcileGame(acc, record, report, now);
    if (res.rejected) {
      gamesRejected += 1;
      continue; // a damaged cache never blocks the remaining games
    }
    acc = res.state;
    added += res.added;
    updated += res.updated;
    changed += res.changed;
    removed += res.removed;
  }
  // reconcile: exercises whose source game no longer exists (deleted game,
  // profile reset) leave the lab — with their session references
  // the DURABLE game list is authoritative when available: a game another
  // tab deleted must not keep its drills alive in this stale tab's sync
  // (no durable info — fresh install/persist failure — falls back to the supplied list)
  const liveIds = durable ?? new Set(profile.games.map((g) => g.id));
  const exercises = acc.exercises.filter((x) => liveIds.has(x.gameId));
  const session = sanitizeSession(acc.session, exercises);
  return {
    state: { ...acc, exercises, session, lastHarvestAt: now },
    added,
    updated,
    changed,
    removed,
    gamesScanned,
    gamesRejected,
  };
}

/** Drop session queue/results entries whose exercises no longer exist.
    The cursor shifts back by the entries removed BEFORE it (so it still
    points at the same exercise), and a COMPLETED session (cursor === old
    length) stays completed — never reopened by sanitation. */
export function sanitizeSession(
  session: MistakeLabState['session'],
  exercises: LabExercise[],
): MistakeLabState['session'] {
  if (!session) return null;
  const ids = new Set(exercises.map((x) => x.id));
  // every collection is defensively filtered: a malformed persisted entry
  // (null, wrong shape, unknown outcome) is discarded, never dereferenced
  const validQueue = (Array.isArray(session.queue) ? session.queue : []).filter(
    (id): id is string => typeof id === 'string' && ids.has(id),
  );
  // DUPLICATE ids are collapsed (first occurrence wins): a repeated
  // exercise would let one persisted result unmask the answer of its
  // still-unresolved duplicate
  const queue = [...new Set(validQueue)];
  const RECOGNIZED_OUTCOMES = ['clean', 'after-wrong', 'assisted'];
  const rawResults = (Array.isArray(session.results) ? session.results : []).filter(
    (r): r is { id: string; outcome: LabOutcome } =>
      !!r && typeof r === 'object' && typeof r.id === 'string' && RECOGNIZED_OUTCOMES.includes(r.outcome),
  );
  if (queue.length === 0) return null;
  // the cursor must be a FINITE NON-NEGATIVE INTEGER — a fractional/NaN/
  // negative cursor cannot resolve an exercise and would deadlock the UI
  // between runner and summary (an integer beyond the queue reads as
  // COMPLETED — the long-standing interpretation)
  const raw = session.index;
  const rawIndex = typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw) && raw >= 0 ? raw : null;
  let index: number;
  let results: { id: string; outcome: LabOutcome }[];
  if (rawIndex !== null) {
    // the cursor names a POSITION in the ORIGINAL persisted queue — the
    // authoritative progress marker. RESOLVED = every valid id at an
    // original position BEFORE the cursor; a later DUPLICATE of such an id
    // is spurious leftover work that must be SKIPPED, never re-served
    // (re-serving it would rewind the session and double-update its SR)
    const rawQueue: unknown[] = Array.isArray(session.queue) ? session.queue : [];
    const resolvedIds = new Set<string>();
    for (let i = 0; i < rawIndex && i < rawQueue.length; i++) {
      const id = rawQueue[i];
      if (typeof id === 'string' && ids.has(id)) resolvedIds.add(id);
    }
    // the current exercise is the FIRST valid id at/after the cursor that
    // is not already resolved — malformed entries and duplicates of
    // resolved work are passed over; none left means the session completed
    let currentId: string | null = null;
    for (let i = rawIndex; i < rawQueue.length; i++) {
      const id = rawQueue[i];
      if (typeof id === 'string' && ids.has(id) && !resolvedIds.has(id)) {
        currentId = id;
        break;
      }
    }
    index = currentId !== null ? queue.indexOf(currentId) : queue.length;
    // results may only claim exercises genuinely COMPLETED before the
    // cursor — a corrupted entry naming the current unresolved exercise
    // would otherwise unmask its answer in the exercise table
    const anchorIds = new Set(queue.slice(0, index));
    const seen = new Set<string>();
    results = [];
    for (const r of rawResults) {
      if (!anchorIds.has(r.id) || seen.has(r.id)) continue;
      seen.add(r.id);
      results.push(r);
    }
  } else {
    // an unusable cursor poisons every progress claim: restart the session
    // honestly (exercises and their SR progress are untouched — the lost
    // results were display-only for this run)
    index = 0;
    results = [];
  }
  const flags: NonNullable<MistakeLabState['session']>['flags'] = {};
  for (const id of queue) {
    const f = session.flags?.[id];
    if (f && typeof f === 'object' && typeof f.assisted === 'boolean' && typeof f.firstTry === 'boolean') {
      flags[id] = { assisted: f.assisted, firstTry: f.firstTry };
    }
  }
  return { ...session, queue, results, index, flags };
}

/** Remove one game's exercises (Profile delete) — also drops its session
    references. Pure; callers persist through saveLab. */
export function purgeGame(state: MistakeLabState, gameId: string): MistakeLabState {
  const exercises = state.exercises.filter((x) => x.gameId !== gameId);
  if (exercises.length === state.exercises.length) return state;
  return { ...state, exercises, session: sanitizeSession(state.session, exercises) };
}

/** Review's "Send mistakes to the Lab" — the SAME shared reconciliation
    contract as Sync (reconcileGame), scoped to ONE game so other games'
    exercises are never touched. Takes the record + its cached report and
    returns the reconciled lab. */
export function sendGameToLab(state: MistakeLabState, record: GameRecord, report: GameReport, now: number): ReconcileResult {
  // a game deleted (or wiped by a profile reset) in ANOTHER tab is never
  // re-imported from this tab's stale view
  const durable = durableGameIds();
  if (durable && !durable.has(record.id)) {
    return { state, added: 0, removed: 0, updated: 0, changed: 0, rejected: true, reason: 'game-deleted' };
  }
  return reconcileGame(state, record, report, now);
}

/** Remove SEVERAL games' exercises (coordinated profile deletion/reset) —
    also drops their session references. Pure; the caller persists through
    mutateLab. */
export function purgeGames(state: MistakeLabState, gameIds: string[]): MistakeLabState {
  const ids = new Set(gameIds);
  const exercises = state.exercises.filter((x) => !ids.has(x.gameId));
  if (exercises.length === state.exercises.length) return state;
  return { ...state, exercises, session: sanitizeSession(state.session, exercises) };
}

/** Clear the whole lab (profile reset). */
export function emptyLabAfterReset(): MistakeLabState {
  return emptyLabState();
}

/* ---------------- practice semantics ---------------- */

/** Exact-SAN v1 grading, identical in spirit to practiceQueue: the only
    correct answer is the engine's verified best move. */
export function gradeLabMove(exercise: LabExercise, san: string): 'correct' | 'wrong' {
  return san === exercise.bestSan ? 'correct' : 'wrong';
}

export type LabOutcome = 'clean' | 'after-wrong' | 'assisted';

/** The promotion piece the VERIFIED answer demands ('q' for a plain best
    move or a queen promotion). The runner enters promotions with this
    piece, so a verified underpromotion is playable instead of impossible
    under auto-queen. */
export function promotionPieceFor(bestSan: string): 'q' | 'r' | 'b' | 'n' {
  const m = /=\s*([NBRQ])/.exec(bestSan);
  if (!m) return 'q';
  return ({ N: 'n', B: 'b', R: 'r', Q: 'q' } as Record<string, 'q' | 'r' | 'b' | 'n'>)[m[1]] ?? 'q';
}

/** outcome -> SR grade (HONEST MILESTONE POLICY): only a clean recall is a
    full success. An assisted solve or a solve-after-wrong schedules the
    exercise back as 'again' — the interval resets, so neither can ever
    accumulate toward mastery. The shared scheduleSr algorithm itself is
    untouched (other training modules keep their own mappings). */
export function outcomeToGrade(outcome: LabOutcome): SrGrade {
  return outcome === 'clean' ? 'good' : 'again';
}

/** Mastery is EARNED twice over: the interval must have grown past the
    threshold AND the most recent result must be a clean recall. An
    exercise repeatedly answered through Reveal (or after retries) keeps
    resetting to interval 0 / lastResult 'again' and can never master. */
export function isMastered(exercise: LabExercise): boolean {
  return exercise.sr.interval >= MASTERED_INTERVAL_DAYS && exercise.sr.lastResult === 'good';
}

/** A meaningful hint derived from the VERIFIED engine move: it names the
    moving piece and its starting square WITHOUT revealing the destination
    (or the full answer) — real information, which is exactly why using it
    honestly marks the attempt assisted. */
export function hintFor(exercise: LabExercise): string {
  let from = '';
  try {
    const attempted = new Chess(exercise.fenBefore).move(exercise.bestSan);
    if (attempted) from = attempted.from;
  } catch {
    // unreachable for a validated exercise (isUsableLabExercise proved the
    // answer legal + canonical); the fallback below still reads sensibly
  }
  const piece = /^[KQRBN]/.test(exercise.bestSan)
    ? ({ K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight' } as Record<string, string>)[exercise.bestSan[0]]
    : 'pawn';
  return from
    ? `The better move starts with your ${piece} on ${from} — find its best destination.`
    : `The better move is with your ${piece}.`;
}

export function isDue(exercise: LabExercise, now: number): boolean {
  return exercise.sr.due <= now;
}

/** Record one finished attempt against an exercise (pure). */
export function applyOutcome(state: MistakeLabState, id: string, outcome: LabOutcome, now: number): MistakeLabState {
  return {
    ...state,
    exercises: state.exercises.map((x) => {
      if (x.id !== id) return x;
      const solved = outcome === 'clean';
      return {
        ...x,
        attempts: x.attempts + 1,
        solved: x.solved + (solved ? 1 : 0),
        lastPracticed: now,
        sr: scheduleSr(x.sr, outcomeToGrade(outcome), now),
      };
    }),
  };
}

/* ---------------- sessions (resumable) ---------------- */

export const SESSION_SIZE = 10;

/** UNIQUE session identity: time+random at creation (the repo's id
    convention — never a module counter). For LEGACY sessions persisted
    without an id, a deterministic FINGERPRINT of the full persisted
    content is derived instead: stable across loads (a guard captured on
    one load matches the next), and distinct sessions with coinciding
    start timestamps still get distinct identities unless their ENTIRE
    persisted content is identical (behaviorally the same session). */
function sessionId(seed?: string): string {
  if (seed !== undefined) return `sess-${seed}`;
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** FNV-1a 32-bit over the session's full persisted content. */
function sessionFingerprint(session: {
  queue: unknown;
  index: unknown;
  startedAt: unknown;
  results: unknown;
  flags: unknown;
}): string {
  let h = 0x811c9dc5;
  const text = JSON.stringify([session.queue, session.index, session.startedAt, session.results, session.flags]);
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h + ((h << 1) >>> 0) + ((h << 4) >>> 0) + ((h << 7) >>> 0) + ((h << 8) >>> 0) + ((h << 24) >>> 0)) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function dueExercises(state: MistakeLabState, now: number): LabExercise[] {
  return state.exercises.filter((x) => isDue(x, now)).sort((a, b) => a.sr.due - b.sr.due);
}

export function startSession(state: MistakeLabState, now: number): MistakeLabState {
  // STALE-START guard: a session already exists (possibly just started in
  // another tab) — starting must never REPLACE it; the caller re-renders
  // from the durable truth instead
  if (state.session) return state;
  const queue = dueExercises(state, now)
    .slice(0, SESSION_SIZE)
    .map((x) => x.id);
  if (queue.length === 0) return state;
  return { ...state, session: { id: sessionId(), queue, index: 0, startedAt: now, results: [], flags: {} } };
}

/** Identity guard for a completion/attempt: the board must be acting on
    THE session it was mounted for (a NEW session started elsewhere with the
    same exercise is a different training event), the exercise must still be
    the session's CURRENT one, and the exercise CONTENT must be unchanged
    (a reconciled exercise with the same id but a new position/answer is a
    different decision). A stale board matches none of it and grades
    nothing. */
export interface CompletionGuard {
  /** the UNIQUE id of the session this board was mounted for */
  sessionId: string;
  /** the exercise as this board knows it */
  exercise: LabExercise;
}

function guardAccepts(state: MistakeLabState, guard: CompletionGuard): boolean {
  const session = state.session;
  if (!session || session.id !== guard.sessionId) return false; // no session, or a DIFFERENT session
  if (session.queue[session.index] !== guard.exercise.id) return false; // not the current exercise anymore
  const live = state.exercises.find((x) => x.id === guard.exercise.id);
  if (!live) return false; // the exercise left the lab
  if (live.fenBefore !== guard.exercise.fenBefore || live.bestSan !== guard.exercise.bestSan) return false; // content changed under us
  return true;
}

/** Persist a mid-exercise event (wrong guess, hint, reveal) so a reload
    cannot reset the attempt's honesty flags. Pure. With a guard, a stale
    board's flags cannot leak into a session it was never mounted for.
    MONOTONIC: assisted only ever turns ON (a hint used is used), and
    firstTry only ever turns OFF (a wrong guess happened) — a stale tab's
    local view can never downgrade what another tab already recorded. */
export function markFlags(
  state: MistakeLabState,
  id: string,
  patch: { assisted?: boolean; firstTry?: boolean },
  guard?: CompletionGuard,
): MistakeLabState {
  const session = state.session;
  if (!session) return state;
  if (guard && !guardAccepts(state, guard)) return state; // session/current-exercise/content identity required
  const current = session.flags[id] ?? { assisted: false, firstTry: true };
  return {
    ...state,
    session: {
      ...session,
      flags: {
        ...session.flags,
        [id]: {
          assisted: (patch.assisted ?? false) || current.assisted, // monotonic OR
          firstTry: (patch.firstTry ?? true) && current.firstTry, // monotonic AND — once false, never true again
        },
      },
    },
  };
}

/** The exercise the session is currently asking about (null = done/none). */
export function currentExercise(state: MistakeLabState): LabExercise | null {
  const session = state.session;
  if (!session || session.index >= session.queue.length) return null;
  const id = session.queue[session.index];
  return state.exercises.find((x) => x.id === id) ?? null;
}

/** Advance the session after recording an outcome. Pure. The resolved
    exercise's in-progress flags are dropped with it. With a guard, a stale
    board (a newer session started elsewhere, an advanced cursor, or an
    exercise whose content changed) is refused: the state is returned
    UNCHANGED (object identity preserved — mutateLab reads it as a no-op). */
export function completeCurrent(state: MistakeLabState, outcome: LabOutcome, now: number, guard?: CompletionGuard): MistakeLabState {
  const session = state.session;
  if (!session) return state;
  if (guard && !guardAccepts(state, guard)) return state;
  const id = session.queue[session.index];
  if (!id) return state;
  const flags = { ...session.flags };
  delete flags[id];
  const withOutcome: LabSession = {
    ...session,
    index: session.index + 1,
    results: [...session.results, { id, outcome }],
    flags,
  };
  return applyOutcome({ ...state, session: withOutcome }, id, outcome, now);
}

/** A lapsed exercise: attempted, not solved, SR scheduled as 'again'. */
function lapse(state: MistakeLabState, id: string, now: number): MistakeLabState {
  return {
    ...state,
    exercises: state.exercises.map((x) => {
      if (x.id !== id) return x;
      return {
        ...x,
        attempts: x.attempts + 1,
        lastPracticed: now,
        sr: scheduleSr(x.sr, 'again', now),
      };
    }),
  };
}

export function abandonSession(state: MistakeLabState, now: number, guard?: { sessionId: string }): MistakeLabState {
  // an abandoned session lapses every UNRESOLVED exercise in its queue —
  // honest: they were due and were not answered. With a guard, an OLDER
  // tab's End-session cannot abandon a NEWER session started elsewhere.
  const session = state.session;
  if (!session) return state;
  if (guard && session.id !== guard.sessionId) return state;
  let next = state;
  for (let i = session.index; i < session.queue.length; i++) {
    next = lapse(next, session.queue[i], now);
  }
  return { ...next, session: null };
}

/** Clear a COMPLETED session (the summary's Finish). With a guard, a stale
    tab's Finish cannot clear a NEWER session started elsewhere. */
export function clearSession(state: MistakeLabState, guard?: { sessionId: string }): MistakeLabState {
  const session = state.session;
  if (!session) return state;
  if (guard && session.id !== guard.sessionId) return state;
  return { ...state, session: null };
}

export interface LabStats {
  total: number;
  due: number;
  mastered: number;
  sources: number;
}

export function labStats(state: MistakeLabState, now: number): LabStats {
  return {
    total: state.exercises.length,
    due: dueExercises(state, now).length,
    mastered: state.exercises.filter(isMastered).length,
    sources: new Set(state.exercises.map((x) => x.gameId)).size,
  };
}

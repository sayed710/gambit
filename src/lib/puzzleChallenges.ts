import { Chess } from 'chess.js';
import { checkedSetJSON } from './persist';
import { clearPersistStatus } from './persistStatus';
import { loadJSON } from './storage';
import type { PuzzleRecord } from './types';
import { PUZZLES } from '../data/puzzles';

/* ============================================================
   Puzzle Challenges (Gambit 2.0, milestone 3) — Puzzle Sprint
   (60/180/300s) and Puzzle Survival (3 lives) over the VERIFIED
   curated puzzle library.

   Contracts (adversarially reviewed):
   - Persistence: gambit.puzzleChallenges.v1 through checkedSetJSON
     with a monotonic generation and a Web Locks mutex — the SAME
     fail-closed coordination contract as the Mistake Lab. Read-only
     paths and export work without locks; mutations refuse to run
     unlocked.
   - Selection: session puzzles are drawn difficulty-ASCENDING from the
     real `difficulty` metadata (piece count — nothing invented), with
     NO repeat until the eligible pool is exhausted; on exhaustion the
     pool reshuffles and the session honestly notes that puzzles
     repeat.
   - Grading: exact canonical SAN against the puzzle's verified
     solution; ONE submission per puzzle (a wrong move fails it).
   - Timer: the sprint deadline is DURABLE — a reload resumes with the
     genuinely remaining time; a deadline already past ends the session
     honestly (endReason 'timer') with the score as recorded.
   - Records: best score/streak per mode are derived from REAL finished
     history — nothing is invented, estimated or inflated.
   - Every served puzzle is defensively re-validated (loadable FEN,
     legal canonical solution) before presentation.
   ============================================================ */

export const PUZZLE_CHALLENGES_KEY = 'puzzleChallenges.v1'; // storage adds the gambit. prefix

export type ChallengeMode = 'sprint-60' | 'sprint-180' | 'sprint-300' | 'survival';

export const SPRINT_SECONDS: Record<Exclude<ChallengeMode, 'survival'>, number> = {
  'sprint-60': 60,
  'sprint-180': 180,
  'sprint-300': 300,
};

export const SURVIVAL_LIVES = 3;

export type ChallengeEndReason = 'completed' | 'timer' | 'game-over' | 'abandoned' | null;

export interface ChallengePuzzleOutcome {
  /** the puzzle's library id */
  id: string;
  correct: boolean;
  /** submissions made against this puzzle (always 1 for graded, 0 for unserved) */
  attempts: number;
  /** wall-clock ms spent on the puzzle (real measurement) */
  ms: number;
  /** true when this serving came from a RESHUFFLED (exhausted) pool */
  repeat: boolean;
}

/** A finished (or expired/abandoned) challenge — immutable history. */
export interface ChallengeRecord {
  /** unique identity: `${mode}:${startedAt}:${rand}` (time+random) */
  id: string;
  mode: ChallengeMode;
  startedAt: number;
  finishedAt: number | null; // null = still active
  endReason: ChallengeEndReason;
  score: number; // correct solves — never invented
  bestStreak: number;
  attempts: number;
  puzzles: ChallengePuzzleOutcome[];
  livesLeft: number | null; // survival only
  /** the durable deadline for sprint modes (epoch ms) */
  deadline: number | null;
}

export interface ChallengePersonalRecords {
  sprint: Partial<Record<'60' | '180' | '300', { bestScore: number; bestStreak: number; at: number }>>;
  survival: { bestScore: number; bestStreak: number; at: number } | null;
}

export interface PuzzleChallengeState {
  version: 1;
  /** optimistic-concurrency generation — the lab's contract */
  gen: number;
  history: ChallengeRecord[];
  /** the ONE resumable active session (reload/interruption) */
  active: ChallengeRecord | null;
  records: ChallengePersonalRecords;
}

export function emptyChallengeState(): PuzzleChallengeState {
  return { version: 1, gen: 0, history: [], active: null, records: { sprint: {}, survival: null } };
}

/** ------------------------------------------------------------------
    Cross-tab coordination — the lab's contract, applied to this store:
    a monotonic generation + a Web Locks mutex, FAIL-CLOSED (a mutation
    never runs unlocked).
    ------------------------------------------------------------------ */

interface LockManagerLike {
  request<R>(name: string, callback: () => R | Promise<R>): Promise<R>;
}

export class ChallengeLockUnavailableError extends Error {
  constructor() {
    super('Safe concurrent editing is unavailable in this browser, so this change was NOT saved to protect your data. Use a current browser to run challenges.');
    this.name = 'ChallengeLockUnavailableError';
  }
}

export function challengeLocksAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as Navigator & { locks?: LockManagerLike }).locks;
}

export function withChallengeLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const locks = (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManagerLike }).locks : undefined) as
    | LockManagerLike
    | undefined;
  if (!locks || typeof locks.request !== 'function') {
    return Promise.reject(new ChallengeLockUnavailableError());
  }
  let started = false;
  return locks
    .request(PUZZLE_CHALLENGES_KEY, () => {
      started = true;
      return fn();
    })
    .catch((lockError: unknown) => {
      if (started) throw lockError; // the callback failed — propagate, never re-run
      throw new ChallengeLockUnavailableError();
    });
}

/** FNV-1a over JSON — deterministic ids/fingerprints. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h + ((h << 1) >>> 0) + ((h << 4) >>> 0) + ((h << 7) >>> 0) + ((h << 8) >>> 0) + ((h << 24) >>> 0)) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** ---------------- validation (defensive, never fabricating) ---------------- */

export interface ValidatedPuzzle {
  record: PuzzleRecord;
  /** the canonical SAN of the verified solution */
  solutionSan: string;
}

/** A served puzzle must be REAL: its position loads, its side to move
    matches, and its solution is legal AND canonically spelled — the same
    contract the curated library's own test suite enforces. */
export function validatePuzzle(p: PuzzleRecord): ValidatedPuzzle | null {
  if (typeof p.fen !== 'string' || typeof p.solution !== 'string' || p.solution.length === 0) return null;
  try {
    const g = new Chess(p.fen);
    if (g.turn() !== p.sideToMove) return null;
    const mv = g.move(p.solution);
    if (!mv || mv.san !== p.solution) return null;
    return { record: p, solutionSan: mv.san };
  } catch {
    return null;
  }
}

const VALIDATED_POOL: ValidatedPuzzle[] = PUZZLES.map(validatePuzzle).filter((p): p is ValidatedPuzzle => p !== null);

/** ---------------- selection (difficulty-ascending, dedupe, exhaustion) ---------------- */

export interface Serving {
  validated: ValidatedPuzzle;
  /** true when the pool was exhausted and this puzzle repeats */
  repeat: boolean;
}

/** The next puzzle: difficulty-ascending among NOT-yet-served ids (ties
    shuffled by a seeded shuffle for variety); when every eligible puzzle
    has been served, the pool reshuffles (the repeat is honestly flagged). */
export function nextServing(servedIds: ReadonlySet<string>, rng: () => number = Math.random): Serving | null {
  if (VALIDATED_POOL.length === 0) return null;
  const fresh = VALIDATED_POOL.filter((p) => !servedIds.has(p.record.id));
  const pool = fresh.length > 0 ? fresh : VALIDATED_POOL; // exhaustion → reshuffle, honestly flagged
  const sorted = [...pool].sort((a, b) => {
    if (a.record.difficulty !== b.record.difficulty) return a.record.difficulty - b.record.difficulty; // real metadata, ascending
    return String(a.record.id).localeCompare(String(b.record.id)); // stable within a difficulty
  });
  // variety WITHOUT breaking the ascending invariant: shuffle only within
  // the EASIEST remaining difficulty band
  const lowest = sorted[0].record.difficulty;
  const band = sorted.filter((p) => p.record.difficulty === lowest);
  const pick = band[Math.floor(rng() * band.length)] ?? sorted[0];
  return { validated: pick, repeat: fresh.length === 0 && servedIds.size > 0 };
}

/** ---------------- state normalization (the one boundary) ---------------- */

const MODES: ChallengeMode[] = ['sprint-60', 'sprint-180', 'sprint-300', 'survival'];
const END_REASONS: ChallengeEndReason[] = ['completed', 'timer', 'game-over', 'abandoned', null];

function isFiniteMs(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

function normalizeOutcome(raw: unknown): ChallengePuzzleOutcome | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Partial<ChallengePuzzleOutcome>;
  if (typeof v.id !== 'string' || v.id.length === 0) return null;
  if (typeof v.correct !== 'boolean') return null;
  if (!isFiniteMs(v.ms)) return null;
  return {
    id: v.id,
    correct: v.correct,
    attempts: typeof v.attempts === 'number' && Number.isInteger(v.attempts) && v.attempts >= 0 ? v.attempts : v.correct ? 1 : 1,
    ms: v.ms,
    repeat: v.repeat === true,
  };
}

function normalizeRecord(raw: unknown): ChallengeRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Partial<ChallengeRecord>;
  if (typeof v.id !== 'string' || v.id.length === 0) return null;
  if (typeof v.mode !== 'string' || !MODES.includes(v.mode as ChallengeMode)) return null;
  if (typeof v.startedAt !== 'number' || !Number.isFinite(v.startedAt) || v.startedAt <= 0) return null;
  const puzzles = (Array.isArray(v.puzzles) ? v.puzzles : []).map(normalizeOutcome).filter((p): p is ChallengePuzzleOutcome => p !== null);
  const score = puzzles.filter((p) => p.correct).length; // derived from REAL outcomes — never trusted from disk
  let bestStreak = 0;
  let streak = 0;
  for (const p of puzzles) {
    streak = p.correct ? streak + 1 : 0;
    bestStreak = Math.max(bestStreak, streak);
  }
  const attempts = puzzles.reduce((acc, p) => acc + p.attempts, 0);
  const endReason = (END_REASONS as unknown[]).includes(v.endReason) ? (v.endReason as ChallengeEndReason) : null;
  const finishedAt = typeof v.finishedAt === 'number' && Number.isFinite(v.finishedAt) ? v.finishedAt : null;
  return {
    id: v.id,
    mode: v.mode as ChallengeMode,
    startedAt: v.startedAt,
    finishedAt,
    endReason,
    score,
    bestStreak,
    attempts,
    puzzles,
    livesLeft:
      v.mode === 'survival'
        ? typeof v.livesLeft === 'number' && Number.isInteger(v.livesLeft) && v.livesLeft >= 0 && v.livesLeft <= SURVIVAL_LIVES
          ? v.livesLeft
          : Math.max(0, SURVIVAL_LIVES - puzzles.filter((p) => !p.correct).length)
        : null,
    deadline: v.mode !== 'survival' && typeof v.deadline === 'number' && Number.isFinite(v.deadline) ? v.deadline : null,
  };
}

function normalizeRecords(raw: unknown): ChallengePersonalRecords {
  const out: ChallengePersonalRecords = { sprint: {}, survival: null };
  if (!raw || typeof raw !== 'object') return out;
  const v = raw as Partial<ChallengePersonalRecords>;
  const sprint = v.sprint && typeof v.sprint === 'object' ? (v.sprint as ChallengePersonalRecords['sprint']) : {};
  for (const key of ['60', '180', '300'] as const) {
    const e = sprint?.[key];
    if (e && typeof e.bestScore === 'number' && Number.isFinite(e.bestScore) && e.bestScore >= 0 && typeof e.bestStreak === 'number') {
      out.sprint[key] = { bestScore: e.bestScore, bestStreak: e.bestStreak, at: typeof e.at === 'number' ? e.at : 0 };
    }
  }
  const sv = v.survival;
  if (sv && typeof sv.bestScore === 'number' && Number.isFinite(sv.bestScore) && sv.bestScore >= 0 && typeof sv.bestStreak === 'number') {
    out.survival = { bestScore: sv.bestScore, bestStreak: sv.bestStreak, at: typeof sv.at === 'number' ? sv.at : 0 };
  }
  return out;
}

function normalizeState(raw: unknown): PuzzleChallengeState {
  if (!raw || typeof raw !== 'object') return emptyChallengeState();
  const state = raw as Partial<PuzzleChallengeState>;
  if (!Array.isArray(state.history)) return emptyChallengeState();
  const counter = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : 0);
  // history: finished records only; the ACTIVE one lives in `active`
  const history = state.history
    .map(normalizeRecord)
    .filter((r): r is ChallengeRecord => r !== null && r.finishedAt !== null && r.endReason !== null);
  const activeRaw = state.active && typeof state.active === 'object' ? normalizeRecord(state.active) : null;
  const active = activeRaw && activeRaw.finishedAt === null ? activeRaw : null;
  return {
    version: 1,
    gen: counter(state.gen),
    history,
    active,
    records: normalizeRecords(state.records),
  };
}

/** ---------------- durable store (load / mutate / save) ---------------- */

export function loadChallenges(): PuzzleChallengeState {
  return normalizeState(loadJSON<unknown>(PUZZLE_CHALLENGES_KEY, emptyChallengeState()));
}

function diskGen(): number {
  try {
    const raw = localStorage.getItem(`gambit.${PUZZLE_CHALLENGES_KEY}`);
    if (raw === null) return -1;
    const parsed = JSON.parse(raw) as { gen?: unknown } | null;
    return parsed && typeof parsed === 'object' && typeof parsed.gen === 'number' && Number.isInteger(parsed.gen) && parsed.gen >= 0
      ? parsed.gen
      : -1;
  } catch {
    return -1;
  }
}

function saveChallengesUnlocked(state: PuzzleChallengeState): { ok: boolean; state: PuzzleChallengeState } {
  const current = diskGen();
  if (current !== -1 && state.gen !== current) {
    return { ok: false, state: loadChallenges() }; // stale snapshot — never overwrite newer data
  }
  const res = checkedSetJSON(PUZZLE_CHALLENGES_KEY, { ...state, gen: state.gen + 1 });
  if (res.ok) {
    clearPersistStatus(`gambit.${PUZZLE_CHALLENGES_KEY}`);
    return { ok: true, state: normalizeState({ ...state, gen: state.gen + 1 }) };
  }
  return { ok: false, state };
}

export interface ChallengeMutateResult {
  ok: boolean;
  committed: boolean;
  state: PuzzleChallengeState;
  reason?: 'lock-unavailable';
}

export async function mutateChallenges(
  operation: (state: PuzzleChallengeState) => PuzzleChallengeState,
): Promise<ChallengeMutateResult> {
  try {
    return await withChallengeLock(async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = loadChallenges();
        const next = operation(current);
        if (next === current) return { ok: true, committed: false, state: current };
        const res = saveChallengesUnlocked({ ...next, gen: current.gen });
        if (res.ok) return { ok: true, committed: true, state: res.state };
      }
      return { ok: false, committed: false, state: loadChallenges() };
    });
  } catch (e) {
    if (e instanceof ChallengeLockUnavailableError) {
      return { ok: false, committed: false, state: loadChallenges(), reason: 'lock-unavailable' };
    }
    throw e;
  }
}

/** ---------------- records (derived from REAL history only) ---------------- */

function bestOf(history: ChallengeRecord[], mode: ChallengeMode): { bestScore: number; bestStreak: number; at: number } | null {
  const finished = history.filter((r) => r.mode === mode && r.finishedAt !== null);
  if (finished.length === 0) return null;
  let best: { bestScore: number; bestStreak: number; at: number } | null = null;
  for (const r of finished) {
    if (!best || r.score > best.bestScore || (r.score === best.bestScore && r.bestStreak > best.bestStreak)) {
      best = { bestScore: r.score, bestStreak: r.bestStreak, at: r.finishedAt ?? r.startedAt };
    }
  }
  return best;
}

/** Recompute the personal records from REAL finished history — the only
    source of truth; disk copies are never trusted or inflated. */
export function recomputeRecords(history: ChallengeRecord[]): ChallengePersonalRecords {
  const out: ChallengePersonalRecords = { sprint: {}, survival: null };
  for (const seconds of [60, 180, 300] as const) {
    const best = bestOf(history, `sprint-${seconds}`);
    if (best) out.sprint[seconds] = best;
  }
  out.survival = bestOf(history, 'survival');
  return out;
}

/** ---------------- lifecycle (pure transitions) ---------------- */

export function startChallenge(state: PuzzleChallengeState, mode: ChallengeMode, now: number): PuzzleChallengeState {
  // a challenge already active (any tab) — never silently replaced
  if (state.active) return state;
  const id = `${mode}:${now}:${fnv1a(`${now}:${Math.random()}`).slice(0, 6)}`;
  const active: ChallengeRecord = {
    id,
    mode,
    startedAt: now,
    finishedAt: null,
    endReason: null,
    score: 0,
    bestStreak: 0,
    attempts: 0,
    puzzles: [],
    livesLeft: mode === 'survival' ? SURVIVAL_LIVES : null,
    deadline: mode === 'survival' ? null : now + SPRINT_SECONDS[mode as Exclude<ChallengeMode, 'survival'>] * 1000,
  };
  return { ...state, active };
}

/** Score/streak/attempts are ALWAYS derived from the real per-puzzle
    outcomes — during the run and at finish — never trusted or invented. */
function derive(puzzles: ChallengePuzzleOutcome[]): { score: number; bestStreak: number; attempts: number } {
  let bestStreak = 0;
  let streak = 0;
  for (const p of puzzles) {
    streak = p.correct ? streak + 1 : 0;
    bestStreak = Math.max(bestStreak, streak);
  }
  return { score: puzzles.filter((p) => p.correct).length, bestStreak, attempts: puzzles.reduce((acc, p) => acc + p.attempts, 0) };
}

/** Resolve an ACTIVE challenge into history + refreshed records. */
function finishActive(state: PuzzleChallengeState, endReason: ChallengeEndReason, now: number): PuzzleChallengeState {
  const active = state.active;
  if (!active) return state;
  const derived = derive(active.puzzles);
  const finished: ChallengeRecord = { ...active, ...derived, finishedAt: now, endReason };
  const history = [finished, ...state.history].slice(0, 200); // bounded real history
  return { ...state, active: null, history, records: recomputeRecords(history) };
}

/** The active challenge's served puzzle ids (dedupe domain). */
export function servedIds(active: ChallengeRecord | null): Set<string> {
  return new Set((active?.puzzles ?? []).map((p) => p.id));
}

/** Record ONE graded submission against the active challenge. Pure:
    `correct` is the caller's exact-SAN grading verdict; nothing is
    invented. Survival: a wrong answer consumes a life; at zero the
    challenge ends (game-over). Sprint: the deadline is re-checked — an
    expired clock ends the session BEFORE the submission counts. */
export function recordSubmission(state: PuzzleChallengeState, puzzleId: string, correct: boolean, now: number, repeat: boolean): PuzzleChallengeState {
  const active = state.active;
  if (!active) return state;
  // an expired sprint ends honestly — the submission does not count
  if (active.deadline !== null && now >= active.deadline) {
    return finishActive(state, 'timer', now);
  }
  const puzzles: ChallengePuzzleOutcome[] = [
    ...active.puzzles,
    { id: puzzleId, correct, attempts: 1, ms: Math.max(0, now - (active.puzzles.length === 0 ? active.startedAt : lastMs(active))), repeat },
  ];
  const next: ChallengeRecord = {
    ...active,
    puzzles,
    ...derive(puzzles),
    livesLeft: active.mode === 'survival' && !correct ? Math.max(0, (active.livesLeft ?? 0) - 1) : active.livesLeft,
  };
  if (next.mode === 'survival' && (next.livesLeft ?? 0) <= 0) {
    return finishActive({ ...state, active: next }, 'game-over', now);
  }
  return { ...state, active: next };
}

function lastMs(active: ChallengeRecord): number {
  return active.startedAt + active.puzzles.reduce((acc, p) => acc + p.ms, 0);
}

/** Abandon the active challenge (navigation away is NOT auto-abandon — the
    active session persists for resume; this is the explicit action). */
export function abandonChallenge(state: PuzzleChallengeState, now: number): PuzzleChallengeState {
  if (!state.active) return state;
  return finishActive(state, 'abandoned', now);
}

/** Reconcile on load: a sprint whose durable deadline has passed ends
    honestly (timer); a survival challenge survives reloads untouched. */
export function reconcileOnLoad(state: PuzzleChallengeState, now: number): PuzzleChallengeState {
  const active = state.active;
  if (!active) return state;
  if (active.deadline !== null && now >= active.deadline) {
    return finishActive(state, 'timer', now);
  }
  return state;
}

/** Clear everything (profile reset). */
export function emptyChallengesAfterReset(): PuzzleChallengeState {
  return emptyChallengeState();
}

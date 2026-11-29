/* ============================================================
   backup/restore — REPLACE and MERGE modes with checked writes,
   snapshot/rollback and post-restore verification.

   The generic saveJSON swallows storage failures, so restores never
   use it: every write goes through checkedWrite (setItem + read-back
   equality) and any failure rolls the whole allowlisted dataset back
   to the pre-restore snapshot. No atomicity is claimed beyond that —
   localStorage itself offers none.
   ============================================================ */

import {
  ALL_SECTIONS,
  REVIEWS_PREFIX,
  SECTION_KEYS,
  SESSION_KEYS,
  type BackupEnvelope,
  type SectionName,
} from './format';
import type { ParsedBackup } from './validate';
import { withLabLock } from '../mistakeLab';

type StorageMap = Record<string, string | null>;

const keyFor = (name: SectionName): string | null =>
  name === 'reviews' ? null : name in SECTION_KEYS ? SECTION_KEYS[name as keyof typeof SECTION_KEYS] : SESSION_KEYS[name as keyof typeof SESSION_KEYS];

/** Raw snapshot of every allowlisted key (reviews included). */
export function snapshotAll(): StorageMap {
  const snap: StorageMap = {};
  const keys = new Set<string>([...Object.values(SECTION_KEYS), ...Object.values(SESSION_KEYS)]);
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(REVIEWS_PREFIX)) keys.add(key);
  }
  for (const key of keys) snap[key] = localStorage.getItem(key);
  return snap;
}

export type WriteFailureKind = 'quota' | 'mismatch';

export class RestoreError extends Error {
  kind: WriteFailureKind | 'rollback';
  constructor(kind: WriteFailureKind | 'rollback', message: string) {
    super(message);
    this.kind = kind;
  }
}

/** setItem + immediate read-back; throws RestoreError on failure. */
export function checkedWrite(key: string, text: string): void {
  try {
    localStorage.setItem(key, text);
  } catch {
    throw new RestoreError('quota', `storage rejected the write for ${key} (quota or unavailable)`);
  }
  if (localStorage.getItem(key) !== text) {
    throw new RestoreError('mismatch', `read-back verification failed for ${key}`);
  }
}

/**
 * Restore the snapshot verbatim (rollback path), including REMOVING
 * allowlisted keys created during the failed restore (e.g. new
 * gambit.review.* entries) — the post-rollback key set equals the exact
 * pre-restore allowlisted key set. Best-effort by necessity: localStorage
 * offers no transactions, and a write failing here is reported to the
 * caller via rollbackToDetailed.
 */
export interface RollbackReport {
  ok: boolean;
  failedKeys: string[];
}

/** Independently verify the live allowlisted storage matches a snapshot:
 *  complete key set AND every value. Detects silent write/delete failures. */
export function verifySnapshotRestored(snap: StorageMap): RollbackReport {
  const failed = new Set<string>();
  const wanted = new Set(Object.keys(snap));
  const nowKeys = new Set(currentAllowlistedKeys());
  for (const key of wanted) {
    if (!nowKeys.has(key) && snap[key] !== null) failed.add(key); // should exist, missing
    if (localStorage.getItem(key) !== snap[key]) failed.add(key); // wrong value / should be absent
  }
  for (const key of nowKeys) {
    if (!wanted.has(key)) failed.add(key); // should have been removed, still there
  }
  return { ok: failed.size === 0, failedKeys: [...failed] };
}

function rollbackToDetailedUnlocked(snap: StorageMap): RollbackReport {
  const failed = new Set<string>();
  // 1) remove allowlisted keys that did not exist before the restore
  const wanted = new Set(Object.keys(snap));
  for (const key of currentAllowlistedKeys()) {
    if (!wanted.has(key)) {
      try {
        localStorage.removeItem(key);
      } catch {
        failed.add(key);
      }
    }
  }
  // 2) put every snapshotted value back (null = absent before)
  for (const [key, value] of Object.entries(snap)) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      failed.add(key);
    }
  }
  // 3) READ-BACK PROOF: thrown errors alone prove nothing (silent write and
  //    delete failures exist) — verify the complete key set + values.
  const verification = verifySnapshotRestored(snap);
  for (const key of verification.failedKeys) failed.add(key);
  return { ok: failed.size === 0, failedKeys: [...failed] };
}



/** All allowlisted keys that exist right now (reviews included). */
function currentAllowlistedKeys(): string[] {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && isAllowlistedKey(key)) out.push(key);
  }
  return out;
}

/** Every restore/rollback/recovery path takes the SAME lab lock as the
    app's lab mutations: a restore's wholesale lab write and a concurrent
    tab's training mutation are SERIALIZED, never interleaved. */
export async function restoreReplace(parsed: ParsedBackup): Promise<RestoreResult> {
  return withLabLock(() => Promise.resolve(restoreReplaceUnlocked(parsed)));
}

export async function restoreMerge(parsed: ParsedBackup): Promise<RestoreResult> {
  return withLabLock(() => Promise.resolve(restoreMergeUnlocked(parsed)));
}

export async function rollbackToDetailed(snap: StorageMap): Promise<RollbackReport> {
  return withLabLock(() => Promise.resolve(rollbackToDetailedUnlocked(snap)));
}

export async function rollbackTo(snap: StorageMap): Promise<void> {
  await rollbackToDetailed(snap);
}

export interface RecoveryOutcome {
  ok: boolean;
  failedKeys: string[];
  /** the post-rollback read-back proof passed */
  verified: boolean;
  /** the durable marker was discarded (only after verified success) */
  discarded: boolean;
  /** the marker was already spent/removed — e.g. the user chose
      "Keep current data" while this recovery waited for the lock */
  superseded: boolean;
}

/** THE one coordinated recovery operation: rollback, read-back
    verification and snapshot disposal happen as a unit INSIDE the lab
    lock. The marker is re-checked first — if the user chose "Keep current
    data" while this recovery was queued, the choice WINS and nothing is
    restored. An incomplete rollback keeps the snapshot for a retry. */
export async function recoverFromSnapshot(rec: RecoverySnapshot): Promise<RecoveryOutcome> {
  return withLabLock(async () => {
    const live = loadRecoverySnapshot();
    if (!live || live.savedAt !== rec.savedAt) {
      return { ok: false, failedKeys: [], verified: false, discarded: false, superseded: true };
    }
    const report = rollbackToDetailedUnlocked(rec.data);
    const verification = verifySnapshotRestored(rec.data);
    const ok = report.ok && verification.ok;
    if (ok) discardRecoverySnapshot(); // verified success — the marker is spent
    return {
      ok,
      failedKeys: [...new Set([...report.failedKeys, ...verification.failedKeys])],
      verified: verification.ok,
      discarded: ok,
      superseded: false,
    };
  });
}

export async function applyRecoverySnapshot(rec: RecoverySnapshot): Promise<RollbackReport> {
  return rollbackToDetailed(rec.data);
}


export function isAllowlistedKey(key: string): boolean {
  return (
    Object.values(SECTION_KEYS).includes(key as never) ||
    Object.values(SESSION_KEYS).includes(key as never) ||
    (key.startsWith(REVIEWS_PREFIX) && key.length > REVIEWS_PREFIX.length)
  );
}

function writeJsonChecked(key: string, value: unknown): void {
  checkedWrite(key, JSON.stringify(value));
}

/** Write the Mistake Lab section with a MONOTONIC generation counter. The
    lab's gen guards against stale-tab overwrites; restoring a verbatim
    LOWER gen would let a stale tab's next write slip past that check and
    resurrect pre-restore data — so the restored payload always carries a
    gen past whatever was on disk (or in the backup) right before. Returns
    the payload actually written (post-restore verification compares this). */
/** Write a versioned store WITH a generation counter monotonically past
    the disk state (the Mistake Lab and Puzzle Challenges share this
    contract: a verbatim lower gen would let a stale tab's next write slip
    past its concurrency check). Returns the payload actually written. */
function writeGenBumpedSection(key: string, value: unknown): unknown {
  if (!isObj(value)) {
    writeJsonChecked(key, value);
    return value;
  }
  let diskGen = 0;
  try {
    const cur = localStorage.getItem(key);
    if (cur !== null) {
      const parsed = JSON.parse(cur) as { gen?: unknown } | null;
      if (parsed && typeof parsed === 'object' && typeof parsed.gen === 'number' && Number.isInteger(parsed.gen) && parsed.gen >= 0) {
        diskGen = parsed.gen;
      }
    }
  } catch {
    // unreadable current — the incoming gen still bounds the write
  }
  const incomingRaw = (value as Record<string, unknown>).gen;
  const incomingGen = typeof incomingRaw === 'number' && Number.isInteger(incomingRaw) && incomingRaw >= 0 ? incomingRaw : 0;
  const written = { ...(value as Record<string, unknown>), gen: Math.max(diskGen, incomingGen) + 1 };
  writeJsonChecked(key, written);
  return written;
}

function writeLabSection(value: unknown): unknown {
  const key = keyFor('mistakeLab')!;
  if (!isObj(value)) {
    writeJsonChecked(key, value);
    return value;
  }
  let diskGen = 0;
  try {
    const cur = localStorage.getItem(key);
    if (cur !== null) {
      const parsed = JSON.parse(cur) as { gen?: unknown } | null;
      // ONLY a well-formed integer counts as a generation: a fractional or
      // malformed value would poison the monotonic bump (and every later
      // concurrency comparison) — such a disk state reads as zero
      if (parsed && typeof parsed === 'object' && typeof parsed.gen === 'number' && Number.isInteger(parsed.gen) && parsed.gen >= 0) {
        diskGen = parsed.gen;
      }
    }
  } catch {
    // unreadable current value — the incoming gen still bounds the write
  }
  const incomingRaw = (value as Record<string, unknown>).gen;
  const incomingGen = typeof incomingRaw === 'number' && Number.isInteger(incomingRaw) && incomingRaw >= 0 ? incomingRaw : 0;
  const written = { ...(value as Record<string, unknown>), gen: Math.max(diskGen, incomingGen) + 1 };
  writeJsonChecked(key, written);
  return written;
}

/** All allowlisted keys that exist right now. */
function existingReviewIds(): string[] {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(REVIEWS_PREFIX) && key.length > REVIEWS_PREFIX.length) out.push(key.slice(REVIEWS_PREFIX.length));
  }
  return out;
}

/** ============================================================
   Durable recovery snapshot.
   localStorage has no transactions; a restore that dies mid-write
   (tab closed, crash) would otherwise leave a mixed state. Before any
   mutation, the exact pre-restore snapshot is persisted under
   RESTORE_RECOVERY_KEY; after VERIFIED success it is discarded. If the
   app boots and finds a recovery snapshot, an interrupted restore is
   known to have happened and the user can put their previous data back
   from Backup & Restore. This is crash recovery, not atomicity: writes
   are still individually non-transactional.
   ============================================================ */

export const RESTORE_RECOVERY_KEY = 'gambit.restore.recovery.v1';

export interface RecoverySnapshot {
  savedAt: number;
  mode: 'replace' | 'merge';
  data: StorageMap;
}

/** Persist the pre-restore snapshot durably BEFORE mutating anything. */
export function persistRecoverySnapshot(snap: StorageMap, mode: 'replace' | 'merge', now = Date.now()): void {
  checkedWrite(RESTORE_RECOVERY_KEY, JSON.stringify({ savedAt: now, mode, data: snap } satisfies RecoverySnapshot));
}

/** Remove the recovery marker after a verified successful restore. */
export function discardRecoverySnapshot(): void {
  localStorage.removeItem(RESTORE_RECOVERY_KEY);
}

/** A leftover marker means a restore was interrupted before verification. */
export function loadRecoverySnapshot(): RecoverySnapshot | null {
  const raw = localStorage.getItem(RESTORE_RECOVERY_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RecoverySnapshot;
    if (!parsed || typeof parsed.savedAt !== 'number' || !parsed.data || typeof parsed.data !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Put the interrupted restore's pre-restore state back (user action). */


export interface RestoreResult {
  mode: 'replace' | 'merge';
  applied: string[]; // section names actually written
  removed: string[]; // keys removed (replace mode prune)
  gamesAfter: number;
  reviewsAfter: number;
}

/**
 * REPLACE: the backup becomes the complete dataset. Sections absent from
 * the backup are removed (reviews not in the backup are pruned), then
 * everything is verified by read-back.
 */
/** A pending, unresolved recovery snapshot must never be overwritten:
 *  new restores are refused until the user Recovers or explicitly Keeps. */
export class RecoveryPendingError extends Error {
  constructor() {
    super('An interrupted restore is waiting to be recovered. Recover it or choose "Keep current data" in Backup & Restore before restoring again.');
  }
}

function assertNoPendingRecovery(): void {
  if (loadRecoverySnapshot() !== null) throw new RecoveryPendingError();
}

function restoreReplaceUnlocked(parsed: ParsedBackup): RestoreResult {
  assertNoPendingRecovery();
  const snap = snapshotAll();
  persistRecoverySnapshot(snap, 'replace'); // durable BEFORE any mutation
  try {
    const applied: string[] = [];
    const removed: string[] = [];
    let labWritten: unknown; // the lab is written with a bumped gen — verification compares THIS
    let challengesWritten: unknown;
    for (const name of ALL_SECTIONS) {
      const value = (parsed.envelope.sections as Record<string, unknown>)[name];
      if (name === 'reviews') {
        const wanted = new Set<string>(Object.keys((value as Record<string, unknown>) ?? {}));
        for (const id of existingReviewIds()) {
          if (!wanted.has(id)) {
            localStorage.removeItem(REVIEWS_PREFIX + id);
            removed.push(`review.${id}`);
          }
        }
        if (value !== undefined) {
          for (const [id, rep] of Object.entries(value as Record<string, unknown>)) {
            writeJsonChecked(REVIEWS_PREFIX + id, rep);
          }
          if (wanted.size > 0) applied.push('reviews');
        }
        continue;
      }
      const key = keyFor(name)!;
      if (value === undefined) {
        if (localStorage.getItem(key) !== null) {
          localStorage.removeItem(key);
          removed.push(name);
        }
        continue;
      }
      if (name === 'mistakeLab') {
        labWritten = writeLabSection(value);
      } else if (name === 'puzzleChallenges') {
        challengesWritten = writeGenBumpedSection(key, value);
      } else {
        writeJsonChecked(key, value);
      }
      applied.push(name);
    }
    verifyAgainst(parsed.envelope, { mistakeLab: labWritten, puzzleChallenges: challengesWritten });
    discardRecoverySnapshot(); // verified success — no recovery needed
    return summarize('replace', applied, removed);
  } catch (e) {
    if (e instanceof RecoveryPendingError) throw e;
    const report = rollbackToDetailedUnlocked(snap);
    if (report.ok) {
      // rollback fully verified by read-back — the durable snapshot is
      // no longer needed and is discarded
      discardRecoverySnapshot();
      if (e instanceof RestoreError) throw e;
      throw new RestoreError('rollback', `restore failed and was fully rolled back: ${(e as Error).message}`);
    }
    // incomplete rollback: KEEP the durable snapshot for manual recovery
    throw new RestoreError(
      'rollback',
      `restore failed and rollback could not fully restore (${report.failedKeys.join(', ')}). The recovery snapshot has been KEPT — use Recover in Backup & Restore.`,
    );
  }
}

/** post-restore verification: every section read back deep-equal.
    `written` overrides the envelope value for sections whose durable form
    legitimately differs from the file (the lab's bumped generation). */
function verifyAgainst(envelope: BackupEnvelope, written: Record<string, unknown> = {}): void {
  for (const name of ALL_SECTIONS) {
    const value = name in written ? written[name] : (envelope.sections as Record<string, unknown>)[name];
    if (value === undefined) continue;
    if (name === 'reviews') {
      for (const [id, rep] of Object.entries((value as Record<string, unknown>) ?? {})) {
        const back = localStorage.getItem(REVIEWS_PREFIX + id);
        if (back === null || JSON.stringify(JSON.parse(back)) !== JSON.stringify(rep)) {
          throw new RestoreError('mismatch', `verification failed for review ${id}`);
        }
      }
      continue;
    }
    const back = localStorage.getItem(keyFor(name)!);
    if (back === null || JSON.stringify(JSON.parse(back)) !== JSON.stringify(value)) {
      throw new RestoreError('mismatch', `verification failed for section ${name}`);
    }
  }
}

function summarize(mode: 'replace' | 'merge', applied: string[], removed: string[]): RestoreResult {
  const profile = localStorage.getItem(SECTION_KEYS.profile);
  const games = profile ? (JSON.parse(profile).games ?? []).length : 0;
  return {
    mode,
    applied,
    removed,
    gamesAfter: games,
    reviewsAfter: existingReviewIds().length,
  };
}

/* ---------------------------------- merge ---------------------------------- */

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function readSection(name: SectionName): unknown {
  const key = keyFor(name);
  if (key === null) return undefined;
  const raw = localStorage.getItem(key);
  return raw === null ? undefined : JSON.parse(raw);
}

function challengesAreInitial(t: unknown): boolean {
  if (!isObj(t)) return true;
  const empty = (v: unknown) => !v || (typeof v === 'object' && Object.keys(v as object).length === 0);
  return empty(t.history) && (t.active === undefined || t.active === null);
}

function trainingIsInitial(t: unknown): boolean {
  if (!isObj(t)) return true;
  const empty = (v: unknown) => !v || (typeof v === 'object' && Object.keys(v as object).length === 0);
  return (
    empty(t.endgame) &&
    empty(t.repScheduling) &&
    empty(t.motifs) &&
    empty(t.motifGames) &&
    (!isObj(t.adaptive) || !Array.isArray((t.adaptive as { queue?: unknown[] }).queue) || (t.adaptive as { queue: unknown[] }).queue.length === 0)
  );
}

/**
 * MERGE — union by stable id, existing-wins on conflict, per domain:
 * - profile: keep current profile fields; add only NEW games (by id).
 *   Historical aggregates (rating, puzzle stats) are never summed or
 *   overwritten — imported games are the only addition.
 * - studies / repertoires / practice: union by id, existing wins, so
 *   importing the same backup twice never duplicates anything.
 * - library: per-game tags/notes existing-wins; favorites union.
 * - training: replace-only domain — kept unless the current state is
 *   still initial (fresh install), in which case the backup seeds it.
 *   SR schedules and motif contributions are never summed (double count).
 * - reviews: fill only game ids with no cached report yet.
 * - mistakeLab: union by exercise id, existing-wins (SR histories are never
 *   summed or overwritten); the resumable session is device-local — the
 *   current one wins, an incoming one only seeds an empty lab.
 * - settings / activeGame / lastConfig: existing kept.
 */
function restoreMergeUnlocked(parsed: ParsedBackup): RestoreResult {
  assertNoPendingRecovery();
  const snap = snapshotAll();
  persistRecoverySnapshot(snap, 'merge'); // durable BEFORE any mutation
  try {
    const applied: string[] = [];
    const incoming = parsed.envelope.sections as Record<string, unknown>;
    const currentProfile = readSection('profile');
    const incomingProfile = incoming.profile;

    if (isObj(incomingProfile)) {
      if (!isObj(currentProfile)) {
        writeJsonChecked(SECTION_KEYS.profile, incomingProfile);
        applied.push('profile');
      } else {
        const currentIds = new Set<string>((Array.isArray(currentProfile.games) ? currentProfile.games : []).map((g) => (isObj(g) ? String(g.id) : '')).filter(Boolean));
        const newGames = (Array.isArray(incomingProfile.games) ? incomingProfile.games : []).filter((g) => isObj(g) && !currentIds.has(String(g.id)));
        if (newGames.length > 0) {
          const merged = { ...currentProfile, games: [...(newGames as unknown[]), ...(Array.isArray(currentProfile.games) ? currentProfile.games : [])] };
          writeJsonChecked(SECTION_KEYS.profile, merged);
          applied.push('profile');
        }
      }
    }

    for (const name of ['studies', 'repertoires', 'practice'] as const) {
      const inc = incoming[name];
      if (!Array.isArray(inc)) continue;
      const current = readSection(name);
      const currentIds = new Set<string>((Array.isArray(current) ? current : []).map((x) => (isObj(x) ? String(x.id) : '')).filter(Boolean));
      const additions = inc.filter((x) => isObj(x) && !currentIds.has(String(x.id)));
      if (current === undefined) {
        if (inc.length > 0) {
          writeJsonChecked(keyFor(name)!, inc);
          applied.push(name);
        }
        continue;
      }
      if (additions.length > 0) {
        writeJsonChecked(keyFor(name)!, [...additions, ...(current as unknown[])]);
        applied.push(name);
      }
    }

    const incLib = incoming.library;
    if (isObj(incLib) && isObj(readSection('library'))) {
      const cur = readSection('library') as Record<string, unknown>;
      const tags = { ...(incLib.tags as Record<string, string[]> | undefined), ...(cur.tags as Record<string, string[]> | undefined) };
      const notes = { ...(incLib.notes as Record<string, string> | undefined), ...(cur.notes as Record<string, string> | undefined) };
      const favorites = Array.from(new Set([...((cur.favorites as string[]) ?? []), ...((incLib.favorites as string[]) ?? [])]));
      writeJsonChecked(SECTION_KEYS.library, { tags, notes, favorites });
      applied.push('library');
    } else if (isObj(incLib) && readSection('library') === undefined) {
      writeJsonChecked(SECTION_KEYS.library, incLib);
      applied.push('library');
    }

    const incTraining = incoming.training;
    if (isObj(incTraining) && trainingIsInitial(readSection('training'))) {
      writeJsonChecked(SECTION_KEYS.training, incTraining);
      applied.push('training');
    }

    const incChallenges = incoming.puzzleChallenges;
    if (isObj(incChallenges) && challengesAreInitial(readSection('puzzleChallenges'))) {
      writeGenBumpedSection(keyFor('puzzleChallenges')!, incChallenges);
      applied.push('puzzleChallenges');
    }

    const incReviews = incoming.reviews;
    if (isObj(incReviews)) {
      const existing = new Set(existingReviewIds());
      let wrote = false;
      for (const [id, rep] of Object.entries(incReviews)) {
        if (existing.has(id)) continue;
        writeJsonChecked(REVIEWS_PREFIX + id, rep);
        wrote = true;
      }
      if (wrote) applied.push('reviews');
    }

    const incLab = incoming.mistakeLab;
    if (isObj(incLab)) {
      const cur = readSection('mistakeLab');
      if (!isObj(cur)) {
        // nothing local — the backup's lab seeds this device (cross-device
        // recovery of exercises, SR schedules and a resumable session)
        writeLabSection(incLab);
        applied.push('mistakeLab');
      } else {
        // union by exercise id, EXISTING-WINS: the same (game,ply) on two
        // devices is one training history — SR records are never summed or
        // overwritten (the documented training-domain philosophy). The
        // resumable session is device-local state: the current one wins;
        // an incoming session only seeds a device that has none.
        const curEx = Array.isArray(cur.exercises) ? (cur.exercises as unknown[]) : [];
        const incEx = Array.isArray(incLab.exercises) ? (incLab.exercises as unknown[]) : [];
        const curIds = new Set(curEx.filter(isObj).map((x) => String((x as { id?: unknown }).id ?? '')).filter(Boolean));
        // existing-wins against the DEVICE — and each accepted incoming id
        // joins the seen set, so duplicates WITHIN the backup itself are
        // appended once, never twice
        const seen = new Set(curIds);
        const additions: unknown[] = [];
        for (const x of incEx) {
          const id = isObj(x) ? String((x as { id?: unknown }).id ?? '') : '';
          if (!id || seen.has(id)) continue;
          seen.add(id);
          additions.push(x);
        }
        const curSession = isObj(cur.session) ? cur.session : null;
        const incSession = isObj(incLab.session) ? incLab.session : null;
        const lastHarvest = Math.max(isNum(cur.lastHarvestAt) ? (cur.lastHarvestAt as number) : 0, isNum(incLab.lastHarvestAt) ? (incLab.lastHarvestAt as number) : 0);
        if (additions.length > 0 || (!curSession && incSession)) {
          writeLabSection({
            ...cur,
            exercises: additions.length > 0 ? [...curEx, ...additions] : curEx,
            session: curSession ?? incSession ?? undefined,
            lastHarvestAt: lastHarvest > 0 ? lastHarvest : undefined,
          });
          applied.push('mistakeLab');
        }
      }
    }

    discardRecoverySnapshot(); // verified success — no recovery needed
    return summarize('merge', applied, []);
  } catch (e) {
    if (e instanceof RecoveryPendingError) throw e;
    const report = rollbackToDetailedUnlocked(snap);
    if (report.ok) {
      discardRecoverySnapshot();
      if (e instanceof RestoreError) throw e;
      throw new RestoreError('rollback', `merge failed and was fully rolled back: ${(e as Error).message}`);
    }
    throw new RestoreError(
      'rollback',
      `merge failed and rollback could not fully restore (${report.failedKeys.join(', ')}). The recovery snapshot has been KEPT — use Recover in Backup & Restore.`,
    );
  }
}

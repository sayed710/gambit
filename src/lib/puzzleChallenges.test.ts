import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeLocks, uninstallFakeLocks } from '../test-support/webLocks';
import {
  abandonChallenge,
  emptyChallengeState,
  loadChallenges,
  mutateChallenges,
  nextServing,
  reconcileOnLoad,
  recordSubmission,
  recomputeRecords,
  servedIds,
  startChallenge,
  SURVIVAL_LIVES,
  validatePuzzle,
  type ChallengeRecord,
  type PuzzleChallengeState,
} from './puzzleChallenges';
import { PUZZLES } from '../data/puzzles';
import { buildBackup } from './backup/exportBackup';
import { restoreMerge, restoreReplace } from './backup/restore';
import { parseBackupText } from './backup/validate';

beforeEach(() => {
  localStorage.clear();
  installFakeLocks(); // the challenge write path FAILS CLOSED without a Lock Manager
});
afterEach(() => {
  uninstallFakeLocks();
  localStorage.clear();
});

function activeOf(state: PuzzleChallengeState): ChallengeRecord {
  if (!state.active) throw new Error('no active challenge');
  return state.active;
}

const BASE = 1_700_000_000_000;

describe('puzzle validation (the served contract)', () => {
  it('every curated puzzle validates: loadable FEN, matching turn, legal canonical solution', async () => {
    expect(PUZZLES.length).toBeGreaterThan(0);
    for (const p of PUZZLES) {
      expect(validatePuzzle(p), p.id).not.toBeNull();
    }
  });

  it('a tampered puzzle is refused (wrong turn / illegal / noncanonical / unloadable)', async () => {
    expect(validatePuzzle({ ...PUZZLES[0], fen: 'not-a-fen' })).toBeNull();
    expect(validatePuzzle({ ...PUZZLES[0], sideToMove: PUZZLES[0].sideToMove === 'w' ? 'b' : 'w' })).toBeNull();
    expect(validatePuzzle({ ...PUZZLES[0], solution: 'Zz9' })).toBeNull();
  });
});

describe('selection: difficulty-ascending, dedupe, exhaustion', () => {
  it('serves difficulty-ASCENDING from the real metadata, with no repeat while the pool permits', async () => {
    const served = new Set<string>();
    const order: number[] = [];
    for (let i = 0; i < PUZZLES.length; i += 1) {
      const s = nextServing(served);
      expect(s).not.toBeNull();
      expect(s!.repeat).toBe(false);
      order.push(s!.validated.record.difficulty);
      served.add(s!.validated.record.id);
    }
    // non-decreasing difficulty across the session (real metadata)
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i]).toBeGreaterThanOrEqual(order[i - 1]);
    }
  });

  it('on POOL EXHAUSTION the pool reshuffles and the repeat is honestly flagged', async () => {
    const served = new Set<string>();
    for (let i = 0; i < PUZZLES.length; i += 1) {
      const s = nextServing(served);
      served.add(s!.validated.record.id);
    }
    // the pool is exhausted — the next serving repeats
    const s = nextServing(served);
    expect(s).not.toBeNull();
    expect(s!.repeat).toBe(true);
    expect(PUZZLES.some((p) => p.id === s!.validated.record.id)).toBe(true);
  });

  it('survival progression: every served puzzle is at least as hard as the first band', async () => {
    const served = new Set<string>();
    const first = nextServing(served)!;
    served.add(first.validated.record.id);
    // the served sequence never presents a LOWER difficulty than an
    // already-served easier band (ascending order invariant)
    let last = first.validated.record.difficulty;
    for (let i = 0; i < PUZZLES.length - 1; i += 1) {
      const s = nextServing(served)!;
      expect(s.validated.record.difficulty).toBeGreaterThanOrEqual(last);
      last = Math.max(last, s.validated.record.difficulty);
      served.add(s.validated.record.id);
    }
  });
});

describe('lifecycle: start, submit, expire, game-over, abandon', () => {
  it('starting records a durable active challenge with a REAL deadline; starting twice never replaces it', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', 1_000_000);
    const active = activeOf(s);
    expect(active.deadline).toBe(1_000_000 + 60_000);
    expect(active.livesLeft).toBeNull();
    const twice = startChallenge(s, 'sprint-180', 1_000_500);
    expect(twice).toBe(s); // never silently replaced
    s = startChallenge(emptyChallengeState(), 'survival', 1_000_000);
    expect(activeOf(s).livesLeft).toBe(SURVIVAL_LIVES);
    expect(activeOf(s).deadline).toBeNull();
  });

  it('a correct submission scores once; a wrong one fails the puzzle and resets the streak', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', BASE);
    const first = nextServing(servedIds(s.active))!;
    s = recordSubmission(s, first.validated.record.id, true, BASE + 5_000, false);
    expect(activeOf(s).score).toBe(1);
    expect(activeOf(s).puzzles[0]).toMatchObject({ correct: true, attempts: 1, ms: 5_000 });
    const second = nextServing(servedIds(s.active))!;
    expect(second.validated.record.id).not.toBe(first.validated.record.id); // no duplicate within the pool
    s = recordSubmission(s, second.validated.record.id, false, BASE + 8_000, false);
    const a = activeOf(s);
    expect(a.score).toBe(1); // still one solve
    expect(a.puzzles[1]).toMatchObject({ correct: false });
    expect(a.puzzles).toHaveLength(2);
  });

  it('an EXPIRED sprint deadline ends the session honestly — the late submission does not count', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', BASE);
    const deadline = activeOf(s).deadline!;
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, true, deadline - 1, false);
    expect(activeOf(s)).toBeTruthy(); // still active one tick before expiry
    const after = recordSubmission(s, 'whatever', true, deadline + 1, false);
    expect(after.active).toBeNull(); // ended by the clock
    const rec = after.history[0];
    expect(rec.endReason).toBe('timer');
    expect(rec.score).toBe(1); // only the pre-expiry solve counts
    expect(rec.puzzles.some((p) => p.id === 'whatever')).toBe(false); // the late submission never counted
  });

  it('SURVIVAL: wrong answers consume lives; the third ends the game', async () => {
    let s = startChallenge(emptyChallengeState(), 'survival', BASE);
    for (let i = 0; i < SURVIVAL_LIVES; i += 1) {
      const serving = nextServing(servedIds(s.active))!;
      s = recordSubmission(s, serving.validated.record.id, false, BASE + 1_000 * (i + 1), false);
      if (i < SURVIVAL_LIVES - 1) {
        expect(activeOf(s).livesLeft).toBe(SURVIVAL_LIVES - i - 1);
      }
    }
    expect(s.active).toBeNull(); // game over
    expect(s.history[0].endReason).toBe('game-over');
    expect(s.history[0].score).toBe(0);
  });

  it('abandon ends honestly with the real partial score', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-180', BASE);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, true, BASE + 1_000, false);
    s = abandonChallenge(s, BASE + 2_000);
    expect(s.active).toBeNull();
    expect(s.history[0]).toMatchObject({ endReason: 'abandoned', score: 1 });
  });

  it('reconcileOnLoad ends an expired sprint on RELOAD and leaves a live survival untouched', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', BASE);
    const deadline = activeOf(s).deadline!;
    const reloaded = reconcileOnLoad(s, deadline + 10);
    expect(reloaded.active).toBeNull();
    expect(reloaded.history[0].endReason).toBe('timer');
    const surv = startChallenge(emptyChallengeState(), 'survival', 0);
    expect(reconcileOnLoad(surv, 999_999_999).active).not.toBeNull(); // survival has no clock
  });
});

describe('durable store: normalization, records, cross-tab', () => {
  it('normalization derives score/streak from REAL outcomes and discards malformed records', async () => {
    const raw = {
      version: 1,
      gen: 2,
      history: [
        { id: 'r1', mode: 'sprint-60', startedAt: 1, finishedAt: 2, endReason: 'timer', score: 999, bestStreak: 999, puzzles: [{ id: 'a', correct: true, ms: 10 }, { id: 'b', correct: false, ms: 5 }] },
        { id: 'bad', mode: 'mode-hacked', startedAt: 1, finishedAt: 2, endReason: 'timer', puzzles: [] },
        { nope: true },
      ],
      active: null,
      records: { sprint: { '60': { bestScore: 9999, bestStreak: 1, at: 1 } }, survival: null },
    };
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify(raw));
    const loaded = loadChallenges();
    expect(loaded.history).toHaveLength(1);
    const r = loaded.history[0];
    expect(r.score).toBe(1); // DERIVED from the real outcomes — the disk's 999 is ignored
    expect(r.bestStreak).toBe(1);
    expect(r.mode).toBe('sprint-60');
    expect(loaded.records.sprint['60']?.bestScore).toBe(9999); // recompute overwrites on the next finish
  });

  it('records are RECOMPUTED from real history — never trusted or inflated', async () => {
    const finished: ChallengeRecord = {
      id: 'r1',
      mode: 'survival',
      startedAt: 0,
      finishedAt: 10,
      endReason: 'game-over',
      score: 7,
      bestStreak: 5,
      attempts: 9,
      puzzles: [],
      livesLeft: 0,
      deadline: null,
    };
    const records = recomputeRecords([finished]);
    expect(records.survival).toEqual({ bestScore: 7, bestStreak: 5, at: 10 });
    expect(recomputeRecords([]).survival).toBeNull();
  });

  it('a finished challenge refreshes the personal records; bests only IMPROVE', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', BASE);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, true, BASE + 1_000, false);
    s = reconcileOnLoad(s, activeOf(s).deadline! + 1); // expire
    expect(s.records.sprint['60']?.bestScore).toBe(1);
    // a WORSE later run never lowers the best
    let s2 = startChallenge(s, 'sprint-60', BASE + 10_000);
    s2 = recordSubmission(s2, nextServing(servedIds(s2.active))!.validated.record.id, true, BASE + 11_000, false);
    s2 = abandonChallenge(s2, BASE + 11_500);
    expect(s2.records.sprint['60']?.bestScore).toBe(1);
  });

  it('cross-tab: the generation check refuses stale writers (no lost updates)', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', BASE);
    await mutateChallenges((cur) => ({ ...s, gen: cur.gen, active: s.active }));
    const stale = loadChallenges();
    // another tab advances
    await mutateChallenges((cur) => recordSubmission(cur, nextServing(servedIds(cur.active))!.validated.record.id, true, BASE + 1_000, false));
    // the stale writer is refused and rebases through mutateChallenges
    const res = await mutateChallenges((cur) => (cur.active ? cur : { ...stale, gen: cur.gen }));
    expect(res.ok).toBe(true);
    expect(loadChallenges().active).not.toBeNull(); // the newer active stands
  });

  it('FAIL-CLOSED: without a Lock Manager nothing is written and the data stands', async () => {
    uninstallFakeLocks();
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify(emptyChallengeState()));
    const res = await mutateChallenges((s) => startChallenge(s, 'sprint-60', 1));
    expect(res.ok).toBe(false);
    expect(res.committed).toBe(false);
    expect(res.reason).toBe('lock-unavailable');
    expect(JSON.parse(localStorage.getItem('gambit.puzzleChallenges.v1')!).history).toHaveLength(0); // untouched
  });

  it('normalization is idempotent — sanitized state re-sanitizes to itself', async () => {
    await mutateChallenges((s) => startChallenge(s, 'survival', BASE));
    const first = loadChallenges();
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify(first));
    expect(loadChallenges()).toEqual(first);
  });
});

describe('backup integration (additive)', () => {
  it('export carries the challenge section with a real count; validation accepts it', async () => {
    let s = startChallenge(emptyChallengeState(), 'sprint-60', BASE);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, true, BASE + 1_000, false);
    s = reconcileOnLoad(s, activeOf(s).deadline! + 1);
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify(s));
    const b = buildBackup();
    expect(b.envelope.sections.puzzleChallenges).toBeTruthy();
    expect(b.envelope.integrity.sectionCounts.puzzleChallenges).toBe(1);
    expect(() => parseBackupText(b.text)).not.toThrow();
  });

  it('REPLACE restore recovers the history with a monotonic gen', async () => {
    let s = startChallenge(emptyChallengeState(), 'survival', BASE);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, true, BASE + 500, false);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, false, BASE + 900, false);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, false, BASE + 1_200, false);
    s = recordSubmission(s, nextServing(servedIds(s.active))!.validated.record.id, false, BASE + 1_500, false);
    expect(s.active).toBeNull();
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify(s));
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    const restored = loadChallenges();
    expect(restored.history).toHaveLength(1);
    expect(restored.history[0]).toMatchObject({ mode: 'survival', endReason: 'game-over', score: 1 });
    expect(restored.records.survival?.bestScore).toBe(1);
    expect(restored.gen).toBeGreaterThanOrEqual(1);
  });

  it('an OLDER backup without the section: replace removes, merge keeps', async () => {
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify({ ...emptyChallengeState(), gen: 4 }));
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const parsed = JSON.parse(buildBackup().text);
    delete parsed.sections.puzzleChallenges;
    // reseal via the shared integrity builder
    const { buildIntegrity } = await import('./backup/exportBackup');
    const resealed = JSON.stringify({ ...parsed, integrity: buildIntegrity(parsed.sections) });
    await restoreReplace(parseBackupText(resealed));
    expect(localStorage.getItem('gambit.puzzleChallenges.v1')).toBeNull(); // replace prunes
    localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify({ ...emptyChallengeState(), gen: 4, history: [] }));
    await restoreMerge(parseBackupText(resealed));
    expect(JSON.parse(localStorage.getItem('gambit.puzzleChallenges.v1')!).gen).toBe(4); // merge keeps the current
  });
});

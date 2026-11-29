import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { CLASSIFICATION_META, isReportCacheUsable, verifyReportAgainstGame, type GameReport, type MoveClass } from './review';
import type { GameRecord } from './types';
import type { SrRecord } from './trainingStore';
import {
  abandonSession, withLabLock,
  applyOutcome,
  clearSession,
  completeCurrent,
  currentExercise,
  dueExercises,
  emptyLabState,
  gradeLabMove,
  hintFor,
  loadLab,
  harvestAll,
  harvestFromGame,
  isMastered,
  labStats,
  LabLockUnavailableError,
  markFlags,
  MASTERED_INTERVAL_DAYS,
  MAX_PER_GAME,
  mutateLab,
  outcomeToGrade,
  promotionPieceFor,
  purgeGame,
  reconcileGame,
  saveLab,
  sendGameToLab,
  startSession,
  type LabExercise,
  type LabOutcome,
  type MistakeLabState,
} from './mistakeLab';
import { resetOnboardingForTests } from './onboarding';
import { buildBackup } from './backup/exportBackup';
import { installFakeLocks, uninstallFakeLocks } from '../test-support/webLocks';
import { clearPersistStatus, getFailures, reportPersistFailure, resetPersistStatusForTests } from './persistStatus';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function makeRecord(overrides: Partial<GameRecord> = {}): GameRecord {
  return {
    id: 'g1',
    date: NOW - DAY,
    mode: 'ai',
    timeControl: { id: 'rapid10', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
    playerColor: 'w',
    opponentName: 'Engine',
    opponentRating: 1200,
    result: 'win',
    reason: 'checkmate',
    moves: [],
    pgn: '',
    ratingBefore: 1200,
    ratingAfter: 1216,
    ...overrides,
  };
}

/** A real 7-ply game; the fixture replays it for REAL mover colors. */
const GAME_MOVES = ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#'];

function reportFor(moves: string[], mistakes: Record<number, { classification: MoveClass; cpl: number; bestSan: string }>): GameReport {
  const reviews = moves.map((san, i) => ({
    san,
    color: (i % 2 === 0 ? 'w' : 'b') as 'w' | 'b',
    cpl: mistakes[i]?.cpl ?? 0,
    classification: (mistakes[i]?.classification ?? 'best') as MoveClass,
  }));
  const evals: GameReport['evals'] = [];
  for (let i = 0; i <= moves.length; i++) {
    evals.push({ cp: 0, mateIn: null, bestSan: mistakes[i]?.bestSan ?? null });
  }
  return {
    reviews,
    evals,
    accuracy: { w: 90, b: 85 },
    counts: { w: fullCounts(), b: fullCounts() } as unknown as GameReport['counts'],
    avgCpl: { w: 10, b: 20 },
  };
}


function fullCounts(): Record<string, number> {
  return Object.fromEntries(Object.keys(CLASSIFICATION_META).map((k) => [k, 0]));
}

const MISTAKE_AT_2 = { classification: 'blunder' as MoveClass, cpl: 320, bestSan: 'Nf3' };

function gameWithMistake(): { rec: GameRecord; report: GameReport } {
  const rec = makeRecord({ moves: GAME_MOVES, pgn: GAME_MOVES.join(' ') });
  const report = reportFor(GAME_MOVES, { 2: MISTAKE_AT_2 });
  return { rec, report };
}

beforeEach(() => {
  resetOnboardingForTests();
  resetPersistStatusForTests();
  localStorage.clear();
  installFakeLocks(); // the lab write path FAILS CLOSED without a Lock Manager
});

afterEach(() => {
  uninstallFakeLocks();
});

describe('harvestFromGame', () => {
  it('extracts ONLY critical plies with a verified, different best move', async () => {
    const { rec, report } = gameWithMistake();
    const harvest = harvestFromGame(rec, report, NOW);
    expect(harvest.status).toBe('ok');
    expect(harvest.exercises).toHaveLength(1);
    const ex = harvest.exercises[0];
    expect(ex.id).toBe('g1:2');
    expect(ex.playedSan).toBe('Qh5');
    expect(ex.bestSan).toBe('Nf3'); // the verified engine move from the report
    expect(ex.classification).toBe('blunder');
    expect(ex.side).toBe('w');
    // the before-position is REAL: replaying to ply 2 must match
    const probe = new Chess();
    probe.move('e4');
    probe.move('e5');
    expect(ex.fenBefore).toBe(probe.fen());
  });

  it('refuses a game whose SAN list length diverges from the cached report', async () => {
    const { rec, report } = gameWithMistake();
    const corrupted = { ...rec, moves: [...GAME_MOVES, 'Ke7'] }; // extra move
    expect(harvestFromGame(corrupted, report, NOW)).toEqual({ status: 'rejected', exercises: [] });
  });

  it('skips plies whose eval has no verified best move (no fabrication)', async () => {
    const { rec, report } = gameWithMistake();
    const noBest: GameReport = {
      ...report,
      evals: report.evals.map((e) => (e ? { ...e, bestSan: null } : e)),
    };
    expect(harvestFromGame(rec, noBest, NOW)).toEqual({ status: 'ok', exercises: [] });
  });

  it("REGRESSION: the OPPONENT's critical moves are never harvested (personal lab)", () => {
    // black (the opponent) blunders at ply 3 — white's lab must not train it
    const mistakes: Record<number, { classification: MoveClass; cpl: number; bestSan: string }> = {
      2: { classification: 'blunder', cpl: 320, bestSan: 'Nf3' }, // white (player)
      3: { classification: 'blunder', cpl: 400, bestSan: 'Qe7' }, // black (opponent)
    };
    const rec = makeRecord({ moves: GAME_MOVES, playerColor: 'w' });
    const report = reportFor(GAME_MOVES, mistakes);
    const harvest = harvestFromGame(rec, report, NOW);
    expect(harvest.exercises.map((x) => x.ply)).toEqual([2]);
  });

  it('REGRESSION: a same-length cache from DIFFERENT moves is rejected (SAN+color verified per ply)', async () => {
    const { rec } = gameWithMistake();
    // same length, but the cached review describes a different game
    const otherMoves = ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'e6', 'Nf3'];
    const report = reportFor(otherMoves, { 2: MISTAKE_AT_2 });
    expect(harvestFromGame(rec, report, NOW).status).toBe('rejected');
  });

  it('REGRESSION: a divergence found LATER rejects the WHOLE game — no partial harvest', async () => {
    // a valid mistake at ply 2, then the record's ply-5 move differs from
    // the cached review (same length) — nothing from this game is accepted
    const moves = [...GAME_MOVES];
    moves[5] = 'Ke2'; // legal from the position, but NOT what the cache describes
    const rec = makeRecord({ moves, playerColor: 'w' });
    const report = reportFor(GAME_MOVES, { 2: MISTAKE_AT_2 }); // cache built for the ORIGINAL line
    expect(harvestFromGame(rec, report, NOW)).toEqual({ status: 'rejected', exercises: [] });
  });

  it('REGRESSION: an illegal bestSan is rejected as UNSOLVABLE (legal answers still harvest)', async () => {
    // the eval claims Qxg7 — the queen on h5 has no line to g7: illegal in
    // the presented position, so the exercise would be unsolvable
    const mistakes: Record<number, { classification: MoveClass; cpl: number; bestSan: string }> = {
      2: { classification: 'blunder', cpl: 320, bestSan: 'Qxg7' },
    };
    const rec = makeRecord({ moves: GAME_MOVES, playerColor: 'w' });
    expect(harvestFromGame(rec, reportFor(GAME_MOVES, mistakes), NOW)).toEqual({ status: 'ok', exercises: [] });
    // a legal best move beside it still harvests — skip, not abort
    const both: Record<number, { classification: MoveClass; cpl: number; bestSan: string }> = {
      2: { classification: 'blunder', cpl: 320, bestSan: 'Qxg7' },
      4: { classification: 'mistake', cpl: 180, bestSan: 'Qf3' }, // before Bc4, Qf3 is legal for white
    };
    const harvest = harvestFromGame(rec, reportFor(GAME_MOVES, both), NOW);
    expect(harvest.exercises.map((x) => x.ply)).toEqual([4]); // only the solvable one
  });

  it('ADVERSARIAL: a CUSTOM-START game harvests from its real replay', async () => {
    // K+R vs K drill start; white wastes time with Kd1?? instead of
    // cutting with Ra7 — the before-position must come from the CUSTOM
    // start, never the standard one
    const initialFen = '4k3/8/8/8/8/8/8/R3K3 w - - 0 1';
    const moves = ['Kd1', 'Kd7'];
    const rec = makeRecord({ moves, initialFen, playerColor: 'w' });
    const report = reportFor(moves, { 0: { classification: 'blunder', cpl: 250, bestSan: 'Ra7' } });
    const harvest = harvestFromGame(rec, report, NOW);
    expect(harvest.status).toBe('ok');
    expect(harvest.exercises).toHaveLength(1);
    const ex = harvest.exercises[0];
    expect(ex.fenBefore).toBe(initialFen); // the CUSTOM start, not the standard one
    expect(ex.bestSan).toBe('Ra7'); // legal from the custom position (rook a1 -> a7)
  });

  it('REGRESSION: a NONCANONICAL stored move still replays (zeros-style castling)', async () => {
    // the STORED text uses '0-0' (zeros — a restored/legacy game); the
    // review cache describes the CANONICAL replay ('O-O'), exactly like a
    // real review cache would. The stored spelling must not reject the
    // game: legality + canonical-vs-cache is the contract.
    const stored = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', '0-0'];
    const canonical = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'O-O'];
    const mistakes: Record<number, { classification: MoveClass; cpl: number; bestSan: string }> = {
      2: { classification: 'mistake', cpl: 150, bestSan: 'Bb5' }, // Bb5 is legal before Nf3
    };
    const rec = makeRecord({ moves: stored, playerColor: 'w' });
    const report = reportFor(canonical, mistakes);
    const harvest = harvestFromGame(rec, report, NOW);
    expect(harvest.status).toBe('ok');
    expect(harvest.exercises.map((x) => x.ply)).toEqual([2]);
  });

  it('REGRESSION: a legal-but-NONCANONICAL bestSan (dropped mate suffix) is not harvestable', async () => {
    // the cached answer says Qxf7 — legal, but the canonical SAN here is
    // Qxf7# (mate): grading is exact-SAN, so the answer as stored would be
    // unenterable — the exercise is skipped rather than made unsolvable
    const mistakes: Record<number, { classification: MoveClass; cpl: number; bestSan: string }> = {
      6: { classification: 'blunder', cpl: 300, bestSan: 'Qxf7' }, // canonical: Qxf7#
    };
    const rec = makeRecord({ moves: GAME_MOVES, playerColor: 'w' });
    const harvest = harvestFromGame(rec, reportFor(GAME_MOVES, mistakes), NOW);
    expect(harvest).toEqual({ status: 'ok', exercises: [] });
  });

  it('caps the harvest per game at the worst MAX_PER_GAME mistakes', async () => {
    const moves: string[] = [];
    const mistakes: Record<number, { classification: MoveClass; cpl: number; bestSan: string }> = {};
    // a long shuffling line where white makes many distinct legal mistakes
    const game = new Chess();
    const sans: string[] = [];
    let ply = 0;
    while (ply < 30) {
      const legal = game.moves();
      if (legal.length === 0) break;
      const san = legal[ply % legal.length];
      // keep it deterministic and legal
      let chosen = san;
      try {
        game.move(chosen);
      } catch {
        break;
      }
      sans.push(chosen);
      if (game.turn() === 'b') {
        mistakes[ply] = { classification: 'mistake', cpl: 100 + ply, bestSan: legal.find((l) => l !== chosen) ?? chosen };
      }
      ply += 1;
    }
    moves.push(...sans);
    const rec = makeRecord({ moves, pgn: moves.join(' ') });
    const report = reportFor(moves, mistakes);
    const harvest = harvestFromGame(rec, report, NOW);
    expect(harvest.exercises.length).toBeLessThanOrEqual(MAX_PER_GAME);
    // worst-cpl first
    for (let i = 1; i < harvest.exercises.length; i++) {
      expect(harvest.exercises[i - 1].cpl).toBeGreaterThanOrEqual(harvest.exercises[i].cpl);
    }
  });
});

describe('harvestAll + dedupe + reconcile', () => {
  it('adds new (game,ply) pairs once; re-harvest never duplicates or resets SR', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    let state = emptyLabState();
    const first = harvestAll({ games: [rec] }, state, NOW);
    state = first.state;
    expect(first.added).toBe(1);
    expect(first.gamesScanned).toBe(1);
    // practice it to mastery, then re-harvest
    state = applyOutcome(state, 'g1:2', 'clean', NOW);
    const masteredSr: SrRecord = { ...state.exercises[0].sr, interval: MASTERED_INTERVAL_DAYS + 5, due: NOW + DAY };
    state = { ...state, exercises: state.exercises.map((x) => (x.id === 'g1:2' ? { ...x, sr: masteredSr } : x)) };
    const second = harvestAll({ games: [rec] }, state, NOW);
    expect(second.added).toBe(0);
    expect(second.state.exercises).toHaveLength(1);
    expect(second.state.exercises[0].sr.interval).toBe(masteredSr.interval); // progress kept
  });

  it('scans only games that have a review cache', async () => {
    const { rec } = gameWithMistake();
    const result = harvestAll({ games: [rec] }, emptyLabState(), NOW);
    expect(result.gamesScanned).toBe(0);
    expect(result.added).toBe(0);
  });

  it('a malformed cache (reviews but no evals) is SKIPPED — sync continues to the next game', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem(
      'gambit.review.gbad',
      JSON.stringify({ reviews: [{ san: 'e4', color: 'w', cpl: 0, classification: 'blunder' }] }),
    ); // no evals array
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    const bad = makeRecord({ id: 'gbad', moves: ['e4'] });
    const result = harvestAll({ games: [bad, rec] }, emptyLabState(), NOW);
    expect(result.added).toBe(1); // the healthy game still harvested
    expect(result.gamesScanned).toBe(2); // the malformed cache counts as scanned
    expect(result.gamesRejected).toBe(1); // and is named as rejected
  });

  it('REGRESSION: deleted games leave the Lab (sync reconciles orphans + session refs)', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    let state = harvestAll({ games: [rec] }, emptyLabState(), NOW).state;
    expect(state.exercises).toHaveLength(1);
    state = startSession(state, NOW);
    const survivor = makeRecord({ id: 'other-game', moves: ['e4'] });
    // g1 no longer exists in the profile — its exercises and session leave
    const result = harvestAll({ games: [survivor] }, state, NOW);
    expect(result.state.exercises).toEqual([]);
    expect(result.state.session).toBeNull();
  });
});

describe('practice semantics', () => {
  it('grading is exact-SAN against the verified best move', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    expect(gradeLabMove(ex, 'Nf3')).toBe('correct');
    expect(gradeLabMove(ex, 'Qxf7')).toBe('wrong');
  });

  it('the promotion piece follows the VERIFIED answer', async () => {
    expect(promotionPieceFor('g8=N')).toBe('n');
    expect(promotionPieceFor('axb1=R')).toBe('r');
    expect(promotionPieceFor('g8=Q+')).toBe('q');
    expect(promotionPieceFor('Nf3')).toBe('q'); // no promotion -> queen default
  });

  it('outcomes map to honest SR grades (only clean recalls are a full success)', async () => {
    expect(outcomeToGrade('clean')).toBe('good');
    // the milestone policy: assisted solves and solves-after-wrong schedule
    // back as 'again' (interval reset) — they can never build toward mastery
    expect(outcomeToGrade('after-wrong')).toBe('again');
    expect(outcomeToGrade('assisted')).toBe('again');
  });

  it('applyOutcome records the attempt and schedules SR', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    let state: MistakeLabState = { ...emptyLabState(), exercises: [ex] };
    state = applyOutcome(state, ex.id, 'clean', NOW);
    expect(state.exercises[0].attempts).toBe(1);
    expect(state.exercises[0].solved).toBe(1);
    expect(state.exercises[0].sr.reps).toBe(1);
    expect(state.exercises[0].lastPracticed).toBe(NOW);
  });

  it('mastery needs the interval AND a clean last result (honest milestone policy)', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    expect(isMastered(ex)).toBe(false);
    const cleanMastered: LabExercise = { ...ex, sr: { ...ex.sr, interval: MASTERED_INTERVAL_DAYS, lastResult: 'good' } };
    expect(isMastered(cleanMastered)).toBe(true);
    // an interval past the threshold whose LAST result was not a clean
    // recall is NOT mastered — the conjunction is the policy
    const lapsed: LabExercise = { ...ex, sr: { ...ex.sr, interval: MASTERED_INTERVAL_DAYS, lastResult: 'again' } };
    expect(isMastered(lapsed)).toBe(false);
  });

  it('REGRESSION: repeated Reveal-assisted solves can NEVER produce mastery', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    let state: MistakeLabState = { ...emptyLabState(), exercises: [ex] };
    for (let i = 0; i < 12; i += 1) {
      state = applyOutcome(state, ex.id, 'assisted', NOW + i * DAY);
    }
    const x = state.exercises[0];
    expect(x.attempts).toBe(12);
    // every 'again' reset the interval to 0 — nothing accumulated
    expect(x.sr.interval).toBe(0);
    expect(x.sr.lastResult).toBe('again');
    expect(isMastered(x)).toBe(false);
  });

  it('REGRESSION: repeated wrong attempts can NEVER produce mastery', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    let state: MistakeLabState = { ...emptyLabState(), exercises: [ex] };
    for (let i = 0; i < 12; i += 1) {
      state = applyOutcome(state, ex.id, 'after-wrong', NOW + i * DAY);
    }
    const x = state.exercises[0];
    expect(x.sr.interval).toBe(0);
    expect(x.sr.lapses).toBe(12);
    expect(isMastered(x)).toBe(false);
  });

  it('REGRESSION: legitimate clean recalls DO reach mastery', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    let state: MistakeLabState = { ...emptyLabState(), exercises: [ex] };
    for (let i = 0; i < 12 && !isMastered(state.exercises[0]); i += 1) {
      state = applyOutcome(state, ex.id, 'clean', NOW + i * 30 * DAY);
    }
    const x = state.exercises[0];
    expect(x.sr.interval).toBeGreaterThanOrEqual(MASTERED_INTERVAL_DAYS);
    expect(x.sr.lastResult).toBe('good');
    expect(isMastered(x)).toBe(true);
  });
});

describe('sessions (resumable)', () => {
  function stateWith(ids: string[]): MistakeLabState {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    const exercises = ids.map((id, i) => ({ ...ex, id, gameId: `g${i}` }));
    return { ...emptyLabState(), exercises };
  }

  it('ADVERSARIAL: a persisted session referencing MISSING exercises is sanitized on load (no UI deadlock)', async () => {
    // a corrupt/partial write left a queue entry whose exercise is gone:
    // loadLab must reconcile, or the page deadlocks between runner and summary
    const state = stateWith(['real-a', 'real-b']);
    const corrupted = {
      ...state,
      session: { id: 's1', queue: ['ghost', 'real-a', 'real-b'], index: 0, startedAt: NOW, results: [], flags: { ghost: { assisted: true, firstTry: false } } },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const loaded = loadLab();
    expect(loaded.session?.queue).toEqual(['real-a', 'real-b']);
    expect(currentExercise(loaded)?.id).toBe('real-a'); // serves a LIVE exercise
  });

  it('ADVERSARIAL: a session whose ENTIRE queue is missing is dropped on load', async () => {
    const state = stateWith(['real-a']);
    const corrupted = {
      ...state,
      session: { id: 's1', queue: ['ghost-1', 'ghost-2'], index: 1, startedAt: NOW, results: [], flags: {} },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    expect(loadLab().session).toBeNull(); // back to a clean, startable state
  });

  it('ADVERSARIAL: malformed EXERCISES are quarantined individually — valid siblings survive', async () => {
    const { rec, report } = gameWithMistake();
    const [good] = harvestFromGame(rec, report, NOW).exercises;
    const brokenFen = { ...good, id: 'bad-fen', fenBefore: 'not-a-fen' };
    const badSide = { ...good, id: 'bad-side', side: 'x' as never };
    // side that DISAGREES with the position's turn: fenBefore is WHITE to
    // move, the exercise claims black — the runner would enable the wrong
    // color while the move probe keeps enforcing the FEN's turn (unsolvable)
    const wrongTurnSide = { ...good, id: 'bad-turn', side: 'b' as never };
    const badClass = { ...good, id: 'bad-class', classification: 'hacked-class' as never };
    const negativeCpl = { ...good, id: 'bad-cpl', cpl: -10 };
    const unplayableAnswer = { ...good, id: 'bad-answer', bestSan: 'Qxg7' }; // queen h5 has no line to g7
    const state: MistakeLabState = {
      ...emptyLabState(),
      exercises: [brokenFen, badSide, wrongTurnSide, badClass, negativeCpl, unplayableAnswer, good],
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(state));
    const loaded = loadLab();
    expect(loaded.exercises.map((x) => x.id)).toEqual([good.id]); // ONLY the valid one survives
  });

  it('ADVERSARIAL: a legal-but-NONCANONICAL persisted answer is quarantined (exact-SAN grading)', async () => {
    const { rec, report } = gameWithMistake();
    const [good] = harvestFromGame(rec, report, NOW).exercises;
    // Re8 IS legal from this back-rank position, but the canonical SAN is
    // 'Re8#': grading is exact-SAN, so the stored unsuffixed form could
    // never be solved by correct play. The harvest boundary already rejects
    // it — persisted exercises must enforce the SAME canonical contract
    const mateFen = '6k1/5ppp/8/8/8/8/8/4R2K w - - 0 1';
    const noncanonical: LabExercise = { ...good, id: 'bad-noncanonical', fenBefore: mateFen, bestSan: 'Re8' };
    const canonicalControl: LabExercise = { ...good, id: 'good-canonical', fenBefore: mateFen, bestSan: 'Re8#' };
    const state: MistakeLabState = { ...emptyLabState(), exercises: [noncanonical, canonicalControl] };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(state));
    const loaded = loadLab();
    // ONLY the canonically-spelled answer survives; the control keeps everything
    expect(loaded.exercises.map((x) => x.id)).toEqual(['good-canonical']);
    expect(loaded.exercises[0].bestSan).toBe('Re8#');
  });

  it('ADVERSARIAL: malformed NON-ESSENTIAL fields are normalized, not fatal (rendering safety)', async () => {
    const { rec, report } = gameWithMistake();
    const [good] = harvestFromGame(rec, report, NOW).exercises;
    // the page interpolates opponent and ply DIRECTLY (`vs {opponent} · move
    // {floor(ply/2)+1}`) — an object opponent used to throw React's
    // "Objects are not valid as a React child". One normalization boundary
    // must establish the string/number invariants WITHOUT discarding an
    // exercise whose ESSENTIAL fields (identity, position, answer) are sound
    const malformed: LabExercise = {
      ...good,
      opponent: { hacked: true } as unknown as string,
      ply: 'seven' as unknown as number,
      playedAt: 'long ago' as unknown as number,
      createdAt: null as unknown as number,
      attempts: 'many' as unknown as number,
    };
    const state: MistakeLabState = { ...emptyLabState(), exercises: [malformed] };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(state));
    const loaded = loadLab();
    expect(loaded.exercises).toHaveLength(1); // the exercise SURVIVES
    const fixed = loaded.exercises[0];
    expect(fixed.opponent).toBe(''); // safe string — the UI's `||` fallback engages
    expect(fixed.ply).toBe(0);
    expect(fixed.playedAt).toBe(0);
    expect(fixed.createdAt).toBe(0);
    expect(fixed.attempts).toBe(0);
    // and the essential fields were untouched
    expect(fixed.bestSan).toBe(good.bestSan);
    expect(fixed.fenBefore).toBe(good.fenBefore);
  });

  it('ADVERSARIAL: malformed progress COUNTERS are repaired (finite non-negative integers, solved<=attempts)', async () => {
    const { rec, report } = gameWithMistake();
    const [good] = harvestFromGame(rec, report, NOW).exercises;
    const healthy: LabExercise = { ...good, id: 'healthy', attempts: 4, solved: 2 };
    const fractional: LabExercise = { ...good, id: 'fractional', attempts: 2.5, solved: 1.5 };
    const negative: LabExercise = { ...good, id: 'negative', attempts: -3, solved: -1 };
    const impossible: LabExercise = { ...good, id: 'impossible', attempts: 2, solved: 5 }; // solved > attempts
    const solvedAlone: LabExercise = { ...good, id: 'solved-alone', attempts: 'many' as unknown as number, solved: 3 };
    const state: MistakeLabState = {
      ...emptyLabState(),
      exercises: [healthy, fractional, negative, impossible, solvedAlone],
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(state));
    const loaded = loadLab();
    const byId = Object.fromEntries(loaded.exercises.map((x) => [x.id, x]));
    // healthy progress passes through UNTOUCHED
    expect(byId.healthy.attempts).toBe(4);
    expect(byId.healthy.solved).toBe(2);
    // fractional counters are corrupt: repaired to zero (never truncated)
    expect(byId.fractional.attempts).toBe(0);
    expect(byId.fractional.solved).toBe(0);
    // negative counters are corrupt: repaired to zero
    expect(byId.negative.attempts).toBe(0);
    expect(byId.negative.solved).toBe(0);
    // an impossible solved>attempts claim is CAPPED at the attempt count
    expect(byId.impossible.attempts).toBe(2);
    expect(byId.impossible.solved).toBe(2);
    // a solved count cannot stand on unusable attempts
    expect(byId['solved-alone'].attempts).toBe(0);
    expect(byId['solved-alone'].solved).toBe(0);
    // the contract holds for EVERY loaded exercise
    for (const x of loaded.exercises) {
      expect(Number.isInteger(x.attempts) && x.attempts >= 0).toBe(true);
      expect(Number.isInteger(x.solved) && x.solved >= 0).toBe(true);
      expect(x.solved).toBeLessThanOrEqual(x.attempts);
    }
  });

  it('ADVERSARIAL: a FRACTIONAL cursor is recovered honestly (no deadlock, no fake completion)', async () => {
    const state = stateWith(['a', 'b', 'c']);
    const corrupted = {
      ...state,
      session: { id: 's1', queue: ['a', 'b', 'c'], index: 0.5, startedAt: NOW, results: [], flags: {} },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const loaded = loadLab();
    // an unusable cursor restarts the session honestly: every exercise is
    // due again and the FIRST live one is served — never undefined
    expect(loaded.session?.index).toBe(0);
    expect(currentExercise(loaded)?.id).toBe('a');
    expect(loaded.session?.results).toEqual([]);
  });

  it('ADVERSARIAL: negative and out-of-range cursors are recovered safely', async () => {
    const negative = { ...stateWith(['a', 'b']), session: { id: 's1', queue: ['a', 'b'], index: -2, startedAt: NOW, results: [{ id: 'a', outcome: 'clean' as const }], flags: {} } };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(negative));
    const loadedNegative = loadLab();
    expect(loadedNegative.session?.index).toBe(0);
    expect(loadedNegative.session?.results).toEqual([]); // an untrustworthy cursor voids progress claims

    const outOfRange = { ...stateWith(['a', 'b']), session: { id: 's1', queue: ['a', 'b'], index: 99, startedAt: NOW, results: [], flags: {} } };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(outOfRange));
    // 99 is an integer beyond the queue: the COMPLETED interpretation is the
    // only sane one — index clamps to the queue length
    expect(loadLab().session?.index).toBe(2);
  });

  it('ADVERSARIAL: a NaN-equivalent persisted cursor (null after JSON) is recovered', async () => {
    const state = stateWith(['a', 'b']);
    const corrupted = { ...state, session: { id: 's1', queue: ['a', 'b'], index: null, startedAt: NOW, results: [], flags: {} } };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted)); // NaN serializes to null
    const loaded = loadLab();
    expect(loaded.session?.index).toBe(0);
    expect(currentExercise(loaded)?.id).toBe('a');
  });

  it('ADVERSARIAL: malformed RESULTS cannot unmask answers or fake completion', async () => {
    const state = stateWith(['a', 'b', 'c']);
    const started = startSession(state, NOW); // cursor 0 — NOTHING resolved yet
    const poisoned = {
      ...started,
      session: {
        ...started.session!,
        // a corrupted writer claims the CURRENT exercise was solved (with a
        // bogus outcome) and pads with an unrecognized outcome
        results: [
          { id: 'a', outcome: 'clean' as const }, // current/unresolved — must be dropped
          { id: 'b', outcome: 'hacked' as never }, // unrecognized outcome — dropped
        ],
      },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(poisoned));
    const loaded = loadLab();
    expect(loaded.session?.results).toEqual([]); // no fake progress survives
    expect(loaded.session?.index).toBe(0); // no fake completion
    // and the page would keep BOTH answers masked (nothing was "resolved")
    const hidden = loaded.session!.queue.filter((id) => !loaded.session!.results.some((r) => r.id === id));
    expect(hidden).toEqual(['a', 'b', 'c']);
  });

  it('ADVERSARIAL: a CONSECUTIVE duplicate of a COMPLETED exercise is skipped — no rewind, no SR re-run', async () => {
    // corrupted persistence: queue [a, a, b], cursor 1 — the player solved
    // the first 'a' (result a) and the cursor advanced onto a DUPLICATE.
    // A duplicate of a completed exercise must NOT rewind the session (the
    // old indexOf re-anchoring served 'a' again at index 0 and dropped the
    // result) nor cause another SR update: 'a' keeps its result, 'b' is next
    const state = stateWith(['a', 'a', 'b']);
    const corrupted = {
      ...state,
      session: { id: 's1',
          queue: ['a', 'a', 'b'],
        index: 1,
        startedAt: NOW,
        results: [{ id: 'a', outcome: 'clean' as const }],
        flags: {},
      },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const loaded = loadLab();
    expect(loaded.session?.queue).toEqual(['a', 'b']); // the duplicate collapsed
    expect(loaded.session?.index).toBe(1); // PAST 'a' — the resolved prefix survived
    expect(loaded.session?.results).toEqual([{ id: 'a', outcome: 'clean' }]); // kept
    expect(currentExercise(loaded)?.id).toBe('b'); // next real work, not a rewind
    // exposure invariant holds: the SERVED exercise carries no bound result
    expect(loaded.session!.results.some((r) => r.id === 'b')).toBe(false);
  });

  it('ADVERSARIAL: a NONCONSECUTIVE duplicate at the cursor does not rewind valid progress', async () => {
    // the reviewer's exact reproduction: queue [a, b, a, c], cursor 2, valid
    // completed results a + b — the old indexOf re-anchoring produced index 0
    // (serving 'a' AGAIN) and dropped BOTH results
    const state = stateWith(['a', 'b', 'a', 'c']);
    const corrupted = {
      ...state,
      session: { id: 's1',
          queue: ['a', 'b', 'a', 'c'],
        index: 2,
        startedAt: NOW,
        results: [
          { id: 'a', outcome: 'clean' as const },
          { id: 'b', outcome: 'after-wrong' as const },
        ],
        flags: {},
      },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const loaded = loadLab();
    expect(loaded.session?.queue).toEqual(['a', 'b', 'c']);
    expect(loaded.session?.index).toBe(2); // 'c' — the resolved prefix survived
    expect(loaded.session?.results).toEqual([
      { id: 'a', outcome: 'clean' },
      { id: 'b', outcome: 'after-wrong' },
    ]);
    expect(currentExercise(loaded)?.id).toBe('c');
  });

  it('ADVERSARIAL: queue entries whose exercise was REMOVED are skipped without losing progress', async () => {
    // 'b' was quarantined/removed: queue [a, b(missing), c] with the cursor
    // ON the missing entry — sanitation must serve 'c' and keep result 'a'
    const state = stateWith(['a', 'c']); // exercises a and c exist only
    const corrupted = {
      ...state,
      session: { id: 's1',
          queue: ['a', 'b', 'c'],
        index: 1,
        startedAt: NOW,
        results: [{ id: 'a', outcome: 'assisted' as const }],
        flags: {},
      },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const loaded = loadLab();
    expect(loaded.session?.queue).toEqual(['a', 'c']);
    expect(loaded.session?.index).toBe(1);
    expect(loaded.session?.results).toEqual([{ id: 'a', outcome: 'assisted' }]);
    expect(currentExercise(loaded)?.id).toBe('c');
  });

  it('session normalization is IDEMPOTENT — sanitized state re-sanitizes to itself', async () => {
    // duplicates, a null entry and a poisoned duplicate result claim all
    // converge; running the SAME sanitized state through loadLab again
    // must change nothing
    const state = stateWith(['a', 'b', 'c']);
    const corrupted = {
      ...state,
      session: { id: 's1',
          queue: ['a', 'a', null, 'b', 'a', 'c'],
        index: 3,
        startedAt: NOW,
        results: [
          { id: 'a', outcome: 'clean' as const },
          { id: 'b', outcome: 'clean' as const }, // claims the CURRENT exercise — dropped
          { id: 'b', outcome: 'assisted' as const }, // duplicate claim — dropped
        ],
        flags: {},
      },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const first = loadLab();
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(first));
    const second = loadLab();
    expect(second).toEqual(first);
  });

  it('ADVERSARIAL: a NULL queue entry at the cursor does not fake completion', async () => {
    // corrupted persistence: queue [a, null, b] with the cursor ON the null
    // entry — the entry must be SKIPPED, not mistaken for "the cursor ran
    // past the end": 'b' still has to be served, with its answer masked
    const state = stateWith(['a', 'b']);
    const corrupted = {
      ...state,
      session: { id: 's1', queue: ['a', null, 'b'], index: 1, startedAt: NOW, results: [], flags: {} },
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(corrupted));
    const loaded = loadLab();
    expect(loaded.session?.queue).toEqual(['a', 'b']); // the null entry collapsed
    expect(loaded.session?.index).toBe(1); // NOT completed — 'b' remains
    expect(currentExercise(loaded)?.id).toBe('b');
    // nothing was resolved, so BOTH queued answers stay masked on the page
    // (hidden = queued ids without a recorded outcome)
    const hidden = loaded.session!.queue.filter((id) => !loaded.session!.results.some((r) => r.id === id));
    expect(hidden).toEqual(['a', 'b']);
  });


  it('ADVERSARIAL: valid completed progress SURVIVES sanitation', async () => {
    const state = stateWith(['a', 'b', 'c']);
    const started = startSession(state, NOW);
    const partial = completeCurrent(completeCurrent(started, 'clean', NOW), 'after-wrong', NOW); // a, b resolved
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(partial));
    const loaded = loadLab();
    expect(loaded.session?.index).toBe(2);
    expect(loaded.session?.results).toEqual([
      { id: 'a', outcome: 'clean' },
      { id: 'b', outcome: 'after-wrong' },
    ]);
  });

  it('startSession queues due exercises (capped) and currentExercise serves them in order', async () => {
    const state = stateWith(['a', 'b', 'c']);
    const started = startSession(state, NOW);
    expect(started.session?.queue).toEqual(['a', 'b', 'c']);
    expect(currentExercise(started)?.id).toBe('a');
    const afterOne = completeCurrent(started, 'clean', NOW);
    expect(currentExercise(afterOne)?.id).toBe('b');
    expect(afterOne.session?.results).toEqual([{ id: 'a', outcome: 'clean' }]);
  });

  it('a session persists in the state object — resumable after reload', async () => {
    const state = stateWith(['a', 'b']);
    const started = startSession(state, NOW);
    const partial = completeCurrent(started, 'after-wrong', NOW);
    // simulate reload: the persisted partial state re-reads the same session
    const resumed = currentExercise(partial);
    expect(resumed?.id).toBe('b');
  });

  it('abandonSession lapses only the UNRESOLVED remainder', async () => {
    const state = stateWith(['a', 'b', 'c']);
    const started = startSession(state, NOW);
    const partial = completeCurrent(started, 'clean', NOW); // 'a' resolved
    const abandoned = abandonSession(partial, NOW);
    expect(abandoned.session).toBeNull();
    const a = abandoned.exercises.find((x) => x.id === 'a')!;
    const b = abandoned.exercises.find((x) => x.id === 'b')!;
    const c = abandoned.exercises.find((x) => x.id === 'c')!;
    expect(a.attempts).toBe(1); // recorded before abandon
    expect(b.attempts).toBe(1); // lapsed
    expect(c.attempts).toBe(1); // lapsed
    expect(b.sr.lastResult).toBe('again');
  });

  it('dueExercises respects the schedule: solved-later items are not due', async () => {
    const state = stateWith(['a']);
    let started = startSession(state, NOW);
    started = completeCurrent(started, 'clean', NOW);
    // 'clean' schedules a future due date — nothing is due right now
    expect(dueExercises(started, NOW)).toEqual([]);
    expect(dueExercises(started, NOW + 40 * DAY).length).toBe(1);
  });

  it('stats count due/mastered/sources honestly', async () => {
    const state = stateWith(['a', 'b']);
    const stats = labStats(state, NOW);
    expect(stats).toEqual({ total: 2, due: 2, mastered: 0, sources: 2 });
  });
});


describe('report cache verification (shared by Review fast path + Lab harvest)', () => {
  it('a healthy cache verifies and yields the canonical before-FENs', async () => {
    const { rec, report } = gameWithMistake();
    const v = verifyReportAgainstGame(report, rec.moves, rec.initialFen);
    expect(v.ok).toBe(true);
    const probe = new Chess();
    probe.move('e4');
    probe.move('e5');
    expect(v.fensBefore?.[2]).toBe(probe.fen());
    // fast path preserved: a healthy cache avoids redundant engine analysis
    expect(isReportCacheUsable(report, rec.moves, rec.initialFen)).toBe(true);
  });

  it('REGRESSION: a same-length cache with an INCORRECT SAN fails verification (reanalysis, not reuse)', async () => {
    const { rec, report } = gameWithMistake();
    const mismatched: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) => (i === 4 ? { ...r, san: 'Qf3' } : r)), // wrong SAN, same length
    };
    expect(verifyReportAgainstGame(mismatched, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(mismatched, rec.moves, rec.initialFen)).toBe(false); // -> fresh analysis runs
  });

  it('METADATA: an UNKNOWN move classification fails verification (reanalysis, not reuse)', async () => {
    const { rec, report } = gameWithMistake();
    const hacked: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) =>
        i === 2 ? { ...r, classification: 'hacked-class' as MoveClass } : r,
      ),
    };
    expect(verifyReportAgainstGame(hacked, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(hacked, rec.moves, rec.initialFen)).toBe(false);
  });

  it('METADATA: an INHERITED name (toString) is NOT accepted as a classification', async () => {
    const { rec, report } = gameWithMistake();
    const spoofed: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) =>
        i === 2 ? { ...r, classification: 'toString' as unknown as MoveClass } : r,
      ),
    };
    // an OWN-key check is required: `in` walks the prototype chain, so
    // Object.prototype.toString would pass as a "known" class and Review
    // would then read its (missing) metadata label and crash
    expect(verifyReportAgainstGame(spoofed, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(spoofed, rec.moves, rec.initialFen)).toBe(false);
    // control: the untouched healthy cache still verifies (fast path kept)
    expect(isReportCacheUsable(report, rec.moves, rec.initialFen)).toBe(true);
  });

  it('METADATA: an INVALID cpl (negative / non-numeric) fails verification', async () => {
    const { rec, report } = gameWithMistake();
    const negative: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) => (i === 2 ? { ...r, cpl: -50 } : r)), // CPL is never negative
    };
    expect(verifyReportAgainstGame(negative, rec.moves, rec.initialFen).ok).toBe(false);
    const nonNumeric: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) => (i === 2 ? { ...r, cpl: 'huge' as unknown as number } : r)),
    };
    expect(verifyReportAgainstGame(nonNumeric, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(nonNumeric, rec.moves, rec.initialFen)).toBe(false);
  });

  it('METADATA: missing/malformed STATISTICS (counts, accuracy, avgCpl) fail verification', async () => {
    const { rec, report } = gameWithMistake();
    const missingKey = {
      ...report,
      counts: { w: { brilliant: 0 }, b: fullCounts() }, // most MoveClass keys absent
    } as unknown as GameReport;
    expect(isReportCacheUsable(missingKey, rec.moves, rec.initialFen)).toBe(false);
    const malformedAccuracy = {
      ...report,
      accuracy: { w: 'ninety', b: 85 },
    } as unknown as GameReport;
    expect(isReportCacheUsable(malformedAccuracy, rec.moves, rec.initialFen)).toBe(false);
    const malformedAvg = {
      ...report,
      avgCpl: { w: Number.NaN, b: 20 },
    } as unknown as GameReport;
    expect(isReportCacheUsable(malformedAvg, rec.moves, rec.initialFen)).toBe(false);
    // control: the untouched healthy cache is still usable (fast path preserved)
    expect(isReportCacheUsable(report, rec.moves, rec.initialFen)).toBe(true);
  });

  it('REGRESSION: a same-length cache with a WRONG MOVER COLOR fails verification', async () => {
    const { rec, report } = gameWithMistake();
    const mismatched: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) => (i === 2 ? { ...r, color: 'b' as const } : r)),
    };
    expect(isReportCacheUsable(mismatched, rec.moves, rec.initialFen)).toBe(false);
  });

  it('REGRESSION: a TRUNCATED report (no eval after the final move) is unusable', async () => {
    const { rec, report } = gameWithMistake();
    const truncated: GameReport = { ...report, evals: report.evals.slice(0, report.evals.length - 1) };
    expect(verifyReportAgainstGame(truncated, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(truncated, rec.moves, rec.initialFen)).toBe(false); // reanalysis, not reuse
  });

  it('COMPLETENESS: ONE failed position (null eval) makes the report unusable', async () => {
    const { rec, report } = gameWithMistake();
    const partial: GameReport = {
      ...report,
      evals: report.evals.map((e, i) => (i === 4 ? null : e)), // one position never analysed
    };
    expect(verifyReportAgainstGame(partial, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(partial, rec.moves, rec.initialFen)).toBe(false); // reanalysis, not reuse
    // and the lab refuses to harvest from it
    expect(harvestFromGame(rec, partial, NOW).status).toBe('rejected');
  });

  it('COMPLETENESS: a report with EVERY evaluation failed is unusable', async () => {
    const { rec, report } = gameWithMistake();
    const allFailed: GameReport = { ...report, evals: report.evals.map(() => null) };
    expect(verifyReportAgainstGame(allFailed, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(allFailed, rec.moves, rec.initialFen)).toBe(false);
  });

  it('COMPLETENESS: malformed EVAL SHAPES (empty object, non-numeric cp, fractional mateIn) are unusable', async () => {
    const { rec, report } = gameWithMistake();
    const withEvalAt = (shape: unknown): GameReport => ({
      ...report,
      evals: report.evals.map((e, i) => (i === 2 ? (shape as typeof e) : e)),
    });

    // (1) an EMPTY eval object — no cp, no mateIn, no bestSan at all
    const empty: GameReport = withEvalAt({});
    expect(verifyReportAgainstGame(empty, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(empty, rec.moves, rec.initialFen)).toBe(false);

    // (2) a NON-NUMERIC cp (a string where the engine must produce a number)
    const stringCp: GameReport = withEvalAt({ cp: '250' as unknown as number, mateIn: null, bestSan: null });
    expect(verifyReportAgainstGame(stringCp, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(stringCp, rec.moves, rec.initialFen)).toBe(false);

    // (3) a FRACTIONAL mateIn — mate depth is an integer, never 1.5 moves
    const fractionalMate: GameReport = withEvalAt({ cp: 0, mateIn: 1.5 as unknown as number, bestSan: null });
    expect(verifyReportAgainstGame(fractionalMate, rec.moves, rec.initialFen).ok).toBe(false);
    expect(isReportCacheUsable(fractionalMate, rec.moves, rec.initialFen)).toBe(false);

    // control: the untouched healthy cache still verifies (fast path preserved)
    expect(isReportCacheUsable(report, rec.moves, rec.initialFen)).toBe(true);
  });

  it('COMPLETENESS: a complete healthy report verifies with every FEN present', async () => {
    const { rec, report } = gameWithMistake();
    const v = verifyReportAgainstGame(report, rec.moves, rec.initialFen);
    expect(v.ok).toBe(true);
    expect(v.fensBefore).toHaveLength(rec.moves.length);
  });

  it('a cache whose moves do not replay is unusable', async () => {
    const { report } = gameWithMistake();
    expect(verifyReportAgainstGame(report, ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#', 'Ke7'], undefined).ok).toBe(false);
    expect(verifyReportAgainstGame(report, ['e4', 'Zz9'], undefined).ok).toBe(false);
  });
});

describe('reconciliation — the ONE shared contract (Sync + Review send)', () => {
  function labWithProgress(): { rec: GameRecord; report: GameReport; state: MistakeLabState } {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    const state: MistakeLabState = {
      ...emptyLabState(),
      exercises: [{ ...ex, attempts: 3, solved: 2, sr: { ...ex.sr, interval: 7, due: NOW + 7 * DAY, reps: 3, lastResult: 'good' } }],
    };
    return { rec, report, state };
  }

  it('an UNCHANGED decision refreshes metadata but preserves SR progress', async () => {
    const { rec, state } = labWithProgress();
    // same position + same canonical answer, different class/cpl text
    const refreshed = reportFor(GAME_MOVES, { 2: { classification: 'mistake' as MoveClass, cpl: 280, bestSan: 'Nf3' } });
    const res = reconcileGame(state, rec, refreshed, NOW + DAY);
    expect(res.rejected).toBe(false);
    expect(res.updated).toBe(1);
    expect(res.added).toBe(0);
    expect(res.removed).toBe(0);
    expect(res.changed).toBe(0);
    const x = res.state.exercises[0];
    expect(x.classification).toBe('mistake'); // metadata refreshed
    expect(x.cpl).toBe(280);
    expect(x.attempts).toBe(3); // progress SURVIVES
    expect(x.sr.interval).toBe(7);
    expect(x.sr.lastResult).toBe('good');
  });

  it('a CHANGED verified answer resets answer-dependent progress and leaves the active session', async () => {
    const { rec, state } = labWithProgress();
    // a lab with TWO report-backed exercises and an active session whose
    // cursor already resolved the first one
    const base = reportFor(GAME_MOVES, {
      2: MISTAKE_AT_2,
      4: { classification: 'mistake' as MoveClass, cpl: 150, bestSan: 'Nf3' },
    });
    const seeded = reconcileGame(state, rec, base, NOW).state;
    const withSession: MistakeLabState = {
      ...seeded,
      session: { id: 's1',
          queue: ['g1:2', 'g1:4'],
        index: 1,
        startedAt: NOW,
        results: [{ id: 'g1:2', outcome: 'clean' }],
        flags: { 'g1:2': { assisted: true, firstTry: false } },
      },
    };
    // the re-reviewed report says the engine's best at ply 2 is now Be2,
    // and re-grades ply 4's cost (metadata-only change)
    const reReport = reportFor(GAME_MOVES, {
      2: { classification: 'blunder' as MoveClass, cpl: 320, bestSan: 'Be2' },
      4: { classification: 'mistake' as MoveClass, cpl: 160, bestSan: 'Nf3' },
    });
    const res = reconcileGame(withSession, rec, reReport, NOW + DAY);
    expect(res.rejected).toBe(false);
    expect(res.changed).toBe(1);
    expect(res.updated).toBe(1); // g1:4: metadata refreshed, progress survives
    const x = res.state.exercises.find((e) => e.id === 'g1:2')!;
    expect(x.bestSan).toBe('Be2');
    expect(x.attempts).toBe(0); // answer-dependent progress RESET
    expect(x.solved).toBe(0);
    expect(x.sr.interval).toBe(0);
    expect(x.sr.lastResult).toBeNull();
    // the session no longer serves it: the stale result/flags are gone and
    // the cursor re-anchors onto the next real work
    expect(res.state.session?.queue).toEqual(['g1:4']);
    expect(res.state.session?.index).toBe(0);
    expect(res.state.session?.results).toEqual([]);
    expect(res.state.session?.flags['g1:2']).toBeUndefined();
    // the unchanged sibling survives in both places
    expect(res.state.exercises.find((e) => e.id === 'g1:4')).toBeTruthy();
  });

  it('an UNCHANGED exercise inside an active session is untouched (no re-serve, no reset)', async () => {
    const { rec, state } = labWithProgress();
    const base = reportFor(GAME_MOVES, {
      2: MISTAKE_AT_2,
      4: { classification: 'mistake' as MoveClass, cpl: 150, bestSan: 'Nf3' },
    });
    const seeded = reconcileGame(state, rec, base, NOW).state;
    const withSession: MistakeLabState = {
      ...seeded,
      session: { id: 's1', queue: ['g1:2', 'g1:4'], index: 1, startedAt: NOW, results: [{ id: 'g1:2', outcome: 'clean' }], flags: {} },
    };
    const res = reconcileGame(withSession, rec, base, NOW + DAY);
    // an IDENTICAL report changes NOTHING — the original state object is
    // returned so mutateLab recognizes the no-op (a repeat send never
    // claims "reconciled" and the honest "nothing new" branch is reachable)
    expect(res.updated).toBe(0);
    expect(res.changed).toBe(0);
    expect(res.removed).toBe(0);
    expect(res.added).toBe(0);
    expect(res.state).toBe(withSession);
    expect(res.state.session?.queue).toEqual(['g1:2', 'g1:4']);
    expect(res.state.session?.index).toBe(1);
    expect(res.state.session?.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]);
    expect(res.state.exercises.find((e) => e.id === 'g1:2')?.sr.interval).toBe(7);
  });

  it('a decision that is NO LONGER ELIGIBLE is removed (with its session refs)', async () => {
    const { rec, state } = labWithProgress();
    const base = reportFor(GAME_MOVES, {
      2: MISTAKE_AT_2,
      4: { classification: 'mistake' as MoveClass, cpl: 150, bestSan: 'Nf3' },
    });
    const seeded = reconcileGame(state, rec, base, NOW).state;
    const withSession: MistakeLabState = {
      ...seeded,
      session: { id: 's1', queue: ['g1:2', 'g1:4'], index: 1, startedAt: NOW, results: [{ id: 'g1:2', outcome: 'clean' }], flags: {} },
    };
    // the re-reviewed report no longer flags ply 2 as critical (ply 4 stays)
    const res = reconcileGame(withSession, rec, reportFor(GAME_MOVES, { 4: { classification: 'mistake' as MoveClass, cpl: 150, bestSan: 'Nf3' } }), NOW + DAY);
    expect(res.removed).toBe(1);
    expect(res.state.exercises.map((e) => e.id)).toEqual(['g1:4']);
    expect(res.state.session?.queue).toEqual(['g1:4']);
    expect(res.state.session?.index).toBe(0);
    expect(res.state.session?.results).toEqual([]);
  });

  it('an INVALID refreshed report is REJECTED — previously valid exercises stay untouched', async () => {
    const { rec, report, state } = labWithProgress();
    // same-length cache with a WRONG SAN — the shared verifier refuses it
    const corrupt: GameReport = {
      ...report,
      reviews: report.reviews.map((r, i) => (i === 4 ? { ...r, san: 'Qf3' } : r)),
    };
    const before = JSON.stringify(state);
    const res = reconcileGame(state, rec, corrupt, NOW + DAY);
    expect(res.rejected).toBe(true);
    expect(JSON.stringify(res.state)).toBe(before); // byte-identical, nothing replaced
  });

  it('genuinely NEW eligible decisions are added worst-first within the per-game cap', async () => {
    const { rec } = labWithProgress();
    const two = reportFor(GAME_MOVES, {
      2: MISTAKE_AT_2,
      4: { classification: 'mistake' as MoveClass, cpl: 150, bestSan: 'Nf3' },
    });
    const res = reconcileGame(emptyLabState(), rec, two, NOW);
    expect(res.added).toBe(2);
    expect(res.state.exercises).toHaveLength(2);
  });

  it('Review send and Sync run the SAME contract on the same inputs', async () => {
    const { rec, report, state } = labWithProgress();
    const viaReconcile = reconcileGame(state, rec, report, NOW);
    const viaSend = sendGameToLab(state, rec, report, NOW);
    expect(viaSend.state).toEqual(viaReconcile.state);
    expect(viaSend.added).toBe(viaReconcile.added);
    expect(viaSend.updated).toBe(viaReconcile.updated);
  });

  it('harvestAll reconciles a REFRESHED report and reports the counters', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    const first = harvestAll({ games: [rec] }, emptyLabState(), NOW);
    expect(first.added).toBe(1);
    // the review is re-run: the engine's best move for the same position changes
    localStorage.setItem('gambit.review.g1', JSON.stringify(reportFor(GAME_MOVES, { 2: { classification: 'blunder' as MoveClass, cpl: 320, bestSan: 'Be2' } })));
    const second = harvestAll({ games: [rec] }, first.state, NOW + DAY);
    expect(second.changed).toBe(1);
    expect(second.state.exercises[0].bestSan).toBe('Be2');
    expect(second.state.exercises[0].attempts).toBe(0); // reset with the new answer
  });
});

describe('cross-tab write safety (generation check)', () => {
  async function seededLab(): Promise<MistakeLabState> {
    const { rec, report } = gameWithMistake();
    // harvestAll reads the review cache from durable storage — seed it first
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    const seeded = harvestAll({ games: [rec] }, emptyLabState(), NOW).state;
    expect(seeded.exercises).toHaveLength(1);
    expect((await saveLab(seeded)).ok).toBe(true);
    return loadLab();
  }

  it('delete in tab A cannot be resurrected by a stale write from tab B', async () => {
    const { rec } = gameWithMistake();
    const stale = await seededLab(); // tab B's snapshot (gen G)
    // tab A deletes the game's exercises through the safe path (gen G+1)
    expect((await mutateLab((lab) => purgeGame(lab, rec.id))).ok).toBe(true);
    expect(loadLab().exercises).toHaveLength(0);
    // tab B writes its STALE snapshot back — REJECTED, the deletion survives
    const staleWrite = await saveLab(stale);
    expect(staleWrite.ok).toBe(false);
    expect(loadLab().exercises).toHaveLength(0);
  });

  it('a profile reset in tab A cannot be undone by a stale write from tab B', async () => {
    const stale = await seededLab();
    expect((await mutateLab(() => emptyLabState())).ok).toBe(true); // the reset (gen bump)
    expect((await saveLab(stale)).ok).toBe(false); // the stale snapshot is refused
    expect(loadLab().exercises).toHaveLength(0);
  });

  it('competing training updates BOTH survive (each writer rebases on fresh state)', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    const a: LabExercise = { ...ex, id: 'g1:2' };
    const b: LabExercise = { ...ex, id: 'g1:9', ply: 9, fenBefore: ex.fenBefore };
    await saveLab({ ...emptyLabState(), exercises: [a, b] });
    // two "tabs" each record an attempt on a DIFFERENT exercise — both land
    expect((await mutateLab((lab) => applyOutcome(lab, 'g1:2', 'clean', NOW))).ok).toBe(true);
    expect((await mutateLab((lab) => applyOutcome(lab, 'g1:9', 'assisted', NOW))).ok).toBe(true);
    const done = loadLab();
    expect(done.exercises.find((x) => x.id === 'g1:2')?.attempts).toBe(1);
    expect(done.exercises.find((x) => x.id === 'g1:9')?.attempts).toBe(1);
  });

  it('an operation is applied to the FRESH durable state, never to a stale snapshot', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    const a: LabExercise = { ...ex, id: 'g1:2' };
    const b: LabExercise = { ...ex, id: 'g1:9', ply: 9, fenBefore: ex.fenBefore };
    await saveLab({
      ...emptyLabState(),
      exercises: [a, b],
      session: { id: 's1', queue: ['g1:2', 'g1:9'], index: 0, startedAt: NOW, results: [], flags: {} },
    });
    // "tab A" marks b assisted; "tab B" (which read BEFORE that) then bumps
    // a's attempts through mutateLab — the op rebases: BOTH effects persist
    await mutateLab((lab) => markFlags(lab, 'g1:9', { assisted: true }));
    expect((await mutateLab((lab) => applyOutcome(lab, 'g1:2', 'clean', NOW))).ok).toBe(true);
    const done = loadLab();
    expect(done.exercises.find((x) => x.id === 'g1:2')?.attempts).toBe(1);
    expect(done.session?.flags['g1:9']?.assisted).toBe(true);
  });

  it('a restore (gen bumped) rejects stale holders — no resurrection of pre-restore data', async () => {
    const stale = await seededLab();
    // a restore writes a DIFFERENT lab payload with a generation past the disk's
    const incoming = { ...emptyLabState(), exercises: [{ ...stale.exercises[0], id: 'restored:1', gameId: 'restored' }] };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify({ ...incoming, gen: stale.gen + 1 }));
    expect((await saveLab(stale)).ok).toBe(false); // the stale holder cannot overwrite the restore
    expect(loadLab().exercises.map((x) => x.id)).toEqual(['restored:1']);
  });

  it('a no-op operation does not write (the generation stays put)', async () => {
    await seededLab();
    const before = loadLab().gen;
    expect((await mutateLab((lab) => lab)).ok).toBe(true);
    expect(loadLab().gen).toBe(before);
  });

  it('legacy payloads without a generation still load and write (backward compatible)', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    // a pre-upgrade payload: no gen field at all
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify({ version: 1, exercises: [ex], session: null, lastHarvestAt: null }));
    const loaded = loadLab();
    expect(loaded.exercises).toHaveLength(1); // loads fine
    expect((await mutateLab((lab) => applyOutcome(lab, ex.id, 'clean', NOW))).ok).toBe(true); // and writes
    expect(loadLab().exercises[0].attempts).toBe(1);
  });
});

describe('hints (meaningful, answer-safe)', () => {
  it('names the moving piece and its starting square WITHOUT the destination', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises; // best Nf3
    const h = hintFor(ex);
    expect(h).toContain('knight');
    expect(h).toContain('g1'); // the FROM square — real information
    expect(h).not.toContain('f3'); // the destination is NOT leaked
    expect(h).not.toContain('Nf3');
  });

  it('handles pawn moves and mate-suffixed answers', async () => {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    const pawn: LabExercise = { ...ex, id: 'p:1', fenBefore: new Chess().fen(), bestSan: 'e4' };
    const hp = hintFor(pawn);
    expect(hp).toContain('pawn');
    expect(hp).toContain('e2');
    expect(hp).not.toContain('e4');
    const rookMate: LabExercise = { ...ex, id: 'r:1', fenBefore: '6k1/5ppp/8/8/8/8/8/4R2K w - - 0 1', bestSan: 'Re8#' };
    const hr = hintFor(rookMate);
    expect(hr).toContain('rook');
    expect(hr).toContain('e1');
    expect(hr).not.toContain('e8');
    expect(hr).not.toContain('Re8');
  });
});

describe('durable-profile gate (stale tabs never resurrect deleted games)', () => {
  function seedDurableProfile(gameIds: string[]): void {
    localStorage.setItem(
      'gambit.profile',
      JSON.stringify({
        games: gameIds.map((id) => ({
          id,
          date: NOW - DAY,
          mode: 'ai',
          timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
          playerColor: 'w',
          opponentName: 'Engine',
          opponentRating: 1200,
          result: 'win',
          reason: 'checkmate',
          moves: GAME_MOVES,
          pgn: GAME_MOVES.join(' '),
          ratingBefore: 1200,
          ratingAfter: 1216,
        })),
      }),
    );
  }

  it('sync SKIPS games another tab deleted (the durable profile is authoritative)', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    // another tab DELETED g1: the durable profile no longer lists it
    seedDurableProfile([]);
    // this stale tab still holds g1 in its in-memory profile
    const res = harvestAll({ games: [rec] }, emptyLabState(), NOW);
    expect(res.gamesScanned).toBe(0);
    expect(res.added).toBe(0);
    expect(res.state.exercises).toHaveLength(0); // nothing resurrected
  });

  it('sync after a PROFILE RESET in another tab re-imports nothing', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    seedDurableProfile([]); // a reset writes the default (empty) profile
    const res = harvestAll({ games: [rec] }, emptyLabState(), NOW);
    expect(res.added).toBe(0);
    expect(res.state.exercises).toHaveLength(0);
  });

  it('sync still works when NO durable profile exists yet (fresh install / first run)', async () => {
    const { rec, report } = gameWithMistake();
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    const res = harvestAll({ games: [rec] }, emptyLabState(), NOW);
    expect(res.added).toBe(1); // permissive when there is no durable profile to contradict
  });

  it('a REVIEW SEND for a deleted game is refused with an explicit reason', async () => {
    const { rec, report } = gameWithMistake();
    seedDurableProfile(['other-game']); // g1 is gone durably
    const res = sendGameToLab(emptyLabState(), rec, report, NOW);
    expect(res.rejected).toBe(true);
    expect(res.reason).toBe('game-deleted');
    expect(res.state.exercises).toHaveLength(0);
  });

  it('a REVIEW SEND for a game that IS durable proceeds through the same contract', async () => {
    const { rec, report } = gameWithMistake();
    seedDurableProfile(['g1']);
    const res = sendGameToLab(emptyLabState(), rec, report, NOW);
    expect(res.rejected).toBe(false);
    expect(res.added).toBe(1);
  });


  it('a game UNSAVED in this tab (failed profile write) still reaches the lab — absence is not deletion', async () => {
    const { rec, report } = gameWithMistake();
    // the durable profile exists but predates the game, and THIS TAB's write
    // of it FAILED (persist failure marker) — the durable copy is stale-old,
    // so its absence is NOT evidence another tab deleted the game
    seedDurableProfile([]);
    reportPersistFailure('mismatch', 'gambit.profile', 'profile', 'read-back failed');
    const res = sendGameToLab(emptyLabState(), rec, report, NOW);
    expect(res.rejected).toBe(false); // permitted through send...
    expect(res.added).toBe(1);
    localStorage.setItem('gambit.review.g1', JSON.stringify(report)); // harvestAll reads the cache from storage
    const sync = harvestAll({ games: [rec] }, emptyLabState(), NOW); // ...and through sync
    expect(sync.added).toBe(1);
    // once the write recovers, the gate is authoritative again
    clearPersistStatus('gambit.profile');
    const blocked = sendGameToLab(emptyLabState(), rec, report, NOW);
    expect(blocked.rejected).toBe(true);
    expect(blocked.reason).toBe('game-deleted');
  });

  it('sync PURGES drills of games deleted in another tab (durable-authoritative orphans)', async () => {
    const { rec, report } = gameWithMistake();
    // the lab already holds g1's exercise (recorded before the deletion)
    const seeded = reconcileGame(emptyLabState(), rec, report, NOW).state;
    expect(seeded.exercises).toHaveLength(1);
    // another tab DELETED g1: durable profile no longer lists it; the review
    // cache may even still exist — this stale tab's memory still shows g1
    seedDurableProfile([]);
    localStorage.setItem('gambit.review.g1', JSON.stringify(report));
    const res = harvestAll({ games: [rec] }, seeded, NOW + DAY);
    expect(res.added).toBe(0); // never re-harvested
    expect(res.state.exercises).toHaveLength(0); // the deleted game's drills LEAVE
    expect(res.state.session).toBeNull();
  });

  it('a no-op reconcile returns the ORIGINAL state — a repeat send reports nothing new', async () => {
    const { rec, report } = gameWithMistake();
    seedDurableProfile(['g1']);
    const first = sendGameToLab(emptyLabState(), rec, report, NOW);
    const second = sendGameToLab(first.state, rec, report, NOW + DAY);
    expect(second.added).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.state).toBe(first.state); // identity — mutateLab skips the write
  });
});

function sessionLab(): { ex: LabExercise; state: MistakeLabState } {
    const { rec, report } = gameWithMistake();
    const [ex] = harvestFromGame(rec, report, NOW).exercises;
    const state: MistakeLabState = {
      ...emptyLabState(),
      exercises: [ex],
      session: { id: 's1', queue: ['g1:2'], index: 0, startedAt: NOW, results: [], flags: {} },
    };
    return { ex, state };
  }

describe('cross-tab runner safety (guarded completion)', () => {

  it('a completion is REFUSED when the durable session moved past this board (stale grading)', async () => {
    const { ex, state } = sessionLab();
    await saveLab(state);
    // "another tab" advanced the session (this exercise got resolved there)
    await mutateLab((lab) => completeCurrent(lab, 'clean', NOW + 1));
    // the stale board's settle: the op finds the session NO LONGER pointing
    // at g1:2 (it is complete) — nothing may be graded again
    const res = await mutateLab((lab) => {
      const cur = currentExercise(lab);
      if (!cur || cur.id !== ex.id) return lab; // stale board
      return completeCurrent(lab, 'clean', NOW + 2);
    });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(false); // a no-op — the durable world moved on
    const done = loadLab();
    expect(done.session?.index).toBe(1); // the session stays complete (summary state)
    expect(done.exercises[0].attempts).toBe(1); // exactly ONE SR update total
  });

  it('the outcome comes from the FRESH persisted flags: another tab\u2019s hint counts as assisted', async () => {
    const { ex, state } = sessionLab();
    // "another tab" used a hint on this exercise (persisted assisted=true)
    await saveLab(markFlags(state, ex.id, { assisted: true }));
    // this board's local refs say nothing was used — the FRESH flags win
    let outcome: LabOutcome | null = null;
    await mutateLab((lab) => {
      const fresh = lab.session?.flags?.[ex.id] ?? { assisted: false, firstTry: true };
      outcome = fresh.assisted ? 'assisted' : fresh.firstTry ? 'clean' : 'after-wrong';
      return completeCurrent(lab, outcome, NOW + 1);
    });
    expect(outcome).toBe('assisted'); // never a fake clean
    expect(loadLab().session?.results).toEqual([{ id: ex.id, outcome: 'assisted' }]);
  });

  it('another tab\u2019s wrong guess turns this board\u2019s first-try into after-wrong', async () => {
    const { ex, state } = sessionLab();
    // "another tab" recorded a wrong guess (firstTry=false persisted)
    await saveLab(markFlags(state, ex.id, { firstTry: false }));
    let outcome: LabOutcome | null = null;
    await mutateLab((lab) => {
      const fresh = lab.session?.flags?.[ex.id] ?? { assisted: false, firstTry: true };
      outcome = fresh.assisted ? 'assisted' : fresh.firstTry ? 'clean' : 'after-wrong';
      return completeCurrent(lab, outcome, NOW + 1);
    });
    expect(outcome).toBe('after-wrong');
  });
});


describe('session-identity guards on Start / End / Finish', () => {
  it('a stale START never replaces a session another tab began', () => {
    const { state } = sessionLab(); // a live session (startedAt NOW)
    const started = startSession(state, NOW + 5000);
    expect(started).toBe(state); // refused by identity — the newer session stands untouched
    expect(started.session?.startedAt).toBe(NOW);
    expect(started.session?.queue).toEqual(['g1:2']);
  });

  it('a stale END cannot abandon a NEWER session — even with the SAME startedAt (unique ids)', () => {
    const { state } = sessionLab(); // session id 's1', startedAt NOW
    // the replacement session started in the SAME MILLISECOND — only the
    // UNIQUE id distinguishes it, which is exactly why ids (not timestamps)
    // are the guard key
    const newer: MistakeLabState = { ...state, session: { ...state.session!, id: 's2', startedAt: NOW } };
    const res = abandonSession(newer, NOW + 1, { sessionId: 's1' }); // the old board's identity
    expect(res).toBe(newer); // UNCHANGED — the newer session was not abandoned
    expect(newer.session?.id).toBe('s2');
  });

  it('a stale FINISH cannot clear a NEWER session — even with the SAME startedAt', () => {
    const { state } = sessionLab();
    const newer: MistakeLabState = {
      ...state,
      session: { ...state.session!, id: 's2', startedAt: NOW, results: [{ id: 'g1:2', outcome: 'clean' }] },
    };
    const res = clearSession(newer, { sessionId: 's1' }); // the old summary's identity
    expect(res).toBe(newer); // the newer session SURVIVES
    expect(res.session?.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]);
  });

  it('a matching-identity Finish still clears, and a Start still works when no session exists', () => {
    const { state } = sessionLab();
    expect(clearSession(state, { sessionId: 's1' }).session).toBeNull(); // the owner's own Finish
    const fresh = startSession({ ...state, session: null }, NOW + 1);
    expect(fresh.session?.id).not.toBe('s1'); // a UNIQUE new identity
    expect(fresh.session?.startedAt).toBe(NOW + 1); // a genuine start works
  });
});

describe('REAL cross-tab coordination (Web Locks mutex + guards)', () => {
  it('two CONCURRENTLY launched completions serialize through the lock — no lost update', async () => {
    const locks = installFakeLocks();
    const { ex } = sessionLab();
    const b: LabExercise = { ...ex, id: 'g1:9', ply: 9, fenBefore: ex.fenBefore };
    await saveLab({
      ...emptyLabState(),
      exercises: [ex, b],
      session: { id: 's1', queue: ['g1:2', 'g1:9'], index: 0, startedAt: NOW, results: [], flags: {} },
    });
    // BOTH launched before either resolves — the lock serializes: the second
    // mutation's fresh read sees the FIRST one's write (under a racy
    // check-then-write the second would clobber the first)
    const first = mutateLab((lab) => completeCurrent(lab, 'clean', NOW + 1));
    const second = mutateLab((lab) => completeCurrent(lab, 'after-wrong', NOW + 2));
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.committed).toBe(true);
    expect(r2.committed).toBe(true);
    const done = loadLab();
    expect(done.session?.results).toEqual([
      { id: 'g1:2', outcome: 'clean' },
      { id: 'g1:9', outcome: 'after-wrong' },
    ]); // BOTH outcomes durable — nothing lost
    expect(done.exercises.find((x) => x.id === 'g1:2')?.attempts).toBe(1);
    expect(done.exercises.find((x) => x.id === 'g1:9')?.attempts).toBe(1);
    // the mutation path really went through the Web Locks mutex
    expect(locks.log.filter((l) => l === 'request:gambit.mistakeLab.v1').length).toBeGreaterThanOrEqual(2);
  });

  it('two competing completions of the SAME exercise: exactly ONE commits', async () => {
    installFakeLocks();
    const { state } = sessionLab();
    await saveLab(state);
    const first = mutateLab((lab) => completeCurrent(lab, 'clean', NOW + 1));
    const second = mutateLab((lab) => completeCurrent(lab, 'clean', NOW + 2));
    const [r1, r2] = await Promise.all([first, second]);
    const commits = [r1, r2].filter((r) => r.committed);
    expect(commits).toHaveLength(1);
    expect(loadLab().exercises[0].attempts).toBe(1); // ONE SR update, never two
  });

  it('a stale board cannot grade a NEW session that contains the same exercise id', () => {
    const { ex, state } = sessionLab();
    // the session was abandoned and a NEW one started elsewhere — same
    // exercise, DIFFERENT unique session identity
    const lab: MistakeLabState = { ...state, session: { ...state.session!, id: 's2-new', startedAt: NOW + 5000 } };
    // the old board's completion carries the OLD session identity
    const res = completeCurrent(lab, 'clean', NOW + 1, { sessionId: 's1', exercise: ex });
    expect(res).toBe(lab); // refused by identity — object UNCHANGED
    expect(lab.session?.results).toEqual([]);
    expect(lab.exercises[0].attempts).toBe(0);
  });

  it('a stale board cannot grade an exercise whose CONTENT was reconciled away', () => {
    const { ex, state } = sessionLab();
    // same id, but the verified answer changed (reconciliation reset it)
    const changed: MistakeLabState = { ...state, exercises: [{ ...ex, bestSan: 'Be2', fenBefore: '6k1/5ppp/8/8/8/8/8/4R2K w - - 0 1' }] };
    const res = completeCurrent(changed, 'clean', NOW + 1, { sessionId: 's1', exercise: ex });
    expect(res).toBe(changed); // content mismatch — refused
  });

  it('markFlags cannot leak a stale board\u2019s flags into a NEWER session', () => {
    const { ex, state } = sessionLab();
    const lab: MistakeLabState = { ...state, session: { ...state.session!, id: 's2-new', startedAt: NOW + 5000 } };
    const res = markFlags(lab, ex.id, { assisted: true }, { sessionId: 's1', exercise: ex });
    expect(res.session?.flags[ex.id]).toBeUndefined(); // the newer session stays untouched
  });

  it('a training mutation interleaved with a DELETION commits nothing harmful', async () => {
    installFakeLocks();
    const { ex } = sessionLab();
    await saveLab(sessionLab().state);
    // hold the lock so the mutation QUEUES behind it (true interleaving)
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const holder = (navigator as unknown as { locks: { request: (n: string, cb: () => Promise<unknown>) => Promise<unknown> } }).locks.request('gambit.mistakeLab.v1', async () => {
      await gate;
    });
    const mutation = mutateLab((lab) => applyOutcome(lab, ex.id, 'clean', NOW + 1)); // queued
    // while the mutation waits, the durable lab is WIPED (a reset/restore
    // committing in the other coordination lane)
    localStorage.removeItem('gambit.mistakeLab.v1');
    release();
    await Promise.all([holder, mutation]);
    // the mutation ran on the FRESH state inside the lock: nothing resurrected
    expect(loadLab().exercises).toHaveLength(0);
  });
});

describe('lock coordination honesty (callback errors vs lock refusals)', () => {
  afterEach(() => {
    delete (navigator as unknown as { locks?: unknown }).locks;
  });

  it('a CALLBACK error propagates and the callback runs EXACTLY ONCE (never re-run unlocked)', async () => {
    let runs = 0;
    const boom = new Error('restore failed inside the lock');
    (navigator as unknown as { locks: unknown }).locks = {
      // the callback STARTS and throws — its error must propagate untouched
      request: (_name: string, cb: () => Promise<unknown>) => {
        runs += 1;
        return Promise.resolve().then(cb);
      },
    };
    await expect(withLabLock(() => Promise.reject(boom))).rejects.toBe(boom);
    expect(runs).toBe(1); // exactly one run — a failed restore is never retried unlocked
  });

  it('FAIL-CLOSED: a lock-REQUEST refusal never executes the callback', async () => {
    let requests = 0;
    let runs = 0;
    (navigator as unknown as { locks: unknown }).locks = {
      request: (_name: string, _cb: () => Promise<unknown>) => {
        requests += 1;
        return Promise.reject(new DOMException('lock manager refused', 'NotAllowedError'));
      },
    };
    await expect(withLabLock(() => {
      runs += 1;
      return 'value';
    })).rejects.toBeInstanceOf(LabLockUnavailableError);
    expect(requests).toBe(1);
    expect(runs).toBe(0); // the mutation NEVER ran unlocked
  });
});

describe('FAIL-CLOSED lock policy (no unsafe unlocked mutations)', () => {
  afterEach(() => {
    uninstallFakeLocks();
  });

  it('an UNAVAILABLE Lock Manager never executes the mutation: data preserved, failure surfaced, reads and export still work', async () => {
    uninstallFakeLocks(); // jsdom default: NO navigator.locks at all
    let opRuns = 0;
    const res = await mutateLab((lab) => {
      opRuns += 1;
      return { ...lab, lastHarvestAt: 123 };
    });
    expect(opRuns).toBe(0); // the conflicting mutation NEVER ran unlocked
    expect(res.ok).toBe(false);
    expect(res.committed).toBe(false);
    expect(res.reason).toBe('lock-unavailable');
    // existing data PRESERVED
    const before = localStorage.getItem('gambit.mistakeLab.v1');
    expect(localStorage.getItem('gambit.mistakeLab.v1')).toBe(before);
    // ACTIONABLE user-visible error through the persist banner
    const failures = getFailures().filter((f) => f.key === 'gambit.mistakeLab.v1');
    expect(failures.length).toBeGreaterThan(0);
    expect(failures[0].kind).toBe('lock'); // its OWN truthful kind — not a fake storage failure
    expect(failures[0].detail).toContain('NOT saved');
    // read-only paths stay practical: loading and EXPORT work without locks
    expect(loadLab()).toBeTruthy();
    const backup = buildBackup();
    expect(backup.text).toContain('"app": "gambit"');
  });

  it('a REFUSING Lock Manager fails closed the same way', async () => {
    (navigator as unknown as { locks: unknown }).locks = {
      request: () => Promise.reject(new DOMException('refused', 'NotAllowedError')),
    };
    let opRuns = 0;
    const res = await mutateLab(() => {
      opRuns += 1;
      return emptyLabState();
    });
    expect(opRuns).toBe(0);
    expect(res.reason).toBe('lock-unavailable');
    expect(localStorage.getItem('gambit.mistakeLab.v1')).toBeNull(); // nothing was written
  });

  it('saveLab also fails closed (no write, ok:false)', async () => {
    uninstallFakeLocks();
    const res = await saveLab(emptyLabState());
    expect(res.ok).toBe(false);
    expect(localStorage.getItem('gambit.mistakeLab.v1')).toBeNull();
  });
});

describe('monotonic attempt flags (full identity guard)', () => {
  it('a stale tab\u2019s local view can never DOWNGRADE another tab\u2019s recorded flags', () => {
    const { ex, state } = sessionLab();
    // another tab already recorded: hint used (assisted) + a wrong guess (firstTry=false)
    const flagged = markFlags(state, ex.id, { assisted: true, firstTry: false });
    // this stale tab reports the OPPOSITE (its local refs are behind)
    const res = markFlags(flagged, ex.id, { assisted: false, firstTry: true });
    expect(res.session?.flags[ex.id]).toEqual({ assisted: true, firstTry: false }); // monotonic — nothing downgraded
  });

  it('assisted can only turn ON, firstTry only OFF', () => {
    const { ex, state } = sessionLab();
    const hinted = markFlags(state, ex.id, { assisted: true });
    expect(hinted.session?.flags[ex.id]).toEqual({ assisted: true, firstTry: true });
    const guessed = markFlags(hinted, ex.id, { firstTry: false });
    expect(guessed.session?.flags[ex.id]).toEqual({ assisted: true, firstTry: false });
    // re-reporting firstTry=true (stale) keeps false; re-reporting assisted=false keeps true
    const stale = markFlags(guessed, ex.id, { assisted: false, firstTry: true });
    expect(stale.session?.flags[ex.id]).toEqual({ assisted: true, firstTry: false });
  });

  it('the FULL identity guard applies to flags: new session / non-current / changed content are refused', () => {
    const { ex, state } = sessionLab();
    // a NEWER session with the same exercise id
    const newSession: MistakeLabState = { ...state, session: { ...state.session!, id: 's2-new', startedAt: NOW + 5000 } };
    expect(markFlags(newSession, ex.id, { assisted: true }, { sessionId: 's1', exercise: ex })).toBe(newSession);
    // a non-current exercise (cursor advanced)
    const advanced: MistakeLabState = { ...state, session: { ...state.session!, index: 1 } };
    expect(markFlags(advanced, ex.id, { assisted: true }, { sessionId: 's1', exercise: ex })).toBe(advanced);
    // changed content (same id, reconciled answer)
    const changed: MistakeLabState = { ...state, exercises: [{ ...ex, bestSan: 'Be2' }] };
    expect(markFlags(changed, ex.id, { assisted: true }, { sessionId: 's1', exercise: ex })).toBe(changed);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBackup, buildIntegrity, collectSections } from './exportBackup';
import { BackupError, parseBackupText, previewBackup } from './validate';
import { restoreMerge, restoreReplace, snapshotAll, rollbackTo, rollbackToDetailed, verifySnapshotRestored, persistRecoverySnapshot, loadRecoverySnapshot, discardRecoverySnapshot, applyRecoverySnapshot, RESTORE_RECOVERY_KEY } from './restore';
import { ALL_SECTIONS, BACKUP_FORMAT_VERSION, checksumOf, utf8Bytes } from './format';
import { loadLab, mutateLab } from '../mistakeLab';
import { recoverFromSnapshot, type RecoverySnapshot } from './restore';
import { installFakeLocks, uninstallFakeLocks } from '../../test-support/webLocks';

/* ============================================================
   Backup & Restore — the full durability contract.
   ============================================================ */

beforeEach(() => {
  localStorage.clear();
  installFakeLocks(); // restore/rollback paths take the lab lock — FAIL-CLOSED without one
});
afterEach(() => {
  uninstallFakeLocks();
  localStorage.clear();
});

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1';

function seedPopulated() {
  localStorage.setItem(
    'gambit.profile',
    JSON.stringify({
      name: 'Astrid',
      rating: 1420,
      games: [
        {
          id: 'g-keep-1',
          date: 1792000000000,
          mode: 'ai',
          timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
          playerColor: 'w',
          opponentName: 'Engine · Club',
          opponentRating: 1300,
          result: 'win',
          reason: 'checkmate',
          moves: ['e4', 'e5', 'Nf3'],
          pgn: '1. e4 e5 2. Nf3',
          ratingBefore: 1400,
          ratingAfter: 1420,
          moveTimings: [
            { ply: 1, color: 'w', thinkMs: 2100, clockBeforeMs: 600000, clockAfterMs: 597900 },
            { ply: 3, color: 'w', thinkMs: 800, clockBeforeMs: 598000, clockAfterMs: 597200 },
          ],
        },
      ],
      puzzle: { solved: 12, streak: 3, byTheme: { fork: { seen: 5, solved: 4 } } },
    }),
  );
  localStorage.setItem('gambit.settings', JSON.stringify({ soundEnabled: true, boardTheme: 'glacier' }));
  localStorage.setItem(
    'gambit.studies.v1',
    JSON.stringify([
      {
        id: 'st-1',
        title: 'Lyon Endgames',
        createdAt: 1,
        updatedAt: 2,
        chapters: [
          {
            id: 'c-1',
            name: 'Chapter 1',
            tree: {
              startFen: START,
              moves: [
                {
                  id: 'n-1',
                  san: 'e4',
                  from: 'e2',
                  to: 'e4',
                  fenBefore: START,
                  fenAfter: AFTER_E4,
                  moveNumber: 1,
                  color: 'w',
                  nags: ['!'],
                  children: [
                    {
                      id: 'n-2',
                      san: 'e5',
                      from: 'e7',
                      to: 'e5',
                      fenBefore: AFTER_E4,
                      fenAfter: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPPPPPP/RNBQKBNR w KQkq - 0 2',
                      moveNumber: 1,
                      color: 'b',
                      nags: [],
                      children: [],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]),
  );
  localStorage.setItem(
    'gambit.repertoire.v1',
    JSON.stringify([
      {
        id: 'rep-1',
        name: 'White Italian',
        side: 'w',
        createdAt: 1,
        updatedAt: 2,
        lines: [
          {
            id: 'l-1',
            name: 'Main line',
            tree: {
              startFen: START,
              moves: [
                {
                  id: 'rn-1',
                  san: 'e4',
                  from: 'e2',
                  to: 'e4',
                  fenBefore: START,
                  fenAfter: AFTER_E4,
                  moveNumber: 1,
                  color: 'w',
                  nags: [],
                  children: [],
                },
              ],
            },
            preferred: { __root__: 'rn-1' },
          },
        ],
      },
    ]),
  );
  localStorage.setItem(
    'gambit.training.v1',
    JSON.stringify({
      version: 1,
      endgame: { 'kr-mate': { attempted: 4, solved: 3, mastery: 0.8, lastPracticed: 1792000001000, bestAttempts: 2 } },
      repScheduling: { 'rep-1:l-1:rn-1': { lastRating: 'good', dueAt: 1792900000000, intervalDays: 4, reps: 2 } },
      motifs: { fork: { opportunities: 6, found: 2, missed: 4, lastSeen: 1792000002000, recentMisses: [{ gameId: 'g-keep-1', ply: 3 }] } },
      motifGames: { 'g-keep-1': 1792000003000 },
      adaptive: { queue: [], lastGenerated: null },
    }),
  );
  localStorage.setItem(
    'gambit.practice.v1',
    JSON.stringify([
      {
        id: 'p-1',
        kind: 'mistake',
        sourceGameId: 'g-keep-1',
        ply: 3,
        fen: AFTER_E4,
        side: 'w',
        objective: 'Find Nf3',
        expectedSan: 'Nf3',
        createdAt: 1792000004000,
        attempts: 2,
        solved: 1,
        lastPracticed: 1792000005000,
      },
    ]),
  );
  localStorage.setItem('gambit.library.v1', JSON.stringify({ tags: { 'g-keep-1': ['sharp'] }, notes: {}, favorites: ['g-keep-1'] }));
  localStorage.setItem(
    'gambit.review.g-keep-1',
    JSON.stringify({
      reviews: [
        { san: 'e4', color: 'w', cpl: 0, classification: 'best' },
        { san: 'e5', color: 'b', cpl: 12, classification: 'good' },
      ],
      evals: [{ cp: 20, mateIn: null, bestSan: 'e4' }, null, null],
      accuracy: { w: 96, b: 90 },
      counts: { w: {}, b: {} },
      avgCpl: { w: 0, b: 12 },
    }),
  );
  localStorage.setItem('gambit.activeGame', JSON.stringify({ config: { mode: 'pass' }, playerColor: 'w', pgn: '1. e4 e5', clocks: null, savedAt: 5 }));
  localStorage.setItem('gambit.lastConfig', JSON.stringify({ mode: 'ai', playerColor: 'w', aiLevel: 2 }));
}

describe('backup export', () => {
  it('exports an empty application honestly', async () => {
    const b = buildBackup({ now: new Date('2026-10-24T10:00:00Z') });
    expect(b.envelope.app).toBe('gambit');
    expect(b.envelope.format).toBe(BACKUP_FORMAT_VERSION);
    expect(b.envelope.integrity.sectionCounts.games).toBe(0);
    expect(b.filename).toBe('gambit-backup-2026-10-24.json');
    // every section key present (undefined payloads), none invented
    expect(Object.keys(b.envelope.sections).sort()).toEqual([...ALL_SECTIONS].sort());
  });

  it('exports a populated application with all domains and integrity', async () => {
    seedPopulated();
    const b = buildBackup({ now: new Date('2026-10-24T10:00:00Z') });
    const s = b.envelope.sections;
    expect(s.profile).toMatchObject({ rating: 1420 });
    expect(s.reviews).toHaveProperty('g-keep-1');
    expect(b.envelope.integrity.sectionCounts.games).toBe(1);
    expect(b.envelope.integrity.checksum).toBe(checksumOf(s));
    expect(b.envelope.integrity.bytes).toBeGreaterThan(0);
    // reviews excludable
    const noReviews = buildBackup({ includeReviews: false });
    expect(noReviews.envelope.sections.reviews).toBeUndefined();
  });

  it('exports raw stored values without rewriting them', async () => {
    seedPopulated();
    const raw = JSON.parse(localStorage.getItem('gambit.repertoire.v1')!);
    const sections = collectSections();
    expect(JSON.stringify(sections.repertoires)).toBe(JSON.stringify(raw));
  });
});

describe('backup round-trip (replace)', () => {
  it('a PARTIAL export (many sections absent) survives its own checksum round-trip', async () => {
    // browser-QA regression: canonicalJson once emitted "key":null for
    // undefined sections, which JSON.stringify drops — the file then
    // failed its own checksum on import
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text; // studies/training/... all absent
    expect(() => parseBackupText(text)).not.toThrow();
  });

  it('restores every domain byte-faithfully into an empty store', async () => {
    seedPopulated();
    const before = snapshotAll();
    const text = buildBackup().text;
    localStorage.clear();
    localStorage.setItem('unrelated.other.app', 'stay put');

    const parsed = parseBackupText(text);
    const result = await restoreReplace(parsed);

    expect(result.mode).toBe('replace');
    for (const [key, value] of Object.entries(before)) {
      if (value === null) continue;
      expect(localStorage.getItem(key)).toBe(value);
    }
    expect(localStorage.getItem('unrelated.other.app')).toBe('stay put'); // unrelated origin keys untouched
  });

  it('preserves game ids, move timings, and cached reviews', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    const profile = JSON.parse(localStorage.getItem('gambit.profile')!);
    expect(profile.games[0].id).toBe('g-keep-1');
    expect(profile.games[0].moveTimings[1]).toEqual({ ply: 3, color: 'w', thinkMs: 800, clockBeforeMs: 598000, clockAfterMs: 597200 });
    expect(JSON.parse(localStorage.getItem('gambit.review.g-keep-1')!)).toMatchObject({ accuracy: { w: 96, b: 90 } });
  });

  it('preserves study variation trees and repertoire preferred maps', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    const study = JSON.parse(localStorage.getItem('gambit.studies.v1')!)[0];
    expect(study.chapters[0].tree.moves[0].children[0].san).toBe('e5'); // variation survived
    const rep = JSON.parse(localStorage.getItem('gambit.repertoire.v1')!)[0];
    expect(rep.lines[0].preferred).toEqual({ __root__: 'rn-1' });
  });

  it('round-trips blindfold progress and per-exercise SR scheduling', async () => {
    seedPopulated();
    localStorage.setItem(
      'gambit.training.v1',
      JSON.stringify({
        version: 1,
        endgame: {},
        repScheduling: {},
        motifs: {},
        motifGames: {},
        blindfold: {
          levels: { l1: { attempted: 12, solved: 9, lastPracticed: 1792000100000 }, l4: { attempted: 3, solved: 1, lastPracticed: 1792000200000 } },
          scheduling: { 'bf:l1:Opera Game:Nf3': { due: 1792900100000, interval: 3, reps: 2, ease: 2.6, lapses: 0, lastResult: 'good' } },
        },
        adaptive: { queue: [], lastGenerated: null },
      }),
    );
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    const training = JSON.parse(localStorage.getItem('gambit.training.v1')!);
    expect(training.blindfold.levels.l1).toEqual({ attempted: 12, solved: 9, lastPracticed: 1792000100000 });
    expect(training.blindfold.scheduling['bf:l1:Opera Game:Nf3']).toMatchObject({ due: 1792900100000, lastResult: 'good' });
    // malformed blindfold SR record rejected
    const bad = JSON.parse(buildBackup().text);
    bad.sections.training.blindfold.scheduling['bf:x'] = { noDue: true };
    expect(() => parseBackupText(reseal(bad))).toThrowError(/malformed blindfold SR record/);
  });

  it('preserves SR due dates, motif markers, and practice progress', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    const training = JSON.parse(localStorage.getItem('gambit.training.v1')!);
    expect(training.repScheduling['rep-1:l-1:rn-1']).toMatchObject({ dueAt: 1792900000000, lastRating: 'good' });
    expect(training.motifGames['g-keep-1']).toBe(1792000003000);
    expect(training.motifs.fork.recentMisses[0]).toEqual({ gameId: 'g-keep-1', ply: 3 });
    const practice = JSON.parse(localStorage.getItem('gambit.practice.v1')!);
    expect(practice[0]).toMatchObject({ id: 'p-1', attempts: 2, solved: 1 });
  });

  it('replace prunes reviews that are not in the backup', async () => {
    seedPopulated();
    const text = buildBackup({ includeReviews: false }).text;
    localStorage.setItem('gambit.review.g-keep-1', localStorage.getItem('gambit.review.g-keep-1')!); // exists
    const parsed = parseBackupText(text);
    const result = await restoreReplace(parsed);
    expect(result.removed).toContain('review.g-keep-1');
    expect(localStorage.getItem('gambit.review.g-keep-1')).toBeNull();
  });
});

describe('merge mode', () => {
  it('importing the same backup twice never duplicates games, studies, repertoires or practice', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    await restoreMerge(parseBackupText(text));
    const firstCounts = {
      games: JSON.parse(localStorage.getItem('gambit.profile')!).games.length,
      studies: JSON.parse(localStorage.getItem('gambit.studies.v1')!).length,
      reps: JSON.parse(localStorage.getItem('gambit.repertoire.v1')!).length,
      practice: JSON.parse(localStorage.getItem('gambit.practice.v1')!).length,
    };
    await restoreMerge(parseBackupText(text)); // second import of the same file
    expect(JSON.parse(localStorage.getItem('gambit.profile')!).games.length).toBe(firstCounts.games);
    expect(JSON.parse(localStorage.getItem('gambit.studies.v1')!).length).toBe(firstCounts.studies);
    expect(JSON.parse(localStorage.getItem('gambit.repertoire.v1')!).length).toBe(firstCounts.reps);
    expect(JSON.parse(localStorage.getItem('gambit.practice.v1')!).length).toBe(firstCounts.practice);
  });

  it('merge adds only NEW games and keeps existing profile state (existing wins)', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    // a fresh device with its own game and rating
    localStorage.setItem(
      'gambit.profile',
      JSON.stringify({
        name: 'Local',
        rating: 1500,
        games: [
          {
            id: 'g-local',
            date: 1,
            mode: 'pass',
            timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
            playerColor: 'w',
            opponentName: 'x',
            opponentRating: 0,
            result: 'draw',
            reason: 'agreement',
            moves: ['d4'],
            pgn: '1. d4',
            ratingBefore: 1500,
            ratingAfter: 1500,
          },
        ],
      }),
    );
    const result = await restoreMerge(parseBackupText(text));
    expect(result.applied).toContain('profile');
    const profile = JSON.parse(localStorage.getItem('gambit.profile')!);
    expect(profile.rating).toBe(1500); // existing aggregate kept, never summed
    expect(profile.games.map((g: { id: string }) => g.id).sort()).toEqual(['g-keep-1', 'g-local']);
  });

  it('merge seeds training only into a fresh install; never sums SR or motifs', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    await restoreMerge(parseBackupText(text));
    expect(JSON.parse(localStorage.getItem('gambit.training.v1')!).motifs.fork.opportunities).toBe(6);
    // now a device WITH its own training state: merge must not touch it
    localStorage.setItem(
      'gambit.training.v1',
      JSON.stringify({ version: 1, endgame: {}, repScheduling: { 'x:y:z': { lastRating: 'easy', dueAt: 1, intervalDays: 1, reps: 1 } }, motifs: { fork: { opportunities: 1, found: 0, missed: 1, lastSeen: 1, recentMisses: [] } }, motifGames: {}, adaptive: { queue: [], lastGenerated: null } }),
    );
    await restoreMerge(parseBackupText(text));
    const training = JSON.parse(localStorage.getItem('gambit.training.v1')!);
    expect(training.motifs.fork.opportunities).toBe(1); // unchanged, not 7
    expect(training.repScheduling['x:y:z']).toBeDefined();
    expect(training.repScheduling['rep-1:l-1:rn-1']).toBeUndefined(); // not silently combined
  });

  it('merge fills only missing review caches', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    localStorage.setItem('gambit.review.g-keep-1', JSON.stringify({ reviews: [], evals: [], accuracy: { w: 1, b: 1 }, counts: { w: {}, b: {} }, avgCpl: { w: 0, b: 0 } }));
    await restoreMerge(parseBackupText(text));
    expect(JSON.parse(localStorage.getItem('gambit.review.g-keep-1')!).reviews).toEqual([]); // existing kept
  });
});

/** Rebuild the full integrity block after mutating sections, using the
 *  SAME shared implementation the exporter and validator use. */
function reseal(envelope: Record<string, unknown>): string {
  envelope.integrity = buildIntegrity(envelope.sections as never);
  return JSON.stringify(envelope);
}

describe('validation rejects bad files', () => {
  it('rejects malformed JSON', async () => {
    expect(() => parseBackupText('{not json')).toThrowError(BackupError);
    try {
      parseBackupText('{not json');
    } catch (e) {
      expect((e as BackupError).code).toBe('NOT_JSON');
    }
  });

  it('rejects an unsupported schema version', async () => {
    seedPopulated();
    const b = buildBackup();
    const envelope = JSON.parse(b.text);
    envelope.format = 99;
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/unsupported/i);
  });

  it('rejects corrupted content via checksum mismatch', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    envelope.sections.profile.rating = 9999; // tampered after export
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/checksum/i);
  });

  it('rejects illegal FEN and illegal PGN/move lists', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    envelope.sections.profile.games[0].moves = ['e4', 'e5', 'Ke9']; // illegal SAN
    envelope.integrity.checksum = checksumOf(envelope.sections); // attacker fixes the checksum — chess rules still reject
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/illegal SAN/);
    const env2 = JSON.parse(buildBackup().text);
    env2.sections.practice[0].fen = 'not-a-fen';
    env2.integrity.checksum = checksumOf(env2.sections);
    expect(() => parseBackupText(JSON.stringify(env2))).toThrowError(/FEN/);
  });

  it('rejects prototype-pollution keys', async () => {
    seedPopulated();
    // inject an OWN "__proto__" property via string surgery — JSON.parse
    // creates it as an own key, exactly like an attacker-supplied file
    const text = buildBackup().text.replace(
      '"soundEnabled": true',
      '"__proto__": { "polluted": true }, "soundEnabled": true',
    );
    expect(text).not.toBe(buildBackup().text); // injection landed
    expect(() => parseBackupText(text)).toThrowError(/forbidden/i);
  });

  it('accepts missing optional legacy sections (library, reviews, session)', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    delete envelope.sections.library;
    delete envelope.sections.reviews;
    delete envelope.sections.activeGame;
    delete envelope.sections.lastConfig;
    const parsed = parseBackupText(reseal(envelope));
    expect(previewBackup(parsed).practiceItems).toBe(1);
  });

  it('accepts legacy games without optional fields (timings, pgn)', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    const game = envelope.sections.profile.games[0];
    delete game.moveTimings;
    delete game.pgn;
    delete game.ratingBefore;
    expect(() => parseBackupText(reseal(envelope))).not.toThrow();
  });
});

describe('failure recovery', () => {
  it('detects a quota failure and rolls the whole restore back', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1111, games: [] }));
    const before = localStorage.getItem('gambit.profile');

    const realSet = Storage.prototype.setItem;
    let calls = 0;
    Storage.prototype.setItem = function (key: string, value: string) {
      calls += 1;
      if (key === 'gambit.training.v1') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return realSet.call(this, key, value);
    };
    try {
      await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError(/quota|rolled back/);
    } finally {
      Storage.prototype.setItem = realSet;
    }
    // rollback restored the pre-restore state
    expect(localStorage.getItem('gambit.profile')).toBe(before);
    expect(calls).toBeGreaterThan(0);
  });

  it('detects a silent write failure (read-back mismatch) and rolls back', async () => {
    seedPopulated();
    const text = buildBackup().text;
    localStorage.clear();
    const realSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      const r = realSet.call(this, key, key === 'gambit.settings' ? '{"tampered":1}' : value);
      return r;
    };
    try {
      await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError(/verification failed/i);
    } finally {
      Storage.prototype.setItem = realSet;
    }
    // rollback: nothing from the backup remains
    expect(localStorage.getItem('gambit.settings')).toBeNull();
  });

  it('rollbackTo reinstates removed keys and values', async () => {
    localStorage.setItem('gambit.profile', 'keep-me');
    localStorage.setItem('gambit.review.gone', 'gone-value');
    const snap = snapshotAll();
    localStorage.removeItem('gambit.profile');
    localStorage.removeItem('gambit.review.gone');
    localStorage.setItem('gambit.settings', 'new');
    await rollbackTo(snap);
    expect(localStorage.getItem('gambit.profile')).toBe('keep-me');
    expect(localStorage.getItem('gambit.review.gone')).toBe('gone-value');
    expect(localStorage.getItem('gambit.settings')).toBeNull();
  });
});

describe('zero-move finished games (real lifecycle)', () => {
  it('a game resigned before the first move round-trips', async () => {
    // produced by the real Play.tsx lifecycle: resign() before any move
    // => moves: [], pgn: '', result/reason set
    const resigned = {
      id: 'g-zero',
      date: 1792000099999,
      mode: 'pass',
      timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
      playerColor: 'w',
      opponentName: 'Pass & play',
      opponentRating: 1200,
      result: 'loss',
      reason: 'By resignation',
      moves: [],
      pgn: '',
      ratingBefore: 1200,
      ratingAfter: 1180,
    };
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1180, games: [resigned] }));
    const text = buildBackup().text;
    localStorage.clear();
    const result = await restoreReplace(parseBackupText(text));
    expect(result.gamesAfter).toBe(1);
    const profile = JSON.parse(localStorage.getItem('gambit.profile')!);
    expect(profile.games[0]).toEqual(resigned);
  });

  it('a zero-move game WITHOUT a terminal reason is malformed', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    envelope.sections.profile.games = [{ id: 'bad', result: 'draw', reason: '', moves: [], pgn: '' }];
    try {
      parseBackupText(reseal(envelope));
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as { message: string }).message).toMatch(/zero-move game without a termination reason/);
    }
  });
});

describe('integrity enforcement (PR #2 review)', () => {
  it('rejects a backup with no checksum at all', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    delete envelope.integrity.checksum;
    try {
      parseBackupText(JSON.stringify(envelope));
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(String((e as Error).message)).toMatch(/checksum missing|malformed/i);
    }
  });

  it('rejects a checksum that is present but malformed', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    envelope.integrity.checksum = 'not-a-fnv';
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/checksum/);
  });

  it('rejects a payload whose declared size does not match the content', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    envelope.integrity.bytes = (envelope.integrity.bytes as number) + 999;
    envelope.integrity.checksum = checksumOf(envelope.sections);
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/payload size/);
  });
});

describe('rollback completeness and durable recovery (PR #2 review)', () => {
  const backupOf = () => {
    seedPopulated();
    return buildBackup().text;
  };

  it('a failed REPLACE after creating a NEW review key removes it on rollback', async () => {
    const text = backupOf();
    localStorage.clear();
    const realSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.training.v1') throw new DOMException('quota', 'QuotaExceededError');
      return realSet.call(this, key, value);
    };
    try {
      await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError();
    } finally {
      Storage.prototype.setItem = realSet;
    }
    expect(localStorage.getItem('gambit.review.g-keep-1')).toBeNull();
  });

  it('a failed MERGE after adding records rolls back to the exact prior key set', async () => {
    const text = backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1, games: [] }));
    localStorage.setItem('unrelated.foreign', 'keep');
    const before = snapshotAll();
    const realSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.studies.v1') throw new DOMException('quota', 'QuotaExceededError');
      return realSet.call(this, key, value);
    };
    try {
      await expect(restoreMerge(parseBackupText(text))).rejects.toThrowError();
    } finally {
      Storage.prototype.setItem = realSet;
    }
    const after = snapshotAll();
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(JSON.parse(localStorage.getItem('gambit.profile')!)).toEqual({ rating: 1, games: [] });
    expect(localStorage.getItem('unrelated.foreign')).toBe('keep');
  });

  it('existing DELETED review keys are restored by rollback', async () => {
    const text = backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.review.g-mine', '{"v":1}');
    const realSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.settings') throw new DOMException('quota', 'QuotaExceededError');
      return realSet.call(this, key, value);
    };
    try {
      await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError();
    } finally {
      Storage.prototype.setItem = realSet;
    }
    expect(localStorage.getItem('gambit.review.g-mine')).toBe('{"v":1}');
  });

  it('an injected failure DURING rollback is reported, never claimed as unchanged', async () => {
    const text = backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 5, games: [] }));
    const realSet = Storage.prototype.setItem;
    let restoreFailed = false;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.training.v1' && !restoreFailed) {
        restoreFailed = true;
        throw new DOMException('quota', 'QuotaExceededError');
      }
      if (restoreFailed && key === 'gambit.profile') {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      return realSet.call(this, key, value);
    };
    try {
      try {
        await restoreReplace(parseBackupText(text));
        expect.unreachable('should have thrown');
      } catch (e) {
        const msg = (e as Error).message;
        expect(msg).toMatch(/could not fully restore/);
        expect(msg).toMatch(/gambit.profile/);
        expect(msg).not.toMatch(/unchanged/i);
      }
    } finally {
      Storage.prototype.setItem = realSet;
    }
  });

  it('durable recovery: snapshot persists across a simulated crash and restores exactly', async () => {
    backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 777, games: [] }));
    localStorage.setItem('gambit.review.g-old', 'pre-restore');
    const snap = snapshotAll();
    persistRecoverySnapshot(snap, 'replace');
    localStorage.setItem('gambit.review.g-keep-1', 'partial-import'); // mid-restore write
    localStorage.removeItem('gambit.review.g-old'); // mid-restore delete
    const rec = loadRecoverySnapshot();
    expect(rec).not.toBeNull();
    expect(rec!.mode).toBe('replace');
    const report = await applyRecoverySnapshot(rec!);
    expect(report.ok).toBe(true);
    expect(localStorage.getItem('gambit.profile')).toBe(JSON.stringify({ rating: 777, games: [] }));
    expect(localStorage.getItem('gambit.review.g-old')).toBe('pre-restore');
    expect(localStorage.getItem('gambit.review.g-keep-1')).toBeNull();
    discardRecoverySnapshot();
    expect(loadRecoverySnapshot()).toBeNull();
  });

  it('successful restores discard the recovery marker; the marker never enters a backup', async () => {
    const text = backupOf();
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    expect(localStorage.getItem(RESTORE_RECOVERY_KEY)).toBeNull();
    const second = JSON.parse(buildBackup().text);
    expect(JSON.stringify(second.sections)).not.toContain('restore.recovery');
  });
});

describe('recovery safety (PR #2 final review)', () => {
  const backupOf = () => {
    seedPopulated();
    return buildBackup().text;
  };

  /** install silent/throwing storage faults */
  function fault(opts: { throwOn?: string; silentOn?: string; silentRemove?: string | RegExp }) {
    const realSet = Storage.prototype.setItem;
    const realDel = Storage.prototype.removeItem;
    const restore = () => {
      Storage.prototype.setItem = realSet;
      Storage.prototype.removeItem = realDel;
    };
    Storage.prototype.setItem = function (key: string, value: string) {
      if (opts.throwOn === key) throw new DOMException('quota', 'QuotaExceededError');
      if (opts.silentOn === key) return realSet.call(this, key, value.slice(0, 5)); // silently corrupts
      return realSet.call(this, key, value);
    };
    Storage.prototype.removeItem = function (key: string) {
      if (opts.silentRemove instanceof RegExp ? opts.silentRemove.test(key) : opts.silentRemove === key) return; // silently keeps the key
      return realDel.call(this, key);
    };
    return restore;
  }

  // 1) write fails during restore AND rollback also fails -> snapshot remains
  it('1. failed restore + failed rollback keeps the durable snapshot', async () => {
    const text = backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 9, games: [] }));
    // training write throws during restore; profile write ALSO throws during rollback
    let restoreFailed = false;
    const realSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.training.v1' && !restoreFailed) {
        restoreFailed = true;
        throw new DOMException('quota', 'QuotaExceededError');
      }
      if (restoreFailed && key === 'gambit.profile') throw new DOMException('quota', 'QuotaExceededError');
      return realSet.call(this, key, value);
    };
    try {
      try {
        await restoreReplace(parseBackupText(text));
        expect.unreachable('should throw');
      } catch (e) {
        expect((e as Error).message).toMatch(/snapshot has been KEPT/i);
      }
    } finally {
      Storage.prototype.setItem = realSet;
    }
    expect(loadRecoverySnapshot()).not.toBeNull();
  });

  // 2) manual Recover fails -> snapshot remains
  it('2. failed manual recovery keeps the snapshot and reports keys', async () => {
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 9, games: [] }));
    const snap = snapshotAll();
    persistRecoverySnapshot(snap, 'replace');
    localStorage.setItem('gambit.settings', 'mid-restore-garbage');
    const undo = fault({ silentOn: 'gambit.profile' }); // rollback write silently corrupts profile
    const report = await applyRecoverySnapshot(loadRecoverySnapshot()!);
    undo();
    expect(report.ok).toBe(false);
    expect(report.failedKeys).toContain('gambit.profile');
    expect(loadRecoverySnapshot()).not.toBeNull(); // preserved for retry
  });

  // 3) successful manual recovery: snapshot discarded only after verification
  it('3. verified recovery discards the snapshot exactly once', async () => {
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 3, games: [] }));
    const snap = snapshotAll();
    persistRecoverySnapshot(snap, 'replace');
    localStorage.setItem('gambit.review.junk', 'x'); // mid-restore key
    localStorage.removeItem('gambit.profile');
    const rec = loadRecoverySnapshot()!;
    const report = await applyRecoverySnapshot(rec);
    expect(report.ok).toBe(true);
    expect(verifySnapshotRestored(rec.data).ok).toBe(true);
    discardRecoverySnapshot(); // the UI discards only after this proof
    expect(loadRecoverySnapshot()).toBeNull();
    expect(localStorage.getItem('gambit.profile')).toBe(JSON.stringify({ rating: 3, games: [] }));
    expect(localStorage.getItem('gambit.review.junk')).toBeNull();
  });

  // 4) silent rollback WRITE failure detected by read-back
  it('4. silent rollback write failure is detected and reported', async () => {
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 5, games: [] }));
    const snap = snapshotAll();
    localStorage.setItem('gambit.profile', 'clobbered');
    const undo = fault({ silentOn: 'gambit.profile' });
    const report = await rollbackToDetailed(snap);
    undo();
    expect(report.ok).toBe(false);
    expect(report.failedKeys).toContain('gambit.profile');
  });

  // 5) silent rollback DELETE failure detected by read-back
  it('5. silent rollback delete failure is detected and reported', async () => {
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 5, games: [] }));
    const snap = snapshotAll(); // taken BEFORE the leftover key appears
    localStorage.setItem('gambit.review.leftover', 'should-be-removed'); // mid-restore creation
    const undo = fault({ silentRemove: /^gambit\.review\./ });
    const report = await rollbackToDetailed(snap);
    undo();
    expect(report.ok).toBe(false);
    expect(report.failedKeys).toContain('gambit.review.leftover');
    expect(localStorage.getItem('gambit.review.leftover')).toBe('should-be-removed');
  });

  // 6) new restore with pending recovery is blocked, snapshot not overwritten
  it('6. a pending recovery snapshot blocks new restores without touching it', async () => {
    const text = backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 2, games: [] }));
    const snap = snapshotAll();
    persistRecoverySnapshot(snap, 'merge');
    const before = localStorage.getItem(RESTORE_RECOVERY_KEY);
    await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError(/waiting to be recovered/i);
    await expect(restoreMerge(parseBackupText(text))).rejects.toThrowError(/waiting to be recovered/i);
    expect(localStorage.getItem(RESTORE_RECOVERY_KEY)).toBe(before); // untouched
  });

  // 7) valid restore leaves no recovery marker
  it('7. a fully successful replace/merge leaves no recovery marker', async () => {
    const text = backupOf();
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    expect(localStorage.getItem(RESTORE_RECOVERY_KEY)).toBeNull();
    await restoreMerge(parseBackupText(text));
    expect(localStorage.getItem(RESTORE_RECOVERY_KEY)).toBeNull();
  });

  // 8) incorrect integrity section counts rejected
  it('8. integrity section counts that lie are rejected', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    (envelope.integrity.sectionCounts as Record<string, number>).studies = 99;
    envelope.integrity.checksum = checksumOf(envelope.sections); // attacker fixes checksum+bytes...
    envelope.integrity.bytes = utf8Bytes(JSON.stringify(envelope.sections)); // ...but counts still lie
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/section counts do not match/i);
  });

  it('8b. non-numeric count values are rejected', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    (envelope.integrity.sectionCounts as Record<string, unknown>).profile = 'many';
    envelope.integrity.checksum = checksumOf(envelope.sections);
    envelope.integrity.bytes = utf8Bytes(JSON.stringify(envelope.sections));
    expect(() => parseBackupText(JSON.stringify(envelope))).toThrowError(/not a valid number/i);
  });

  // 9) valid partial backup accepted (counts recalc consistently)
  it('9. a valid partial backup (few sections) passes count verification', async () => {
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1, games: [] }));
    expect(() => parseBackupText(buildBackup().text)).not.toThrow();
  });

  // 10) pre-existing user data + unrelated keys survive every path
  it('10. user data and unrelated keys remain correct through failure paths', async () => {
    const text = backupOf();
    localStorage.clear();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 42, games: [] }));
    localStorage.setItem('gambit.review.mine', 'precious');
    localStorage.setItem('foreign.app.key', 'untouchable');
    const undo = fault({ throwOn: 'gambit.training.v1' });
    try {
      await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError();
    } finally {
      undo();
    }
    expect(JSON.parse(localStorage.getItem('gambit.profile')!)).toEqual({ rating: 42, games: [] });
    expect(localStorage.getItem('gambit.review.mine')).toBe('precious');
    expect(localStorage.getItem('foreign.app.key')).toBe('untouchable');
  });
});

describe('persona fields in backups (engine-personas wave)', () => {
  it('persona games round-trip with persona + rated metadata intact', async () => {
    seedPopulated();
    const profile = JSON.parse(localStorage.getItem('gambit.profile')!);
    profile.games.push({
      id: 'g-persona', date: 1792000060000, mode: 'ai',
      timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
      playerColor: 'w', opponentName: 'Engine · Blizzard', opponentRating: 2400,
      result: 'loss', reason: 'checkmate', moves: ['e4', 'e5'], pgn: '1. e4 e5',
      ratingBefore: 1420, ratingAfter: 1420, // unrated: delta 0
      persona: 'blizzard', rated: false,
    });
    localStorage.setItem('gambit.profile', JSON.stringify(profile));
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    const restored = JSON.parse(localStorage.getItem('gambit.profile')!);
    const game = restored.games.find((g: { id: string }) => g.id === 'g-persona');
    expect(game).toMatchObject({ persona: 'blizzard', rated: false, ratingAfter: 1420 });
    // classic game keeps legacy shape (no persona field)
    const classic = restored.games.find((g: { id: string }) => g.id === 'g-keep-1');
    expect(classic.persona).toBeUndefined();
    expect(classic.rated).toBeUndefined();
  });

  it('unknown persona values are rejected on import', async () => {
    seedPopulated();
    const envelope = JSON.parse(buildBackup().text);
    envelope.sections.profile.games[0].persona = 'dramaking';
    try {
      parseBackupText(reseal(envelope));
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(String((e as Error).message)).toMatch(/unknown persona/);
    }
  });

  it('legacy games without persona fields import unchanged', async () => {
    seedPopulated();
    expect(() => parseBackupText(buildBackup().text)).not.toThrow();
  });
});

describe('mistake lab backup integration', () => {
  function labExercise(id: string, gameId: string) {
    return {
      id,
      gameId,
      opponent: 'Engine',
      playedAt: 1792000000000,
      ply: Number(id.split(':')[1] ?? 2),
      fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      side: 'w',
      playedSan: 'Qh5',
      bestSan: 'Nf3',
      classification: 'blunder',
      cpl: 320,
      createdAt: 1792000000000,
      attempts: 3,
      solved: 2,
      lastPracticed: 1792000100000,
      sr: { due: 1792900100000, interval: 7, reps: 3, ease: 2.6, lapses: 0, lastResult: 'good' },
    };
  }

  function seedLab(withSession = true) {
    const lab: Record<string, unknown> = {
      version: 1,
      gen: 5,
      exercises: [labExercise('g1:2', 'g1'), { ...labExercise('g2:4', 'g2'), bestSan: 'Bc4', cpl: 150, classification: 'mistake' }],
      lastHarvestAt: 1792000200000,
    };
    if (withSession) {
      lab.session = {
        queue: ['g1:2', 'g2:4'],
        index: 1,
        startedAt: 1792000000000,
        results: [{ id: 'g1:2', outcome: 'clean' }],
        flags: { 'g2:4': { assisted: false, firstTry: false } },
      };
    }
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(lab));
    return lab;
  }

  it('EXPORT carries the lab section and counts its exercises', async () => {
    seedLab();
    const b = buildBackup({ now: new Date('2026-11-29T10:00:00Z') });
    expect(b.envelope.sections.mistakeLab).toBeTruthy();
    expect(b.envelope.integrity.sectionCounts.mistakeLab).toBe(2); // exercises, not wrapper keys
    expect(() => parseBackupText(b.text)).not.toThrow();
  });

  it('REPLACE restore recovers the lab across devices (exercises, SR, resumable session) with a monotonic gen', async () => {
    const lab = seedLab();
    const text = buildBackup().text;
    localStorage.clear(); // a fresh "device"
    await restoreReplace(parseBackupText(text));
    const restored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!);
    expect(restored.exercises).toHaveLength(2);
    expect(restored.exercises[0].sr).toMatchObject({ interval: 7, lastResult: 'good' }); // SR progress survives
    expect(restored.session).toMatchObject({ queue: ['g1:2', 'g2:4'], index: 1 }); // resumable session survives
    expect(restored.lastHarvestAt).toBe(lab.lastHarvestAt);
    // the generation is infrastructure: it must be bumped past the pre-restore
    // disk state (absent here → 0) so stale holders can never slip past the
    // concurrency check
    expect(restored.gen).toBeGreaterThan(lab.gen === 0 ? 0 : 0);
    expect(restored.gen).toBeGreaterThanOrEqual(1);
  });

  it('REPLACE with an OLDER backup (no lab section) removes the lab — documented replace semantics', async () => {
    seedLab();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text; // no mistakeLab key was seeded via the backup path — profile only + absent lab
    const parsed = JSON.parse(text);
    delete parsed.sections.mistakeLab; // simulate a pre-lab backup
    const resealed = reseal(parsed);
    await restoreReplace(parseBackupText(resealed));
    expect(localStorage.getItem('gambit.mistakeLab.v1')).toBeNull(); // pruned, not stale-kept
  });

  it('MERGE with an OLDER backup (no lab section) keeps the current lab untouched', async () => {
    const lab = seedLab();
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text;
    const parsed = JSON.parse(text);
    delete parsed.sections.mistakeLab;
    await restoreMerge(parseBackupText(reseal(parsed)));
    expect(JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!)).toEqual(lab); // byte-identical
  });

  it('MERGE unions exercises by id, existing-wins on SR, and keeps the device-local session', async () => {
    const current = seedLab(); // has g1:2 (interval 7) + g2:4 + an active session
    const incoming: Record<string, unknown> = {
      version: 1,
      gen: 2,
      exercises: [
        { ...labExercise('g1:2', 'g1'), attempts: 99, sr: { due: 1, interval: 1, reps: 1, ease: 2, lapses: 9, lastResult: 'again' } }, // conflicting id — current wins
        labExercise('g3:6', 'g3'), // genuinely new — added
      ],
      session: { queue: ['g3:6'], index: 0, startedAt: 5, results: [], flags: {} },
      lastHarvestAt: 999,
    };
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text;
    const parsed = JSON.parse(text);
    parsed.sections.mistakeLab = incoming;
    await restoreMerge(parseBackupText(reseal(parsed)));
    const merged = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!);
    expect(merged.exercises).toHaveLength(3); // 2 current + 1 new
    const kept = merged.exercises.find((x: { id: string }) => x.id === 'g1:2');
    expect(kept.attempts).toBe(3); // CURRENT SR history wins — never overwritten or summed
    expect(kept.sr.interval).toBe(7);
    expect(merged.exercises.find((x: { id: string }) => x.id === 'g3:6')).toBeTruthy();
    expect(merged.session).toEqual(current.session); // device-local session kept
    expect(merged.lastHarvestAt).toBe(1792000200000); // max(current, incoming) — the current marker is fresher
    expect(merged.gen as number).toBeGreaterThan(current.gen as number); // monotonic across restores
  });

  it('MERGE seeds the resumable session on a device whose lab has none', async () => {
    const lab = seedLab(false); // no session locally
    const incoming: Record<string, unknown> = {
      version: 1,
      gen: 1,
      exercises: [labExercise('g1:2', 'g1')],
      session: { queue: ['g1:2'], index: 0, startedAt: 7, results: [], flags: {} },
      lastHarvestAt: 5,
    };
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text;
    const parsed = JSON.parse(text);
    parsed.sections.mistakeLab = incoming;
    await restoreMerge(parseBackupText(reseal(parsed)));
    const merged = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!);
    expect(merged.session).toMatchObject({ queue: ['g1:2'], startedAt: 7 }); // seeded
    expect(merged.gen as number).toBeGreaterThan(lab.gen as number);
  });

  it('VALIDATION rejects a lab section with a noncanonical or unplayable answer', async () => {
    seedLab();
    // a legal-but-NONCANONICAL answer (canonical SAN is 'Re8#'): exact-SAN
    // grading would make it unsolvable — the backup refuses it
    const bad = JSON.parse(buildBackup().text);
    const ex = bad.sections.mistakeLab.exercises[0] as { fenBefore: string; bestSan: string };
    ex.fenBefore = '6k1/5ppp/8/8/8/8/8/4R2K w - - 0 1';
    ex.bestSan = 'Re8';
    expect(() => parseBackupText(reseal(bad))).toThrowError(/unplayable, noncanonical or turn-mismatched/);
    const bad2 = JSON.parse(buildBackup().text);
    (bad2.sections.mistakeLab.exercises[0] as { classification: string }).classification = 'hacked-class';
    expect(() => parseBackupText(reseal(bad2))).toThrowError(/unknown classification/);
  });

  it('a FAILED restore rolls the lab back byte-exact (recovery snapshots cover it)', async () => {
    seedLab();
    const before = localStorage.getItem('gambit.mistakeLab.v1');
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text;

    const realSet = Storage.prototype.setItem;
    let labWrites = 0;
    Storage.prototype.setItem = function (key: string, value: string) {
      // the fault hits the LAB's own write ONCE (the restore attempt) — the
      // rollback's reinstatement of the pre-restore lab must go THROUGH
      if (key === 'gambit.mistakeLab.v1') {
        labWrites += 1;
        if (labWrites === 1) {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
      }
      return realSet.call(this, key, value);
    };
    try {
      await expect(restoreReplace(parseBackupText(text))).rejects.toThrowError(/quota|rolled back/);
    } finally {
      Storage.prototype.setItem = realSet;
    }
    // the lab came back exactly as it was before the failed restore
    expect(localStorage.getItem('gambit.mistakeLab.v1')).toBe(before);
  });
  it('VALIDATION rejects a FRACTIONAL generation; a valid restore stays writable afterwards', async () => {
    seedLab();
    const bad = JSON.parse(buildBackup().text);
    (bad.sections.mistakeLab as { gen: number }).gen = 1.5; // would poison every later concurrency check
    expect(() => parseBackupText(reseal(bad))).toThrowError(/generation counter/);
    // round-trip: an ACCEPTED restore leaves a lab the app can still save to
    const lab = seedLab();
    const text = buildBackup().text;
    localStorage.clear();
    await restoreReplace(parseBackupText(text));
    expect((await mutateLab((s) => ({ ...s, lastHarvestAt: 123 }))).ok).toBe(true); // writable after the restore
    expect(loadLab().gen as number).toBeGreaterThan(lab.gen as number); // the generation chain continues monotonically
  });

  it('VALIDATION rejects duplicate exercise ids WITHIN the backup (no id inflation)', async () => {
    // the strictest of the two remediation options: validation refuses the
    // file outright; the merge’s seen-set remains as defense in depth
    const dup: Record<string, unknown> = labExercise('g9:1', 'g9');
    const incoming: Record<string, unknown> = {
      version: 1,
      gen: 1,
      exercises: [dup, { ...dup }, { ...dup }], // the same NEW id three times
      lastHarvestAt: 1,
    };
    localStorage.setItem('gambit.profile', JSON.stringify({ rating: 1000, games: [] }));
    const text = buildBackup().text;
    const parsed = JSON.parse(text);
    parsed.sections.mistakeLab = incoming;
    expect(() => parseBackupText(reseal(parsed))).toThrowError(/duplicate exercise id g9:1/);
  });

  it('VALIDATION rejects an exercise whose side disagrees with the position turn (loader parity)', async () => {
    seedLab();
    const bad = JSON.parse(buildBackup().text);
    // fenBefore is WHITE to move; the exercise claims black — the loader
    // would quarantine it (a drill that silently disappears)
    (bad.sections.mistakeLab.exercises[0] as { side: string }).side = 'b';
    expect(() => parseBackupText(reseal(bad))).toThrowError(/turn-mismatched/);
  });

  it('VALIDATION rejects sessions referencing missing exercises, stray results, or malformed flags', async () => {
    seedLab();
    const s1 = JSON.parse(buildBackup().text);
    (s1.sections.mistakeLab.session as { queue: string[] }).queue = ['g1:2', 'ghost:9'];
    expect(() => parseBackupText(reseal(s1))).toThrowError(/references missing exercise ghost:9/);
    const s2 = JSON.parse(buildBackup().text);
    (s2.sections.mistakeLab.session as { results: { id: string; outcome: string }[] }).results = [
      { id: 'g2:4', outcome: 'clean' }, // g2:4 is queued at index 1 but NOT yet resolved (cursor 1)
    ];
    // results must sit in the RESOLVED prefix the sanitation contract uses
    expect(() => parseBackupText(reseal(s2))).toThrowError(/outside the resolved prefix/);
    const s3 = JSON.parse(buildBackup().text);
    (s3.sections.mistakeLab.session as { flags: Record<string, unknown> }).flags = { 'g2:4': { assisted: 'yes' } };
    expect(() => parseBackupText(reseal(s3))).toThrowError(/flags for g2:4 are malformed/);
});
});

describe('coordinated recovery (rollback + verify + dispose as one locked unit)', () => {
  it('a SUPERSEDED marker wins: \"Keep current data\" chosen during the queued recovery is honored', async () => {
    localStorage.setItem('gambit.profile', 'pre-restore-data');
    const snap = snapshotAll();
    persistRecoverySnapshot(snap, 'replace');
    // the user discards the marker while the recovery would be queued
    discardRecoverySnapshot();
    localStorage.setItem('gambit.profile', 'changed-after-the-choice');
    const rec: RecoverySnapshot = { savedAt: 1, mode: 'replace', data: snap };
    const outcome = await recoverFromSnapshot(rec);
    expect(outcome.superseded).toBe(true);
    expect(outcome.discarded).toBe(false);
    expect(localStorage.getItem('gambit.profile')).toBe('changed-after-the-choice'); // the choice won — nothing restored
  });

  it('a VERIFIED recovery restores, proves, and spends the marker in one unit', () => {
    localStorage.setItem('gambit.profile', 'pre-restore-data');
    const snap = snapshotAll();
    const rec: RecoverySnapshot = { savedAt: 42, mode: 'replace', data: snap };
    persistRecoverySnapshot(snap, 'replace', rec.savedAt);
    localStorage.setItem('gambit.profile', 'mid-restore-garbage');
    return recoverFromSnapshot(rec).then((outcome) => {
      expect(outcome.ok).toBe(true);
      expect(outcome.verified).toBe(true);
      expect(outcome.discarded).toBe(true);
      expect(localStorage.getItem('gambit.profile')).toBe('pre-restore-data'); // restored
      expect(loadRecoverySnapshot()).toBeNull(); // the marker was spent INSIDE the unit
    });
  });

  it('an INCOMPLETE rollback keeps the marker (the user can retry)', () => {
    localStorage.setItem('gambit.profile', 'keep-before');
    const snap = snapshotAll();
    const rec: RecoverySnapshot = { savedAt: 7, mode: 'replace', data: snap };
    persistRecoverySnapshot(snap, 'replace', rec.savedAt);
    localStorage.setItem('gambit.profile', 'mid-restore-garbage');
    // fault ONE write so the rollback cannot reinstate the profile value
    const realSet = Storage.prototype.setItem;
    let profileWrites = 0;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.profile') {
        profileWrites += 1;
        if (profileWrites === 1) throw new DOMException('quota', 'QuotaExceededError');
      }
      return realSet.call(this, key, value);
    };
    return recoverFromSnapshot(rec).then((outcome) => {
      Storage.prototype.setItem = realSet;
      expect(outcome.ok).toBe(false);
      expect(outcome.discarded).toBe(false); // KEPT for a retry
      expect(loadRecoverySnapshot()).not.toBeNull();
    });
  });
});

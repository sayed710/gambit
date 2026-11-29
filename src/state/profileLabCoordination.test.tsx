import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProfileProvider, useProfile } from './ProfileContext';
import { loadLab, saveLab } from '../lib/mistakeLab';
import { getFailures } from '../lib/persistStatus';
import { installFakeLocks, uninstallFakeLocks } from '../test-support/webLocks';

/* The DELETION COORDINATION contract: the lab purge of a deleted game's
   exercises happens only AFTER the durable profile write is verified, so a
   concurrent tab's sync can never observe the OLD durable game list after
   the purge and re-harvest what was deleted. */

const MOVES = ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#'];

function seedAll() {
  localStorage.setItem(
    'gambit.profile',
    JSON.stringify({
      games: [
        {
          id: 'g1',
          date: 1,
          mode: 'ai',
          timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
          playerColor: 'w',
          opponentName: 'Engine',
          opponentRating: 1200,
          result: 'win',
          reason: 'checkmate',
          moves: MOVES,
          pgn: MOVES.join(' '),
          ratingBefore: 1200,
          ratingAfter: 1216,
        },
      ],
    }),
  );
  localStorage.setItem(
    'gambit.mistakeLab.v1',
    JSON.stringify({
      version: 1,
      gen: 3,
      exercises: [
        {
          id: 'g1:2',
          gameId: 'g1',
          opponent: 'Engine',
          playedAt: 1,
          ply: 2,
          fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
          side: 'w',
          playedSan: 'Qh5',
          bestSan: 'Nf3',
          classification: 'blunder',
          cpl: 320,
          createdAt: 1,
          attempts: 1,
          solved: 1,
          lastPracticed: null,
          sr: { due: 0, interval: 0, reps: 0, ease: 2.5, lapses: 0, lastResult: null },
        },
      ],
      session: null,
      lastHarvestAt: 1,
    }),
  );
}

let deleteProbe: ((id: string) => void) | null = null;
function Probe() {
  const { deleteGame } = useProfile();
  deleteProbe = deleteGame;
  return null;
}

describe('profile deletion ↔ lab purge coordination', () => {
  beforeEach(() => {
    localStorage.clear();
    installFakeLocks();
    seedAll();
  });
  afterEach(() => {
    uninstallFakeLocks();
    cleanup();
    deleteProbe = null;
  });

  it('deleteGame purges the lab ONLY after the durable profile write is verified', async () => {
    render(
      <ProfileProvider>
        <Probe />
      </ProfileProvider>,
    );
    expect(deleteProbe).toBeTruthy();
    deleteProbe!('g1');
    // the durable profile no longer lists g1 AND the lab exercise is gone —
    // in this order: the verified write lands, then the purge (a concurrent
    // tab syncing in between reads the NEW durable list and purges/never
    // re-harvests; the old list is unobservable after the verified write)
    await waitFor(() => {
      const durable = JSON.parse(localStorage.getItem('gambit.profile') ?? '{}');
      const lab = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
      expect((durable.games ?? []).some((g: { id: string }) => g.id === 'g1')).toBe(false);
      expect(lab.exercises ?? []).toHaveLength(0);
    });
    // and it STAYS gone (no resurrection by any later write of stale state)
    await new Promise((r) => setTimeout(r, 50));
    const lab = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(lab.exercises).toHaveLength(0);
  });

it('a queued purge does NOT delete drills of a game RE-IMPORTED while it waited (re-check inside the lock)', async () => {
    // a real mutex so the purge genuinely QUEUES while the re-import lands
    const held = new Set<string>();
    const queues = new Map<string, (() => void)[]>();
    const drain = (name: string) => {
      const q = queues.get(name);
      if (q && q.length > 0) q.shift()!();
      else held.delete(name);
    };
    (navigator as unknown as { locks: unknown }).locks = {
      request: (name: string, cb: () => Promise<unknown>) =>
        new Promise((resolve, reject) => {
          const start = () => {
            held.add(name);
            Promise.resolve().then(cb).then(resolve, reject).finally(() => drain(name));
          };
          if (held.has(name)) queues.set(name, [...(queues.get(name) ?? []), start]);
          else start();
        }),
    };
    try {
      render(
        <ProfileProvider>
          <Probe />
        </ProfileProvider>,
      );
      // hold the lock: the deletion's queued purge waits behind it
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const holder = (navigator as unknown as { locks: { request: (n: string, cb: () => Promise<unknown>) => Promise<unknown> } }).locks.request(
        'gambit.mistakeLab.v1',
        async () => {
          await gate;
        },
      );
      deleteProbe!('g1'); // memory updated; the durable write + queued purge follow
      // while the purge is queued, the game is RE-IMPORTED durably (a backup
      // merge or an emergency import landing before the purge runs)
      await new Promise((r) => setTimeout(r, 30));
      const durable = JSON.parse(localStorage.getItem('gambit.profile') ?? '{}');
      // NOTE: the durable write may have already landed (no lock on it) —
      // re-add the game explicitly to model the re-import
      if (!(durable.games ?? []).some((g: { id: string }) => g.id === 'g1')) {
        durable.games = [...(durable.games ?? []), ...JSON.parse(localStorage.getItem('gambit.profile') ? '[]' : '[]')];
        durable.games = [
          ...(durable.games ?? []),
          { id: 'g1', date: 1, mode: 'ai', timeControl: { id: '10+0', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 }, playerColor: 'w', opponentName: 'Engine', opponentRating: 1200, result: 'win', reason: 'checkmate', moves: ['e4'], pgn: '1. e4', ratingBefore: 1200, ratingAfter: 1216 },
        ];
        localStorage.setItem('gambit.profile', JSON.stringify(durable));
      }
      release();
      await holder;
      await new Promise((r) => setTimeout(r, 30));
      // the re-imported LIVE game keeps its drills and progress
      const lab = loadLab();
      expect(lab.exercises).toHaveLength(1);
      expect(lab.exercises[0].id).toBe('g1:2');
    } finally {
      delete (navigator as unknown as { locks?: unknown }).locks;
    }
  });

it('deleting a game with NO lab drills never reports a lock failure (read-only pre-check)', async () => {
    uninstallFakeLocks(); // an unsupported browser
    localStorage.removeItem('gambit.mistakeLab.v1'); // the lab holds nothing of g1's
    render(
      <ProfileProvider>
        <Probe />
      </ProfileProvider>,
    );
    deleteProbe!('g1');
    await new Promise((r) => setTimeout(r, 80));
    const failures = getFailures().filter((f) => f.key === 'gambit.mistakeLab.v1');
    expect(failures).toHaveLength(0); // no pointless not-applied warning
    const durable = JSON.parse(localStorage.getItem('gambit.profile') ?? '{}');
    expect((durable.games ?? []).some((g: { id: string }) => g.id === 'g1')).toBe(false); // the deletion stands
  });


  it('a QUEUED locked purge re-checks and removes drills a concurrent restore wrote meanwhile', async () => {
    // the reviewer's exact interleaving, with the real mutex: the deletion's
    // purge QUEUES on the lock; a concurrent restore then writes drills for
    // the durably-deleted game; when the purge's locked body finally runs it
    // must re-check the durable profile and remove them
    const held = new Set<string>();
    const queues = new Map<string, (() => void)[]>();
    const drain = (name: string) => {
      const q = queues.get(name);
      if (q && q.length > 0) q.shift()!();
      else held.delete(name);
    };
    (navigator as unknown as { locks: unknown }).locks = {
      request: (name: string, cb: () => Promise<unknown>) =>
        new Promise((resolve, reject) => {
          const start = () => {
            held.add(name);
            Promise.resolve().then(cb).then(resolve, reject).finally(() => drain(name));
          };
          if (held.has(name)) queues.set(name, [...(queues.get(name) ?? []), start]);
          else start();
        }),
    };
    try {
      // the lab currently holds NOTHING of g1's (the pre-check would see empty)
      localStorage.removeItem('gambit.mistakeLab.v1');
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const holder = (navigator as unknown as { locks: { request: (n: string, cb: () => Promise<unknown>) => Promise<unknown> } }).locks.request(
        'gambit.mistakeLab.v1',
        async () => {
          await gate;
        },
      );
      render(
        <ProfileProvider>
          <Probe />
        </ProfileProvider>,
      );
      deleteProbe!('g1'); // the purge queues BEHIND the held lock
      // the concurrent restore writes drills for the durably-deleted game
      await new Promise((r) => setTimeout(r, 30));
      localStorage.setItem(
        'gambit.mistakeLab.v1',
        JSON.stringify({
          version: 1,
          gen: 9,
          exercises: [
            {
              id: 'g1:2',
              gameId: 'g1',
              opponent: 'Engine',
              playedAt: 1,
              ply: 2,
              fenBefore: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
              side: 'w',
              playedSan: 'Qh5',
              bestSan: 'Nf3',
              classification: 'blunder',
              cpl: 320,
              createdAt: 1,
              attempts: 2,
              solved: 1,
              lastPracticed: null,
              sr: { due: 5, interval: 3, reps: 2, ease: 2.6, lapses: 0, lastResult: 'good' },
            },
          ],
          session: null,
          lastHarvestAt: 2,
        }),
      );
      release();
      await holder;
      // the locked purge ran AFTER the restore's write: g1 is durably
      // deleted (the restore's profile section lacks it too) — drills leave
      await waitFor(() => {
        const lab = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
        expect((lab.exercises ?? []).some((x: { gameId: string }) => x.gameId === 'g1')).toBe(false);
      });
    } finally {
      delete (navigator as unknown as { locks?: unknown }).locks;
    }
  });

  it('a game whose deletion write FAILED keeps its drills (the durable list is not authoritative then)', async () => {
    render(
      <ProfileProvider>
        <Probe />
      </ProfileProvider>,
    );
    // fault ONLY the profile write after the deletion is requested
    const realSet = Storage.prototype.setItem;
    let failed = false;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.profile' && !failed) {
        failed = true;
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return realSet.call(this, key, value);
    };
    try {
      deleteProbe!('g1');
      await new Promise((r) => setTimeout(r, 80));
      // the durable profile still lists g1 (the write failed) and the lab
      // keeps its drills — absence was never claimed
      const durable = JSON.parse(localStorage.getItem('gambit.profile') ?? '{}');
      const lab = loadLab();
      expect((durable.games ?? []).some((g: { id: string }) => g.id === 'g1')).toBe(true);
      expect(lab.exercises).toHaveLength(1);
      expect((await saveLab(loadLab())).ok).toBe(true);
    } finally {
      Storage.prototype.setItem = realSet;
    }
  });
});

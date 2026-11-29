import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import MistakeLab from './MistakeLab';
import { SettingsProvider } from '../state/SettingsContext';
import { ProfileProvider } from '../state/ProfileContext';
import { ToastProvider } from '../components/Toast';
import type { GameRecord } from '../lib/types';
import { CLASSIFICATION_META, type GameReport } from '../lib/review';
import { installFakeLocks, uninstallFakeLocks } from '../test-support/webLocks';

/* The full harness the page expects (providers + router), against REAL
   localStorage — the lab store is verified-persisted data. */

const MOVES = ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#'];

function gameRecord(): GameRecord {
  return {
    id: 'g1',
    date: 1_800_000_000_000 - 86_400_000,
    mode: 'ai',
    timeControl: { id: 'rapid10', label: '10 min', category: 'Rapid', minutes: 10, increment: 0 },
    playerColor: 'w',
    opponentName: 'Engine',
    opponentRating: 1200,
    result: 'win',
    reason: 'checkmate',
    moves: MOVES,
    pgn: MOVES.join(' '),
    ratingBefore: 1200,
    ratingAfter: 1216,
  };
}

function fullCounts(): Record<string, number> {
  return Object.fromEntries(Object.keys(CLASSIFICATION_META).map((k) => [k, 0]));
}

function reviewReport(): GameReport {
  const reviews = MOVES.map((san, i) => ({
    san,
    color: (i % 2 === 0 ? 'w' : 'b') as 'w' | 'b',
    cpl: i === 2 ? 320 : 0,
    classification: (i === 2 ? 'blunder' : 'best') as never,
  }));
  const evals = Array.from({ length: MOVES.length + 1 }, (_, i) => ({ cp: 0, mateIn: null, bestSan: i === 2 ? 'Nf3' : null }));
  return { reviews, evals, accuracy: { w: 90, b: 85 }, counts: { w: fullCounts(), b: fullCounts() }, avgCpl: { w: 10, b: 20 } } as unknown as GameReport;
}

function seedProfile() {
  localStorage.setItem('gambit.profile', JSON.stringify({ games: [gameRecord()] }));
}

function harness() {
  return render(
    <ToastProvider>
      <SettingsProvider>
        <ProfileProvider>
          <MemoryRouter>
            <MistakeLab />
          </MemoryRouter>
        </ProfileProvider>
      </SettingsProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  installFakeLocks(); // the lab write path FAILS CLOSED without a Lock Manager
});

afterEach(() => {
  uninstallFakeLocks();
  cleanup();
});

describe('MistakeLab page', () => {
  it('an empty lab states honestly where exercises come from', async () => {
    harness();
    expect(screen.getByText(/Nothing in the lab yet/)).toBeTruthy();
    expect(screen.getByText('Exercises: 0')).toBeTruthy();
  });

  it('Sync harvests verified mistakes from the review cache and updates the stats', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    harness();
    fireEvent.click(screen.getByRole('button', { name: 'Sync from reviewed games' }));
    await waitFor(() => expect(screen.getByText(/Added 1 exercise from 1 reviewed game/)).toBeTruthy());
    expect(screen.getByText('Exercises: 1')).toBeTruthy();
    // the exercise table names the played move and the engine's answer
    expect(screen.getByText('Qh5')).toBeTruthy();
    expect(screen.getByText('Nf3')).toBeTruthy();
  });

  it('a full session: start, solve, the RESOLVED view, Continue, summary — persisted', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    harness();
    fireEvent.click(screen.getByRole('button', { name: 'Sync from reviewed games' }));
    await waitFor(() => expect(screen.getByText('Exercises: 1')).toBeTruthy()); // the sync is now async (locked write)
    fireEvent.click(screen.getByRole('button', { name: 'Start session (1)' }));
    await waitFor(() => expect(screen.getByText(/you played/)).toBeTruthy()); // the session start is now async (locked write)
    // the runner presents the REAL decision context
    expect(screen.getByText(/you played/)).toBeTruthy();
    expect(screen.getAllByText('Qh5').length).toBeGreaterThan(0);
    // solve it: g1 -> f3 is the engine's move (Nf3)
    const g1 = document.querySelector('[data-square="g1"]') as HTMLElement | null;
    const f3 = document.querySelector('[data-square="f3"]') as HTMLElement | null;
    expect(g1).toBeTruthy();
    expect(f3).toBeTruthy();
    if (!g1 || !f3) throw new Error('board squares missing');
    fireEvent.click(g1);
    fireEvent.click(f3);
    // the resolved exercise STAYS VISIBLE (outcome + correct move) — the
    // session does not silently jump to the summary
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    expect(screen.getByText('clean solve')).toBeTruthy();
    expect(screen.getByText(/The engine's move was/)).toBeTruthy();
    expect(screen.getAllByText('Nf3').length).toBeGreaterThan(0);
    // the outcome was recorded ATOMICALLY already (exactly one SR attempt)
    const mid = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(mid.exercises[0].attempts).toBe(1);
    expect(mid.exercises[0].solved).toBe(1);
    // Continue is a REAL handler: it clears the presentation only
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByText('Session complete')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
      expect(stored.session).toBeNull(); // the Finish write is now async (locked)
      expect(stored.exercises[0].attempts).toBe(1); // still exactly one — no duplicate SR update
      expect(stored.exercises[0].solved).toBe(1);
    });
  });

  it('an interrupted session resumes exactly where it stopped', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    // seed a lab store whose session already advanced past exercise 1 of 2
    const exercise = {
      id: 'g1:2',
      gameId: 'g1',
      opponent: 'Engine',
      playedAt: 1,
      ply: 2,
      fenBefore: new Chess('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2').fen(),
      side: 'w',
      playedSan: 'Qh5',
      bestSan: 'Nf3',
      classification: 'blunder',
      cpl: 320,
      createdAt: 1,
      attempts: 0,
      solved: 0,
      lastPracticed: null,
      sr: { due: 0, interval: 0, reps: 0, ease: 2.5, lapses: 0, lastResult: null },
    };
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9, fenBefore: exercise.fenBefore }],
        session: { queue: ['g1:2', 'g1:9'], index: 1, startedAt: 1, results: [{ id: 'g1:2', outcome: 'clean' }] },
        lastHarvestAt: 1,
      }),
    );
    harness();
    // the runner resumes at index 1 — "exercise 2 of 2", not a restart
    expect(screen.getByText(/Session · exercise 2 of 2/)).toBeTruthy();
    expect(screen.getByText(/1 clean so far/)).toBeTruthy();
  });

  it('REGRESSION: persisted attempt flags survive a reload (no fake clean solves)', async () => {
    // the session flags say this attempt ALREADY had a wrong guess —
    // solving now must record 'after-wrong', never a clean solve
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    const exercise = labExerciseFixture();
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise],
        session: {
          queue: ['g1:2'],
          index: 0,
          startedAt: 1,
          results: [],
          flags: { 'g1:2': { assisted: false, firstTry: false } },
        },
        lastHarvestAt: 1,
      }),
    );
    harness();
    const g1 = document.querySelector('[data-square="g1"]') as HTMLElement | null;
    const f3 = document.querySelector('[data-square="f3"]') as HTMLElement | null;
    fireEvent.click(g1 as HTMLElement);
    fireEvent.click(f3 as HTMLElement);
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    // 'after-wrong', NOT 'clean solve' — the persisted flag survived
    expect(screen.queryByText('clean solve')).toBeNull();
    expect(screen.getByText(/solved after retries/)).toBeTruthy();
    // the honest policy: an after-wrong solve resets the schedule ('again')
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.exercises[0].sr.lastResult).toBe('again');
    expect(stored.exercises[0].sr.interval).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByText('Session complete')).toBeTruthy());
  });

  it('the answer column is HIDDEN for queued exercises during a session', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    const exercise = labExerciseFixture();
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9 }],
        session: { queue: ['g1:2', 'g1:9'], index: 0, startedAt: 1, results: [], flags: {} },
        lastHarvestAt: 1,
      }),
    );
    harness();
    // both queued exercises show a masked answer while the session runs
    const masked = screen.getAllByText('—');
    expect(masked.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Engine moves are hidden/)).toBeTruthy();
  });

  it('REGRESSION: a persisted exercise with MALFORMED rendered fields renders safely (no crash)', async () => {
    // the table interpolates opponent and ply DIRECTLY (`vs {opponent} ·
    // move {floor(ply/2)+1}`) — an object opponent used to throw React's
    // "Objects are not valid as a React child". The load-time normalization
    // boundary must establish the invariants before anything renders
    const exercise = {
      ...labExerciseFixture(),
      opponent: { hacked: true } as unknown as string,
      ply: 'seven' as unknown as number,
    };
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({ version: 1, exercises: [exercise], session: null, lastHarvestAt: 1 }),
    );
    harness();
    expect(screen.getByText('Exercises: 1')).toBeTruthy(); // the exercise survived, page intact
    // normalized opponent ('' -> the '?' fallback) and ply (0 -> move 1)
    expect(screen.getByText(/vs \? · move 1\./)).toBeTruthy();
  });

  it('an INTERMEDIATE exercise resolves in place: Continue advances to the next exercise', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    const exercise = labExerciseFixture();
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9 }],
        session: { queue: ['g1:2', 'g1:9'], index: 0, startedAt: 1, results: [], flags: {} },
        lastHarvestAt: 1,
      }),
    );
    harness();
    expect(screen.getByText(/exercise 1 of 2/)).toBeTruthy();
    fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    expect(screen.getByText('clean solve')).toBeTruthy();
    // outcome recorded, cursor ALREADY advanced (atomic) — the exercise
    // counter behind the resolved view moved on
    const mid = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(mid.session.index).toBe(1);
    expect(mid.session.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    // the NEXT exercise mounts only after Continue — never a remount race
    await waitFor(() => expect(screen.getByText(/exercise 2 of 2/)).toBeTruthy());
    // no duplicate SR update happened across the transition
    const after = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(after.exercises.find((x: { id: string }) => x.id === 'g1:2').attempts).toBe(1);
  });

  it('the hint names the moving PIECE and its starting square, never the destination', async () => {
    const exercise = labExerciseFixture(); // best Nf3 from the e4/e5 position
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise],
        session: { queue: ['g1:2'], index: 0, startedAt: 1, results: [], flags: {} },
        lastHarvestAt: 1,
      }),
    );
    harness();
    fireEvent.click(screen.getByRole('button', { name: 'Hint' }));
    // (GameBoard also renders an aria-live region — match by text, not role)
    const hint = screen.getByText(/better move starts/).textContent ?? '';
    expect(hint).toContain('knight');
    expect(hint).toContain('g1'); // the FROM square — real information
    expect(hint).not.toContain('f3'); // the destination is NOT leaked
    expect(hint).not.toContain('Nf3');
  });

  it('a storage event from ANOTHER tab refreshes the page state (UI freshness)', async () => {
    const exercise = labExerciseFixture();
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({ version: 1, exercises: [exercise], session: null, lastHarvestAt: 1 }),
    );
    harness();
    expect(screen.getByText('Exercises: 1')).toBeTruthy();
    // "tab B" writes a second exercise directly to storage
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9 }],
        session: null,
        lastHarvestAt: 2,
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'gambit.mistakeLab.v1', storageArea: localStorage }));
    // the stale tab's UI picks up the newer durable state (async re-render)
    await waitFor(() => expect(screen.getByText('Exercises: 2')).toBeTruthy());
  });


  it('REGRESSION: a FAILED save never presents the answer as recorded (honest failure, retry allowed)', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    harness();
    fireEvent.click(screen.getByRole('button', { name: 'Sync from reviewed games' }));
    await waitFor(() => expect(screen.getByText('Exercises: 1')).toBeTruthy()); // the sync is now async (locked write)
    fireEvent.click(screen.getByRole('button', { name: 'Start session (1)' }));
    await waitFor(() => expect(screen.getByText(/you played/)).toBeTruthy()); // the session start is now async (locked write)
    // storage rejects the lab write
    const realSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.mistakeLab.v1') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return realSet.call(this, key, value);
    };
    try {
      fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
      fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
      await waitFor(() => expect(screen.getByText(/Could not save this result/)).toBeTruthy());
      // NO resolved view, NO recorded outcome — the answer is not faked
      expect(screen.queryByText('Resolved')).toBeNull();
    } finally {
      Storage.prototype.setItem = realSet;
    }
    // the runner allows ANOTHER attempt once storage recovers
    fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByText('Session complete')).toBeTruthy());
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.exercises[0].attempts).toBe(1); // exactly one durable outcome
  });

  it('REGRESSION: a STALE board (another tab advanced the session) grades NOTHING and refreshes', async () => {
    const exercise = labExerciseFixture();
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9 }],
        session: { queue: ['g1:2', 'g1:9'], index: 0, startedAt: 1, results: [], flags: {} },
        lastHarvestAt: 1,
      }),
    );
    harness();
    expect(screen.getByText(/exercise 1 of 2/)).toBeTruthy();
    // "another tab" resolves exercise 1 and advances the durable session —
    // WITHOUT this tab's storage event having fired yet
    const disk = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!);
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        ...disk,
        gen: disk.gen + 1,
        // the other tab's ATOMIC completion: cursor + result + the SR outcome
        session: { ...disk.session, index: 1, results: [{ id: 'g1:2', outcome: 'clean' }] },
        exercises: disk.exercises.map((x: { id: string; attempts?: number; solved?: number }) =>
          x.id === 'g1:2' ? { ...x, attempts: (x.attempts ?? 0) + 1, solved: (x.solved ?? 0) + 1 } : x,
        ),
      }),
    );
    // the stale board submits its answer for the NO-LONGER-CURRENT exercise
    fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
    // the guarded op refused to grade: no duplicate outcome, and the page
    // refreshed onto the session's real current exercise
    await waitFor(() => expect(screen.getByText(/exercise 2 of 2/)).toBeTruthy());
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.session.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]); // exactly the other tab's result
    expect(stored.exercises.find((x: { id: string }) => x.id === 'g1:2').attempts).toBe(1); // no double SR update
  });


  it('REGRESSION: a failed first write followed by a NO-OP retry presents NOTHING (no stale outcome)', async () => {
    seedProfile();
    localStorage.setItem('gambit.review.g1', JSON.stringify(reviewReport()));
    harness();
    fireEvent.click(screen.getByRole('button', { name: 'Sync from reviewed games' }));
    await waitFor(() => expect(screen.getByText('Exercises: 1')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Start session (1)' }));
    await waitFor(() => expect(screen.getByText(/you played/)).toBeTruthy());
    // the FIRST lab write fails; in the SAME instant, "another tab" completes
    // the exercise durably (its atomic outcome + cursor advance) — exactly
    // the interleaving the reviewer described
    const realSet = Storage.prototype.setItem;
    let failed = false;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'gambit.mistakeLab.v1' && !failed) {
        failed = true;
        const current = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!);
        realSet.call(
          this,
          key,
          JSON.stringify({
            ...current,
            gen: current.gen + 1,
            session: { ...current.session, index: 1, results: [{ id: 'g1:2', outcome: 'clean' }] },
            exercises: current.exercises.map((x: { id: string; attempts: number; solved: number }) =>
              x.id === 'g1:2' ? { ...x, attempts: 1, solved: 1 } : x,
            ),
          }),
        );
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return realSet.call(this, key, value);
    };
    try {
      fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
      fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
      // the mutation's retry is a NO-OP (another tab already completed it):
      // the stale captured outcome must NOT surface as this board's success —
      // the page refreshes to the durable truth (the summary), never to a
      // resolved view claimed by THIS board
      await waitFor(() => expect(screen.getByText('Session complete')).toBeTruthy());
      expect(screen.queryByText('Resolved')).toBeNull();
    } finally {
      Storage.prototype.setItem = realSet;
    }
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.exercises.find((x: { id: string }) => x.id === 'g1:2').attempts).toBe(1); // only the other tab's outcome
    expect(stored.session.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]);
  });


  it('REGRESSION: a NEW session (same exercise) remounts the board — the fresh identity grades', async () => {
    const exercise = labExerciseFixture();
    const seed = {
      version: 1,
      exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9 }],
      session: { queue: ['g1:2', 'g1:9'], index: 0, startedAt: 1, results: [], flags: {} },
      lastHarvestAt: 1,
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(seed));
    harness();
    // another tab ABANDONS this session and starts a NEW one containing the
    // same exercise (new session identity, same board position)
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({ ...seed, session: { ...seed.session, startedAt: 999_999, index: 0 } }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'gambit.mistakeLab.v1', storageArea: localStorage }));
    await new Promise((r) => setTimeout(r, 50)); // let React flush the REMOUNT (fresh identity + refs)
    // the runner REMOUNTED (fresh session identity): solving now grades INTO
    // the new session — the stale board is not dead, and not misfiled either
    fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.session.startedAt).toBe(999_999); // the NEW session
    expect(stored.session.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]);
  });

  it('REGRESSION: reconciled CONTENT remounts the board — the old answer no longer grades', async () => {
    const exercise = labExerciseFixture(); // best Nf3
    const seed = {
      version: 1,
      exercises: [exercise],
      session: { queue: ['g1:2'], index: 0, startedAt: 1, results: [], flags: {} },
      lastHarvestAt: 1,
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(seed));
    harness();
    // reconciliation replaces the verified answer under the same id
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        ...seed,
        exercises: [{ ...exercise, bestSan: 'Be2', fenBefore: exercise.fenBefore }],
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'gambit.mistakeLab.v1', storageArea: localStorage }));
    await new Promise((r) => setTimeout(r, 50)); // let React flush the REMOUNT (the reconciled exercise identity)
    // the OLD move no longer grades as correct against the reconciled content
    fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText(/is not it/)).toBeTruthy());
    expect(screen.queryByText('Resolved')).toBeNull(); // no solve was recorded against stale content
  });


  it('REGRESSION: a stale START cannot replace a session another tab just began', async () => {
    const exercise = labExerciseFixture();
    // this tab's view: NO session yet
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify({ version: 1, exercises: [exercise], session: null, lastHarvestAt: 1 }));
    harness();
    // another tab STARTS a session (durable) without this tab having refreshed
    const disk = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1')!);
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({ ...disk, gen: disk.gen + 1, session: { queue: ['g1:2'], index: 0, startedAt: 777_777, results: [], flags: {} } }),
    );
    // the stale tab presses ITS Start button
    fireEvent.click(screen.getByRole('button', { name: /Start session/ }));
    // the other tab's session SURVIVES untouched (same identity, nothing replaced)
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
      expect(stored.session?.startedAt).toBe(777_777); // the NEWER session stands
      expect(stored.session?.results).toEqual([]);
    });
    // and this tab's view refreshed INTO that live session
    await waitFor(() => expect(screen.getByText(/you played/)).toBeTruthy());
  });

  it('REGRESSION: a stale FINISH cannot clear a NEWER session (cross-tab)', async () => {
    const exercise = labExerciseFixture();
    const seed = {
      version: 1,
      exercises: [exercise, { ...exercise, id: 'g1:9', ply: 9 }],
      session: { queue: ['g1:2', 'g1:9'], index: 2, startedAt: 1, results: [{ id: 'g1:2', outcome: 'clean' }, { id: 'g1:9', outcome: 'assisted' }], flags: {} },
      lastHarvestAt: 1,
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(seed));
    harness();
    expect(screen.getByText('Session complete')).toBeTruthy(); // the stale summary view
    // another tab ABANDONS this completed session and starts a NEW one
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({ ...seed, session: { queue: ['g1:2'], index: 0, startedAt: 888_888, results: [], flags: {} } }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'gambit.mistakeLab.v1', storageArea: localStorage }));
    await new Promise((r) => setTimeout(r, 50)); // the page refreshes into the newer session's runner
    // the stale summary's Finish is GONE (the view refreshed) — but even a
    // click racing the refresh cannot clear the newer session (guard in lock)
    const finishButton = screen.queryByRole('button', { name: 'Finish' });
    if (finishButton) fireEvent.click(finishButton);
    await new Promise((r) => setTimeout(r, 40));
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.session?.startedAt).toBe(888_888); // the NEWER session SURVIVES
    expect(stored.session?.queue).toEqual(['g1:2']);
  });

  it('REGRESSION: a changed FEN with the SAME canonical answer remounts the board and grades on the new position', async () => {
    const exercise = labExerciseFixture(); // fenBefore = after e4 e5, best Nf3
    const seed = {
      version: 1,
      exercises: [exercise],
      session: { queue: ['g1:2'], index: 0, startedAt: 1, results: [], flags: {} },
      lastHarvestAt: 1,
    };
    localStorage.setItem('gambit.mistakeLab.v1', JSON.stringify(seed));
    harness();
    // reconciliation changed the POSITION (standard start) while the verified
    // answer stayed canonically Nf3 — same id, same session, same bestSan
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        ...seed,
        exercises: [{ ...exercise, fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' }],
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'gambit.mistakeLab.v1', storageArea: localStorage }));
    await new Promise((r) => setTimeout(r, 50)); // the remount (fenBefore is part of the identity)
    // solving on the NEW position works — the fresh identity accepted it
    fireEvent.click(document.querySelector('[data-square="g1"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="f3"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    const stored = JSON.parse(localStorage.getItem('gambit.mistakeLab.v1') ?? '{}');
    expect(stored.session.results).toEqual([{ id: 'g1:2', outcome: 'clean' }]);
  });

  it('a verified UNDERPROMOTION answer is playable (the piece follows the answer)', async () => {
    seedProfile();
    // a real promotion position: white pawn g7, kings apart; g8=N is legal
    const exercise = {
      id: 'gp:8',
      gameId: 'gp',
      opponent: 'Promo',
      playedAt: 1,
      ply: 8,
      fenBefore: '4k3/6P1/8/8/8/8/8/6K1 w - - 0 1',
      side: 'w' as const,
      playedSan: 'g8=Q+',
      bestSan: 'g8=N',
      classification: 'mistake' as const,
      cpl: 200,
      createdAt: 1,
      attempts: 0,
      solved: 0,
      lastPracticed: null,
      sr: { due: 0, interval: 0, reps: 0, ease: 2.5, lapses: 0, lastResult: null },
    };
    localStorage.setItem(
      'gambit.mistakeLab.v1',
      JSON.stringify({
        version: 1,
        exercises: [exercise],
        session: { queue: ['gp:8'], index: 0, startedAt: 1, results: [], flags: {} },
        lastHarvestAt: 1,
      }),
    );
    harness();
    fireEvent.click(document.querySelector('[data-square="g7"]') as HTMLElement);
    fireEvent.click(document.querySelector('[data-square="g8"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText('Resolved')).toBeTruthy());
    // the queen move would be WRONG here (g8=Q+ ≠ g8=N) — a clean solve
    // proves the runner entered the knight as the verified answer demands
    expect(screen.getByText('clean solve')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByText('Session complete')).toBeTruthy());
  });
});

function labExerciseFixture() {
  return {
    id: 'g1:2',
    gameId: 'g1',
    opponent: 'Engine',
    playedAt: 1,
    ply: 2,
    fenBefore: new Chess('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2').fen(),
    side: 'w' as const,
    playedSan: 'Qh5',
    bestSan: 'Nf3',
    classification: 'blunder' as const,
    cpl: 320,
    createdAt: 1,
    attempts: 0,
    solved: 0,
    lastPracticed: null,
    sr: { due: 0, interval: 0, reps: 0, ease: 2.5, lapses: 0, lastResult: null },
  };
}

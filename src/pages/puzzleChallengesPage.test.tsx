import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import PuzzleChallenges from './PuzzleChallenges';
import { ToastProvider } from '../components/Toast';
import { SettingsProvider } from '../state/SettingsContext';
import { ProfileProvider } from '../state/ProfileContext';
import { installFakeLocks, uninstallFakeLocks } from '../test-support/webLocks';
import { emptyChallengeState, loadChallenges, mutateChallenges, recordSubmission, type PuzzleChallengeState } from '../lib/puzzleChallenges';

/* The REAL challenge page: start a sprint, solve on the board, watch the
   honest timer end the session, and see the results summary + personal
   record. All durable writes go through the locked mutation path. */

beforeAll(() => {
  // jsdom has no layout: react-chessboard's piece-animation effect reads
  // square widths and throws without them — give it a stable measurement
  Element.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, width: 60, height: 60, top: 0, left: 0, right: 60, bottom: 60, toJSON: () => ({}) };
  } as unknown as typeof Element.prototype.getBoundingClientRect;
});

beforeEach(() => {
  localStorage.clear();
  installFakeLocks();
  // deterministic serving: the page's in-band shuffle picks the FIRST
  // (easiest) remaining puzzle, matching the test helper's expectation
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterAll(() => {
  // restore the original (jsdom-default) measurement for other suites
  Element.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) };
  } as unknown as typeof Element.prototype.getBoundingClientRect;
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallFakeLocks();
  cleanup();
});



function harness() {
  return render(
    <ToastProvider>
      <SettingsProvider>
        <ProfileProvider>
          <MemoryRouter>
            <PuzzleChallenges />
          </MemoryRouter>
        </ProfileProvider>
      </SettingsProvider>
    </ToastProvider>,
  );
}

function seeded(empty = emptyChallengeState()): PuzzleChallengeState {
  localStorage.setItem('gambit.puzzleChallenges.v1', JSON.stringify(empty));
  return empty;
}

async function startSprint60() {
  seeded();
  harness();
  fireEvent.click(screen.getAllByRole('button', { name: 'Start' })[0]); // sprint-60 card
  await waitFor(() => expect(screen.getByRole('timer')).toBeTruthy());
}

async function solveCurrent() {
  // the served puzzle's solution is discoverable from its own board: click
  // the from/to of the VERIFIED solution (the page grades exact SAN)
  const state = loadChallenges();
  const servedId = state.active!.puzzles.length; // the serving index
  void servedId;
  // The page derives the serving from the pool — find the puzzle whose
  // position is on the board by matching the rendered FEN through the
  // challenge state instead: the served puzzle is the FIRST of the
  // difficulty-ascending selection; its solution is known from the library.
  // Simplest deterministic approach: click the two squares of the puzzle
  // that the page is currently serving, looked up from the pool by
  // elimination of already-served ids.
  const served = new Set((state.active?.puzzles ?? []).map((p) => p.id));
  const { PUZZLES } = await import('../data/puzzles');
  const remaining = PUZZLES.filter((p) => !served.has(p.id)).sort((a, b) => a.difficulty - b.difficulty || a.id.localeCompare(b.id)); // EXACTLY the page’s serving order
  const target = remaining[0]; // the easiest remaining = the served one
  const game = new (await import('chess.js')).Chess(target.fen);
  const mv = game.move(target.solution);
  fireEvent.click(document.querySelector(`[data-square="${mv.from}"]`) as HTMLElement);
  fireEvent.click(document.querySelector(`[data-square="${mv.to}"]`) as HTMLElement);
  await waitFor(() => expect(screen.getByText(/correct!|not the solution/)).toBeTruthy());
  return { target, mv };
}

describe('PuzzleChallenges page (real flow, locked writes)', () => {
  it('starting a sprint shows the durable timer and the first puzzle', async () => {
    await startSprint60();
    expect(screen.getByText(/Time: /).textContent).toMatch(/Time: [01]:/); // ~60s remaining (ceil)
    expect(screen.getByText('Solved: 0')).toBeTruthy();
    // the active challenge is durable
    expect(loadChallenges().active).not.toBeNull();
  });

  it('a correct solve scores once; the NEXT puzzle is a different one', async () => {
    await startSprint60();
    const first = await solveCurrent();
    await waitFor(() => expect(screen.getByText('Solved: 1')).toBeTruthy());
    const afterFirst = loadChallenges();
    expect(afterFirst.active!.puzzles[0].id).toBe(first.target.id);
    expect(afterFirst.active!.puzzles[0].correct).toBe(true);
    // the next served puzzle is NOT the same one (dedupe)
    const next = await solveCurrent();
    expect(next.target.id).not.toBe(first.target.id);
  });

  it('an EXPIRED durable deadline ends the session honestly with the results summary', async () => {
    seeded();
    // seed an ACTIVE sprint whose deadline is already past
    localStorage.setItem(
      'gambit.puzzleChallenges.v1',
      JSON.stringify({
        ...emptyChallengeState(),
        gen: 1,
        active: {
          id: 'sprint-60:1:abc',
          mode: 'sprint-60',
          startedAt: Date.now() - 120_000,
          finishedAt: null,
          endReason: null,
          score: 0,
          bestStreak: 0,
          attempts: 0,
          puzzles: [{ id: 'pz-mate1-backrank', correct: true, attempts: 1, ms: 4_000, repeat: false }],
          livesLeft: null,
          deadline: Date.now() - 60_000,
        },
      }),
    );
    harness();
    // reconcile-on-load ends it; the summary shows the REAL recorded score
    await waitFor(() => expect(screen.getByText(/time ran out/)).toBeTruthy());
    // the score is rendered as <strong>1</strong> solved — assert the single
    // text node plus the store-level record below
    expect(screen.getByText(/solved · best streak/)).toBeTruthy();
    expect(screen.getByText('New personal best!')).toBeTruthy();
    const state = await waitFor(() => {
      const s = loadChallenges();
      expect(s.active).toBeNull(); // the durable store agrees (the expiry was persisted)
      return s;
    });
    expect(state.history[0].endReason).toBe('timer');
    // the personal record was refreshed from the real outcome
    expect(state.records.sprint['60']?.bestScore).toBe(1);
  });

  it('Survival: a wrong answer through the UI costs a life; the locked flow completes the game honestly', async () => {
    seeded();
    harness();
    fireEvent.click(screen.getAllByRole('button', { name: 'Start' })[3]); // the Survival card
    await waitFor(() => expect(screen.getByText(/Lives: ♥♥♥/)).toBeTruthy());
    // ONE wrong answer through the REAL UI: the board, the grading, the life
    const before = loadChallenges();
    const served = new Set((before.active?.puzzles ?? []).map((p) => p.id));
    const { PUZZLES } = await import('../data/puzzles');
    const remaining = PUZZLES.filter((p) => !served.has(p.id)).sort(
      (a, b) => a.difficulty - b.difficulty || a.id.localeCompare(b.id),
    );
    const target = remaining[0];
    const { Chess: CJS } = await import('chess.js');
    const game = new CJS(target.fen);
    const wrong = game.moves({ verbose: true }).find((m) => m.san !== target.solution) ?? game.moves({ verbose: true })[0];
    fireEvent.click(document.querySelector(`[data-square="${wrong.from}"]`) as HTMLElement);
    fireEvent.click(document.querySelector(`[data-square="${wrong.to}"]`) as HTMLElement);
    await waitFor(() => {
      const s = loadChallenges();
      expect(s.active?.livesLeft).toBe(2); // the UI submission consumed a life
    });
    expect(screen.getByText(/Lives: ♥♥/)).toBeTruthy();
    // the remaining wrong answers go through the SAME locked mutation the
    // page uses (the three-strikes semantics are covered at lib level too)
    for (let i = 0; i < 2; i += 1) {
      const r = await mutateChallenges((cur) => {
        const servingPuzzle = PUZZLES.find((p) => !(cur.active?.puzzles ?? []).some((x) => x.id === p.id));
          if (!servingPuzzle || !cur.active) return cur;
        return recordSubmission(cur, servingPuzzle.id, false, Date.now(), false);
      });
      expect(r.committed).toBe(true); // the locked mutation durably landed
    }
    // the direct store write is the CROSS-TAB case: the page refreshes from
    // the durable truth through its storage listener
    window.dispatchEvent(new StorageEvent('storage', { key: 'gambit.puzzleChallenges.v1', storageArea: localStorage }));
    await waitFor(() => expect(screen.getByText(/out of lives/)).toBeTruthy());
    expect(screen.queryByText(/Lives:/)).toBeNull(); // the challenge ended
    const state = loadChallenges();
    expect(state.active).toBeNull();
    expect(state.history[0]).toMatchObject({ mode: 'survival', endReason: 'game-over', score: 0 });
    expect(state.records.survival?.bestScore).toBe(0); // a real, unflattering best
  });
});


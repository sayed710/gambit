import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { Square } from 'chess.js';
import GameBoard from '../components/GameBoard';
import TrainTabs from '../components/TrainTabs';
import { usePageTitle } from '../hooks/usePageTitle';
import { useClickToMove } from '../hooks/useClickToMove';
import { playSound } from '../lib/sound';
import {
  loadChallenges,
  mutateChallenges,
  PUZZLE_CHALLENGES_KEY,
  nextServing,
  reconcileOnLoad,
  abandonChallenge,
  recordSubmission,
  servedIds,
  startChallenge,
  SURVIVAL_LIVES,
  type ChallengeMode,
  type ChallengeRecord,
  type PuzzleChallengeState,
  type Serving,
} from '../lib/puzzleChallenges';
import { promotionPieceFor } from '../lib/mistakeLab';
import { THEME_LABELS } from './Puzzles';

/* ============================================================
   Puzzle Challenges (Gambit 2.0 M3) — Puzzle Sprint (1/3/5 min)
   and Puzzle Survival (3 lives) over the VERIFIED curated library.

   Every durable change goes through mutateChallenges (Web Locks +
   generation, fail-closed). The sprint deadline is durable: a reload
   resumes with the genuinely remaining time and an already-expired
   clock ends the session honestly. Scores, streaks and records come
   only from real graded outcomes — nothing is invented.
   ============================================================ */

const MODE_LABELS: Record<ChallengeMode, string> = {
  'sprint-60': 'Sprint · 1 minute',
  'sprint-180': 'Sprint · 3 minutes',
  'sprint-300': 'Sprint · 5 minutes',
  survival: 'Survival · 3 lives',
};

function fmtClock(msLeft: number): string {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function OutcomeChip({ label }: { label: string }) {
  return <span className="conn-pill conn-live">{label}</span>;
}

/** The results summary for a finished challenge — every number is read
    from the real record. */
function ResultsSummary({ record, isRecord }: { record: ChallengeRecord; isRecord: boolean }) {
  const accuracy = record.attempts > 0 ? Math.round((record.score / record.attempts) * 100) : 0;
  const endLabel =
    record.endReason === 'timer'
      ? 'time ran out'
      : record.endReason === 'game-over'
        ? 'out of lives'
        : record.endReason === 'abandoned'
          ? 'ended early'
          : record.endReason === 'completed'
            ? 'completed'
            : 'finished';
  const repeats = record.puzzles.filter((p) => p.repeat).length;
  return (
    <div className="panel panel-pad">
      <div className="section-label">Results — {MODE_LABELS[record.mode]}</div>
      <p className="small" style={{ margin: '0.3rem 0 0.6rem' }}>
        {endLabel} · <strong>{record.score}</strong> solved · best streak <strong>{record.bestStreak}</strong> · accuracy{' '}
        <strong>{accuracy}%</strong> of {record.attempts} attempt{record.attempts === 1 ? '' : 's'}.
        {isRecord && <strong style={{ color: 'var(--gold-ink)' }}> New personal best!</strong>}
      </p>
      <div className="row wrap" style={{ gap: '0.4rem' }}>
        {record.puzzles.map((p, i) => (
          <OutcomeChip key={`${p.id}-${i}`} label={p.correct ? `✓ ${i + 1}` : `✗ ${i + 1}`} />
        ))}
      </div>
      {repeats > 0 && (
        <p className="small muted" style={{ margin: '0.5rem 0 0' }}>
          The verified pool was exhausted after {record.puzzles.length - repeats} puzzles — {repeats} served again (marked from a
          reshuffled pool; the library grows over time).
        </p>
      )}
      <button
        className="btn btn-gold mt-2"
        onClick={() => {
          window.location.hash = '#/challenges';
          window.location.reload();
        }}
      >
        Done
      </button>
    </div>
  );
}

/** One challenge board: present the served puzzle, grade the FIRST
    submission exactly, move on. */
function ChallengeBoard({
  serving,
  repeat,
  onGraded,
}: {
  serving: Serving;
  repeat: boolean;
  onGraded: (correct: boolean) => void;
}) {
  const puzzle = serving.validated.record;
  const [feedback, setFeedback] = useState<string | null>(null);
  const gradedRef = useRef(false);
  // the board mount is STABLE across the session's puzzles — the one-
  // submission guard resets when the served puzzle changes
  useEffect(() => {
    gradedRef.current = false;
    setFeedback(null);
  }, [puzzle.id]);

  const onMove = useCallback(
    (from: Square, to: Square): 'ok' | 'illegal' => {
      if (gradedRef.current) return 'ok'; // ONE submission per puzzle
      const probe = new Chess(puzzle.fen);
      const promo = promotionPieceFor(puzzle.solution);
      let move;
      try {
        move = probe.move({ from, to, promotion: promo });
      } catch {
        return 'illegal';
      }
      if (!move) return 'illegal';
      gradedRef.current = true;
      const correct = move.san === serving.validated.solutionSan;
      setFeedback(correct ? `${move.san} — correct!` : `${move.san} — not the solution (${serving.validated.solutionSan}).`);
      playSound(correct ? 'win' : 'click');
      onGraded(correct);
      return 'ok';
    },
    [puzzle, serving, onGraded],
  );

  const click = useClickToMove({ fen: puzzle.fen, movableColor: puzzle.sideToMove, tryMove: onMove });

  return (
    <div className="analysis-layout">
      <div>
        <GameBoard
          boardId={`challenge-${puzzle.id}`} // a fresh board identity per puzzle (the proven Puzzles.tsx pattern)
          fen={puzzle.fen}
          orientation={puzzle.sideToMove === 'w' ? 'white' : 'black'}
          movableColor={puzzle.sideToMove}
          onSquareClick={click.onSquareClick}
          selected={click.selected}
          legalTargets={click.legalTargets}
          onDrop={(from, to) => {
            const r = onMove(from, to);
            click.clear();
            return r === 'ok';
          }}
        />
        {feedback && (
          <p className="small mt-1" role="status">
            {feedback}
          </p>
        )}
        {repeat && (
          <p className="small muted mt-1">Pool exhausted — this verified puzzle is being served again (marked as a repeat).</p>
        )}
      </div>
      <aside className="panel panel-pad">
        <div className="section-label">The puzzle</div>
        <p className="small muted" style={{ margin: '0.3rem 0 0.6rem' }}>
          {THEME_LABELS[puzzle.theme]} · difficulty {puzzle.difficulty} (piece count) ·{' '}
          {puzzle.sideToMove === 'w' ? 'White' : 'Black'} to move.
        </p>
        <p className="small" style={{ margin: 0 }}>
          Find the winning move. One submission — a wrong move fails the puzzle (and costs a life in Survival).
        </p>
      </aside>
    </div>
  );
}

export default function PuzzleChallenges() {
  usePageTitle('Gambit — Puzzle Challenges');
  // the FIRST load reconciles too: an already-expired deadline ends the
  // session honestly and its summary is surfaced immediately
  const initial = useMemo(() => {
    const loaded = loadChallenges();
    const reconciled = reconcileOnLoad(loaded, Date.now());
    const finished =
      loaded.active && !reconciled.active ? reconciled.history.find((r) => r.id === loaded.active!.id) ?? null : null;
    return { reconciled, finished };
  }, []);
  const [state, setState] = useState<PuzzleChallengeState>(initial.reconciled);
  const [lastFinished, setLastFinished] = useState<ChallengeRecord | null>(initial.finished);
  // the initial reconciliation's expiry is PERSISTED through the locked
  // mutation path — the durable store must agree with the view
  const persistInitial = useRef(initial.finished !== null);
  useEffect(() => {
    if (persistInitial.current) {
      persistInitial.current = false;
      void mutateChallenges((s) => reconcileOnLoad(s, Date.now())).then((res) => {
        setState(res.state);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [lastServing, setLastServing] = useState<Serving | null>(null);
  const [now, setNow] = useState(Date.now());
  const busyRef = useRef(false);

  const active = state.active;

  const mutate = useCallback(async (op: (s: PuzzleChallengeState) => PuzzleChallengeState) => {
    const prev = loadChallenges();
    const res = await mutateChallenges(op);
    setState(res.state);
    // a commit that ENDED the active session surfaces its summary
    if (res.committed && prev.active && !res.state.active) {
      const finished = res.state.history.find((r) => r.id === prev.active!.id);
      if (finished) setLastFinished(finished);
    }
    return res;
  }, []);

  // serve the NEXT puzzle whenever the step changes (stable per step); the
  // LAST serving is kept rendered so the board never unmounts between
  // puzzles (react-chessboard measures on mount — a remount per puzzle is
  // janky in jsdom and pointless in the browser)
  const step = `${active?.id ?? 'x'}:${active?.puzzles.length ?? 0}`;
  useEffect(() => {
    if (!active) {
      return;
    }
    const next = nextServing(servedIds(active));
    if (next) setLastServing(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  // the clock: a durable deadline, honestly wall-clock
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [active]);

  // cross-tab UI freshness: when ANOTHER tab writes the challenge store
  // (a finish, a reset), this tab re-reads the durable truth
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea && e.storageArea !== localStorage) return;
      if (e.key === `gambit.${PUZZLE_CHALLENGES_KEY}` || e.key === null) {
        setState(reconcileOnLoad(loadChallenges(), Date.now()));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // expiry: the durable deadline decides — the tick only triggers the
  // (idempotent) reconcile
  useEffect(() => {
    if (!active || active.deadline === null) return;
    if (now >= active.deadline && !busyRef.current) {
      busyRef.current = true;
      void mutate((s) => reconcileOnLoad(s, Date.now())).finally(() => {
        busyRef.current = false;
      });
    }
  }, [now, active, mutate]);

  const submit = useCallback(
    (correct: boolean) => {
      if (!active || !lastServing) return;
      void mutate((s) => recordSubmission(s, lastServing.validated.record.id, correct, Date.now(), lastServing.repeat));
    },
    [active, lastServing, mutate],
  );

  const records = state.records;

  const modeCard = (mode: ChallengeMode, blurb: string) => {
    const isSprint = mode !== 'survival';
    const rec = isSprint ? records.sprint[mode.split('-')[1] as '60' | '180' | '300'] : records.survival;
    return (
      <div className="panel panel-pad" key={mode}>
        <div className="section-label">{MODE_LABELS[mode]}</div>
        <p className="small muted" style={{ margin: '0.3rem 0 0.6rem' }}>
          {blurb}
        </p>
        <p className="small" style={{ margin: '0 0 0.6rem' }}>
          Personal best: {rec ? `${rec.bestScore} solved · streak ${rec.bestStreak}` : '— none yet'}
        </p>
        <button
          className="btn btn-gold btn-sm"
          disabled={!!active}
          onClick={() => void mutate((s) => startChallenge(s, mode, Date.now()))}
        >
          Start
        </button>
      </div>
    );
  };

  return (
    <div className="page container">
      <TrainTabs current="/challenges" />
      <header className="page-head">
        <h1>Puzzle Challenges</h1>
        <p className="sub">
          Timed Sprints and Survival over the verified puzzle library — every position and solution machine-checked, every
          score real. Puzzles come easiest-first and never repeat until the pool is exhausted.
        </p>
      </header>

      {lastFinished && !active ? (
        <ResultsSummary record={lastFinished} isRecord={lastFinished.score > 0 && lastFinished.score === (recordsFor(state, lastFinished.mode)?.bestScore ?? -1)} />
      ) : active && lastServing ? (
        <div>
          <div className="row wrap mb-1" style={{ gap: '0.6rem', alignItems: 'center' }}>
            {active.mode === 'survival' ? (
              <span className="lbl small" aria-label={`${active.livesLeft} of ${SURVIVAL_LIVES} lives left`}>
                Lives: {'♥'.repeat(active.livesLeft ?? 0)}
                {'♡'.repeat(SURVIVAL_LIVES - (active.livesLeft ?? 0))}
              </span>
            ) : (
              <span
                className="lbl small"
                role="timer"
                aria-live="off"
                style={(active.deadline ?? 0) - now < 10_000 ? { color: 'var(--clay-ink)', fontWeight: 700 } : undefined}
              >
                Time: {fmtClock((active.deadline ?? 0) - now)}
              </span>
            )}
            <span className="lbl small">Solved: {active.puzzles.filter((p) => p.correct).length}</span>
            <span className="lbl small">Streak: {currentStreak(active)}</span>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void mutate((s) => abandonChallenge(s, Date.now()))}
            >
              End session
            </button>
          </div>
          <ChallengeBoard serving={lastServing} repeat={lastServing.repeat} onGraded={submit} />
        </div>
      ) : (
        <>
          <div className="grid-3 mb-3" style={{ display: 'grid', gap: '0.8rem', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
            {modeCard('sprint-60', 'Solve as many as you can in one minute. Puzzles come easiest-first.')}
            {modeCard('sprint-180', 'Three minutes — deeper pool, harder tail.')}
            {modeCard('sprint-300', 'Five minutes. The pool will exhaust — repeats are marked honestly.')}
            {modeCard('survival', 'Three lives. Every wrong answer costs one; how deep can you go?')}
          </div>
          {state.history.length > 0 && (
            <div className="panel panel-pad">
              <div className="section-label">Recent challenges</div>
              <table className="table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th>Score</th>
                    <th>Streak</th>
                    <th>Accuracy</th>
                    <th>Ended</th>
                  </tr>
                </thead>
                <tbody>
                  {state.history.slice(0, 8).map((r) => (
                    <tr key={r.id}>
                      <td className="small">{MODE_LABELS[r.mode]}</td>
                      <td className="small">{r.score}</td>
                      <td className="small">{r.bestStreak}</td>
                      <td className="small">{r.attempts > 0 ? `${Math.round((r.score / r.attempts) * 100)}%` : '—'}</td>
                      <td className="small muted">
                        {r.endReason === 'timer'
                          ? 'time out'
                          : r.endReason === 'game-over'
                            ? 'out of lives'
                            : r.endReason === 'abandoned'
                              ? 'abandoned'
                              : 'completed'}{' '}
                        · {new Date(r.finishedAt ?? r.startedAt).toLocaleDateString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {!active && !lastFinished && state.history.length === 0 && (
        <div className="empty-state">
          <p>
            No challenges yet — pick a mode above. Every puzzle comes from the verified library, scored only by real
            outcomes.
          </p>
        </div>
      )}
    </div>
  );
}

function currentStreak(active: ChallengeRecord): number {
  let streak = 0;
  for (let i = active.puzzles.length - 1; i >= 0; i -= 1) {
    if (!active.puzzles[i].correct) break;
    streak += 1;
  }
  return streak;
}

function recordsFor(state: PuzzleChallengeState, mode: ChallengeMode) {
  if (mode === 'survival') return state.records.survival;
  return state.records.sprint[mode.split('-')[1] as '60' | '180' | '300'];
}

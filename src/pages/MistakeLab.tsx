import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Chess, type Square } from 'chess.js';
import { usePageTitle } from '../hooks/usePageTitle';
import { useClickToMove } from '../hooks/useClickToMove';
import GameBoard from '../components/GameBoard';
import TrainTabs from '../components/TrainTabs';
import { CLASSIFICATION_META } from '../lib/review';
import { useProfile } from '../state/ProfileContext';
import { playSound } from '../lib/sound';
import {
  abandonSession,
  clearSession,
  completeCurrent,
  currentExercise,
  dueExercises,
  gradeLabMove,
  harvestAll,
  hintFor,
  labStats,
  loadLab,
  markFlags,
  MASTERED_INTERVAL_DAYS,
  mutateLab,
  promotionPieceFor,
  startSession,
  type LabExercise,
  type LabOutcome,
  type MistakeLabState,
  type MutateResult,
} from '../lib/mistakeLab';

/* ============================================================
   Mistake Lab (Gambit 2.0, milestone 1) — retry the critical
   decisions of YOUR games against the verdict the engine already
   gave them. Every exercise is a real, verified review outcome:
   position before the decision, the move you played, and the
   engine's best move. Spaced repetition schedules the retries;
   mastery is an interval, never a counter.
   ============================================================ */

function OutcomeChip({ outcome }: { outcome: LabOutcome }) {
  const label = outcome === 'clean' ? 'clean solve' : outcome === 'after-wrong' ? 'solved after retries' : 'assisted';
  return <span className="conn-pill conn-live">{label}</span>;
}

/** One lab exercise on the board: find the engine's best move. The
    persisted outcome + cursor advance happen ATOMICALLY on the correct
    move (one durable write); the RESOLVED presentation afterwards is
    page-level state — the runner hands off and the page keeps the resolved
    exercise on screen until Continue. */
function LabRunner({
  exercise,
  state,
  mutate,
  onResolved,
}: {
  exercise: LabExercise;
  state: MistakeLabState;
  mutate: (op: (lab: MistakeLabState) => MistakeLabState) => Promise<MutateResult>;
  onResolved: (exercise: LabExercise, outcome: LabOutcome) => void;
}) {
  const meta = CLASSIFICATION_META[exercise.classification];
  const [hint, setHint] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  // attempt-honesty flags start from the PERSISTED session flags: a reload
  // mid-exercise must not turn a bungled start into a clean solve
  const persistedFlags = state.session?.flags?.[exercise.id] ?? { assisted: false, firstTry: true };
  const assistedRef = useRef(persistedFlags.assisted);
  const firstTryRef = useRef(persistedFlags.firstTry);
  const resolvedRef = useRef(false);
  // the session identity + exercise content this board was mounted FOR — a
  // new session (same exercise id) or reconciled content is NOT this board's
  const mountedFor = useRef<{ startedAt: number; exercise: LabExercise }>({
    startedAt: state.session?.startedAt ?? -1,
    exercise,
  });

  // attempt-local refs stay MONOTONICALLY merged with the persisted truth:
  // another tab's hint (assisted) or wrong guess (firstTry=false) is adopted
  // the moment the durable state shows it — never un-learned locally
  useEffect(() => {
    const persisted = state.session?.flags?.[exercise.id];
    if (persisted) {
      assistedRef.current = persisted.assisted || assistedRef.current;
      firstTryRef.current = persisted.firstTry && firstTryRef.current;
    }
  }, [state, exercise.id]);

  const persistFlags = useCallback(() => {
    // through the cross-tab-safe path — rebased on the durable state, and
    // guarded by the FULL identity (session + current exercise + content):
    // a stale board's flags cannot leak into a session it was never mounted for
    void mutate((lab) => markFlags(lab, exercise.id, { assisted: assistedRef.current, firstTry: firstTryRef.current }, mountedFor.current));
  }, [exercise.id, mutate]);

  const settle = useCallback(() => {
      if (resolvedRef.current) return; // exactly once, even under rapid repeats
      resolvedRef.current = true; // INTENT — released again if the commit fails
      // THE guarded completion: the LIB verifies — inside the fresh-read
      // mutation — the session identity, the exercise identity AND its
      // content (a new session with the same id, or reconciled content,
      // grades NOTHING); the outcome derives from the FRESH persisted flags
      // merged with this attempt's local ones. `committed` is TRUE only
      // when THIS operation durably landed — never on a no-op retry.
      let derived: LabOutcome | null = null;
      void mutate((lab) => {
        derived = null; // each attempt owns its capture — a failed attempt's outcome never survives
        const fresh = lab.session?.flags?.[exercise.id] ?? { assisted: false, firstTry: true };
        const outcome: LabOutcome = fresh.assisted || assistedRef.current ? 'assisted' : fresh.firstTry && firstTryRef.current ? 'clean' : 'after-wrong';
        const next = completeCurrent(lab, outcome, Date.now(), mountedFor.current);
        if (next !== lab) derived = outcome; // the guard accepted and the completion applied
        return next;
      }).then((res) => {
        if (res.ok && res.committed && derived !== null) {
          const outcome: LabOutcome = derived;
          resolvedRef.current = true;
          onResolved(exercise, outcome);
          playSound(outcome === 'clean' ? 'win' : 'click');
          return;
        }
        resolvedRef.current = false; // this attempt did NOT commit — allow another
        if (!res.ok) {
          setFeedback(
            res.reason === 'lock-unavailable'
              ? 'This result was NOT saved — safe concurrent editing is unavailable in this browser, and your data is unchanged. Use a current browser to practice.'
              : 'Could not save this result — storage rejected the write. The storage banner has details; try again.',
          );
        } else {
          // committed===false: a no-op — the durable session moved on (or the
          // exercise changed) while this board was open; the page state was
          // already refreshed from the durable truth
          setFeedback('This session changed elsewhere — the board was refreshed to match.');
        }
      });
    },
    [exercise, mutate, onResolved],
  );

  const onMove = useCallback(
    (from: Square, to: Square): 'ok' | 'illegal' => {
      if (resolvedRef.current) return 'ok';
      const probe = new Chess(exercise.fenBefore);
      // promotions enter the VERIFIED piece (from the answer's SAN), so a
      // reviewed underpromotion is playable instead of impossible
      const promo = promotionPieceFor(exercise.bestSan);
      let move;
      try {
        move = probe.move({ from, to, promotion: promo });
      } catch {
        return 'illegal';
      }
      if (!move) return 'illegal';
      if (gradeLabMove(exercise, move.san) === 'wrong') {
        firstTryRef.current = false;
        persistFlags(); // a wrong guess survives a reload
        setFeedback(`${move.san} is not it — the position calls for something better. Try again.`);
        return 'illegal';
      }
      setFeedback(`Found it — ${move.san}.`);
      settle(); // the outcome derives from the FRESH persisted flags inside the guarded op
      return 'ok';
    },
    [exercise, settle, persistFlags],
  );

  const click = useClickToMove({ fen: exercise.fenBefore, movableColor: exercise.side, tryMove: onMove });

  return (
    <div className="analysis-layout">
      <div>
        <GameBoard
          boardId="lab-runner"
          fen={exercise.fenBefore}
          orientation={exercise.side === 'w' ? 'white' : 'black'}
          movableColor={exercise.side}
          onSquareClick={click.onSquareClick}
          selected={click.selected}
          legalTargets={click.legalTargets}
          onDrop={(from, to) => {
            const r = onMove(from, to);
            click.clear();
            return r === 'ok';
          }}
        />
        <div className="board-under">
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => {
              assistedRef.current = true;
              persistFlags();
              setHint((h) => !h);
            }}
          >
            {hint ? 'Hide hint' : 'Hint'}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => {
              if (!revealed) assistedRef.current = true;
              persistFlags();
              setRevealed((r) => !r);
            }}
          >
            {revealed ? 'Hide answer' : 'Reveal'}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => {
              // guarded: an OLDER tab's End cannot abandon a NEWER session
              void mutate((lab) => abandonSession(lab, Date.now(), { startedAt: mountedFor.current.startedAt }));
            }}
          >
            End session
          </button>
        </div>
        {hint && (
          <p className="small muted mt-1" role="status">
            {hintFor(exercise)}
          </p>
        )}
        {revealed && (
          <p className="small mt-1" style={{ color: 'var(--gold-ink)' }}>
            The engine's move: <strong>{exercise.bestSan}</strong>
          </p>
        )}
        {feedback && (
          <p className="small mt-1" role="status">
            {feedback}
          </p>
        )}
      </div>
      <aside className="panel panel-pad">
        <div className="section-label">The decision</div>
        <p className="small muted" style={{ margin: '0.3rem 0 0.6rem' }}>
          vs {exercise.opponent || 'unknown opponent'} · move {Math.floor(exercise.ply / 2) + 1}
          {exercise.side === 'w' ? '.' : '…'} you played{' '}
          <strong style={{ color: 'var(--clay-ink)' }}>{exercise.playedSan}</strong>
        </p>
        <span
          className="conn-pill"
          style={{ background: meta.color, color: '#fff', display: 'inline-block', marginBottom: '0.6rem' }}
        >
          {meta.label} · {exercise.cpl}cp lost
        </span>
        <p className="small muted" style={{ margin: 0 }}>
          Find a better move than {exercise.playedSan}. The exact engine move is the only accepted answer — near misses
          count as wrong until a verified equivalence check exists. Promotions are entered as the engine's verified
          piece.
        </p>
      </aside>
    </div>
  );
}

/** The RESOLVED presentation: the outcome was already recorded atomically —
    this view keeps the exercise visible (correct move, outcome, honest
    feedback) until Continue moves on. It holds no state that could
    double-record: Continue only clears page-level presentation state. */
function ResolvedView({
  exercise,
  outcome,
  onContinue,
}: {
  exercise: LabExercise;
  outcome: LabOutcome;
  onContinue: () => void;
}) {
  const meta = CLASSIFICATION_META[exercise.classification];
  const feedback =
    outcome === 'clean'
      ? 'Clean recall — the review interval grew. Only clean recalls build toward mastery.'
      : outcome === 'after-wrong'
        ? 'Solved after retries — the schedule resets to the start: an incorrect attempt is an honest lapse, never progress.'
        : 'Assisted solve — the schedule resets to the start: a hint or reveal gives real information, so it cannot count as recall.';
  return (
    <div className="analysis-layout">
      <div>
        <GameBoard
          boardId="lab-resolved"
          fen={exercise.fenBefore}
          orientation={exercise.side === 'w' ? 'white' : 'black'}
          movableColor={null}
        />
        <p className="small mt-1" role="status">
          {feedback}
        </p>
      </div>
      <aside className="panel panel-pad">
        <div className="section-label">Resolved</div>
        <div className="row" style={{ gap: '0.5rem', alignItems: 'center', margin: '0.4rem 0' }}>
          <OutcomeChip outcome={outcome} />
        </div>
        <p className="small" style={{ margin: '0.3rem 0' }}>
          The engine's move was <strong>{exercise.bestSan}</strong> — you played{' '}
          <strong style={{ color: 'var(--clay-ink)' }}>{exercise.playedSan}</strong>.
        </p>
        <p className="small muted" style={{ margin: '0.2rem 0 0.7rem' }}>
          {meta.label} · {exercise.cpl}cp lost vs {exercise.opponent || 'unknown opponent'}.
        </p>
        <button className="btn btn-gold" onClick={onContinue}>
          Continue
        </button>
      </aside>
    </div>
  );
}

export default function MistakeLab() {
  usePageTitle('Gambit — Mistake Lab');
  const { profile } = useProfile();
  const [state, setState] = useState<MistakeLabState>(() => loadLab());
  const [syncNote, setSyncNote] = useState<string | null>(null);
  // presentation-only: the exercise whose outcome was JUST recorded — it
  // stays on screen (correct move + outcome + feedback) until Continue.
  // The durable outcome + cursor advance already happened atomically, so
  // losing this state to a reload can never double-record anything.
  const [justResolved, setJustResolved] = useState<{ exercise: LabExercise; outcome: LabOutcome } | null>(null);

  // THE cross-tab-safe mutation path: every durable change is applied to a
  // freshly read state and saved through the generation check
  const mutate = useCallback(async (op: (lab: MistakeLabState) => MistakeLabState) => {
    const res = await mutateLab(op);
    setState(res.state);
    return res;
  }, []);

  useEffect(() => {
    // UI freshness for a stale tab: when ANOTHER tab writes the lab (a
    // deletion, a reset, fresher progress), re-read the durable state so
    // this tab's view — and its NEXT mutation — start from the truth.
    // (This complements the write-side generation check; listeners alone
    // are not what makes writes safe.)
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea && e.storageArea !== localStorage) return;
      if (e.key === 'gambit.mistakeLab.v1' || e.key === null) {
        setState(loadLab());
        setJustResolved(null); // another tab changed the world — never present stale results
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const stats = useMemo(() => labStats(state, Date.now()), [state]);
  const session = state.session;
  const exercise = useMemo(() => currentExercise(state), [state]);
  const sessionDone = !!session && session.index >= session.queue.length;
  const cleanCount = session?.results.filter((r) => r.outcome === 'clean').length ?? 0;
  const dueNowIds = useMemo(() => new Set(dueExercises(state, Date.now()).map((x) => x.id)), [state]);
  // answers of queued-but-unresolved exercises stay off the page during a session
  const hiddenAnswers = useMemo(
    () => new Set(session && !sessionDone ? session.queue.filter((id) => !session.results.some((r) => r.id === id)) : []),
    [session, sessionDone],
  );

  const sync = async () => {
    // the shared reconciliation contract over the FULL profile — applied to
    // a freshly read state through the cross-tab-safe path; the note is
    // built from the LAST applied attempt (retries overwrite the capture)
    let note: string | null = null;
    const res = await mutate((lab) => {
      const result = harvestAll(profile, lab, Date.now());
      if (result.gamesScanned === 0) {
        note = 'No reviewed games found — run a Review on a finished game first. The Lab only uses verified analysis.';
      } else {
        const rejected =
          result.gamesRejected > 0
            ? ` ${result.gamesRejected} game${result.gamesRejected === 1 ? ' was' : 's were'} skipped — the cached review could not be verified against the game record (re-run its Review).`
            : '';
        const reconcile: string[] = [];
        if (result.updated > 0) reconcile.push(`${result.updated} refreshed`);
        if (result.changed > 0) reconcile.push(`${result.changed} reset after answer changes`);
        if (result.removed > 0) reconcile.push(`${result.removed} removed`);
        note = `Added ${result.added} exercise${result.added === 1 ? '' : 's'} from ${result.gamesScanned} reviewed game${
          result.gamesScanned === 1 ? '' : 's'
        }${reconcile.length > 0 ? ` · reconciled: ${reconcile.join(', ')}` : ''}.${rejected}`;
      }
      return result.state;
    });
    // a failed write is reported HONESTLY — never as a successful sync
    if (!res.ok) setSyncNote('Could not save the sync — storage rejected the write. The storage banner has details.');
    else setSyncNote(note);
  };

  return (
    <div className="page container">
      <TrainTabs current="/lab" />
      <header className="page-head">
        <h1>Mistake Lab</h1>
        <p className="sub">
          Your games, your mistakes, scheduled until they are gone. Every exercise comes from a verified engine review
          of a game you actually played — nothing is invented.
        </p>
      </header>

      <div className="row wrap mb-2" style={{ gap: '0.6rem', alignItems: 'center' }}>
        <span className="lbl small">Exercises: {stats.total}</span>
        <span className="lbl small">Due now: {stats.due}</span>
        <span className="lbl small">Mastered: {stats.mastered}</span>
        <span className="lbl small">From {stats.sources} game{stats.sources === 1 ? '' : 's'}</span>
        <button className="btn btn-ghost btn-sm" onClick={sync}>
          Sync from reviewed games
        </button>
      </div>
      {syncNote && (
        <p className="small muted" role="status" style={{ margin: '0 0 0.8rem' }}>
          {syncNote}
        </p>
      )}

      {stats.total === 0 ? (
        <div className="empty-state">
          <p>
            Nothing in the lab yet. Finish a game, open its <strong>Review</strong>, and use{' '}
            <em>“Send mistakes to the Lab”</em> — or press <strong>Sync from reviewed games</strong> above. Only
            positions the engine actually flagged (with a verified best move) become exercises.
          </p>
        </div>
      ) : justResolved ? (
        // the RESOLVED presentation — outcome already durable; Continue only
        // clears this view (the cursor already advanced)
        <ResolvedView exercise={justResolved.exercise} outcome={justResolved.outcome} onContinue={() => setJustResolved(null)} />
      ) : session && !sessionDone && exercise ? (
        <div>
          <p className="small muted mb-1">
            Session · exercise {session.index + 1} of {session.queue.length} · {cleanCount} clean so far
          </p>
          <LabRunner
            key={`${exercise.id}:${state.session?.startedAt ?? 'x'}:${exercise.bestSan}:${exercise.fenBefore}`} // a NEW session, reconciled answer OR POSITION remounts the board (fresh identity + refs)
            exercise={exercise}
            state={state}
            mutate={mutate}
            onResolved={(ex, outcome) => setJustResolved({ exercise: ex, outcome })}
          />
        </div>
      ) : sessionDone && session ? (
        <div className="panel panel-pad">
          <div className="section-label">Session complete</div>
          <p className="small" style={{ margin: '0.3rem 0 0.6rem' }}>
            {session.results.length} exercise{session.results.length === 1 ? '' : 's'} — {cleanCount} clean,{' '}
            {session.results.length - cleanCount} needed help or retries. Clean recalls grew their intervals; the rest
            were scheduled back from the start.
          </p>
          <div className="row" style={{ gap: '0.5rem' }}>
            {session.results.map((r, i) => (
              <OutcomeChip key={`${r.id}-${i}`} outcome={r.outcome} />
            ))}
          </div>
          <button
            className="btn btn-gold mt-2"
            onClick={() => {
              // guarded: a stale summary's Finish cannot clear a NEWER session
              const startedAt = session?.startedAt;
              void mutate((lab) => clearSession(lab, { startedAt: startedAt ?? -1 }));
            }}
          >
            Finish
          </button>
        </div>
      ) : (
        <div className="panel panel-pad">
          {stats.due > 0 ? (
            <>
              <p className="small" style={{ margin: '0 0 0.6rem' }}>
                {stats.due} exercise{stats.due === 1 ? ' is' : 's are'} due. A session takes the next{' '}
                {Math.min(stats.due, 10)} and ends with a summary.
              </p>
              <button className="btn btn-gold" onClick={() => mutate((lab) => startSession(lab, Date.now()))}>
                Start session ({Math.min(stats.due, 10)})
              </button>
            </>
          ) : (
            <p className="small" style={{ margin: 0 }}>
              Nothing due right now — the schedule will bring exercises back as their intervals expire. That is the
              point: re-meeting a mistake just before you would forget it.
            </p>
          )}
        </div>
      )}

      {state.exercises.length > 0 && (
        <div className="panel panel-pad mt-3">
          <div className="section-label">All exercises</div>
          <table className="table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Decision</th>
                <th>Played</th>
                <th>Engine</th>
                <th>Class</th>
                <th>Attempts</th>
                <th>Schedule</th>
              </tr>
            </thead>
            <tbody>
              {[...state.exercises]
                .sort((a, b) => Number(dueNowIds.has(b.id)) - Number(dueNowIds.has(a.id)) || b.cpl - a.cpl)
                .map((x) => {
                  const meta = CLASSIFICATION_META[x.classification];
                  // during a session the answers of UNRESOLVED exercises are
                  // hidden — reading them here would fake a clean solve
                  const answerHidden = hiddenAnswers.has(x.id);
                  return (
                    <tr key={x.id}>
                      <td className="small">vs {x.opponent || '?'} · move {Math.floor(x.ply / 2) + 1}{x.side === 'w' ? '.' : '…'}</td>
                      <td className="mono small" style={{ color: 'var(--clay-ink)' }}>{x.playedSan}</td>
                      <td className="mono small">{answerHidden ? '—' : x.bestSan}</td>
                      <td className="small">{meta.label}</td>
                      <td className="small">{x.attempts}</td>
                      <td className="small muted">{x.sr.interval >= 1 ? `in ${Math.max(0, Math.ceil((x.sr.due - Date.now()) / 86_400_000))}d` : 'due now'}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
          <p className="small muted" style={{ margin: '0.5rem 0 0' }}>
            {hiddenAnswers.size > 0
              ? 'Engine moves are hidden while their exercises wait in the active session — reveal them through Hint/Reveal on the board, which marks the attempt assisted. '
              : ''}
            Mastered = the review interval reached {MASTERED_INTERVAL_DAYS}+ days AND the latest result was a clean
            recall. Hints, reveals and wrong answers schedule the exercise back from the start ('again') — they are
            recorded as attempts and can never build toward mastery.
          </p>
        </div>
      )}

      <p className="small muted mt-2">
        Looking for something broader? <Link to="/insights">Insights</Link> tracks where your mistakes come from.
      </p>
    </div>
  );
}

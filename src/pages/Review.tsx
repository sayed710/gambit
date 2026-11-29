import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Chess } from 'chess.js';
import type { Square } from 'chess.js';
import GameBoard from '../components/GameBoard';
import MoveList from '../components/MoveList';
import EvalBar from '../components/EvalBar';
import { useEngine } from '../lib/engine/useEngine';
import { START_FEN, FULL_DATE } from '../lib/chessUtils';
import { playSound } from '../lib/sound';
import { useToast } from '../components/Toast';
import { useProfile } from '../state/ProfileContext';
import { loadJSON, saveJSON } from '../lib/storage';
import { ChevronLeft, ChevronRight, XIcon } from '../components/Icons';
import type { GameReport, MoveClass, PlyEval } from '../lib/review';
import type { GameRecord } from '../lib/types';
import { evalToUnit } from '../lib/review';
import { runGameAnalysis, plyEvalFromEngineResult } from '../lib/reviewRunner';
import { criticalMoments, isReportCacheUsable, isReportComplete, refineGreatMoves, CLASSIFICATION_META, CLASSIFICATION_GLYPH, CRITICAL_CLASSES } from '../lib/review';
import { mutateLab, sendGameToLab } from '../lib/mistakeLab';
import { pressureCorrelation, timingStats } from '../lib/timeAnalytics';
import { buildCoachLessons, type CoachLesson } from '../lib/coachEngine';
import { contributeGameMotifs, motifAnalysisForReport } from '../lib/motifReview';
import { practiceStartFen, practiceEvalIndex } from '../lib/practiceDrill';
import { matchRepertoire } from '../lib/repertoireMatch';
import { addPracticeItem, loadPractice, savePractice } from '../lib/practiceQueue';
import { loadRepertoires } from '../lib/repertoireStore';
import { biggestSwings, materialSeries, phaseAccuracies } from '../lib/reviewInsights';
import { identifyOpening } from '../lib/openings';
import { useClickToMove } from '../hooks/useClickToMove';
import { sfSearch } from '../lib/engine/stockfish';
import type { EvalResult } from '../lib/engine/engine';

const ANALYSIS_DEPTH = 12;

export default function Review() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { profile } = useProfile();
  const engine = useEngine();

  const record = useMemo(() => profile.games.find((g) => g.id === id) ?? null, [profile.games, id]);

  const plies = useMemo(() => {
    if (!record) return [];
    // replay from the game's ACTUAL starting position — custom-start games
    // (Position Editor) are never silently treated as standard chess
    const game = new Chess(record.initialFen ?? undefined);
    const out: { san: string; from: Square; to: Square; color: 'w' | 'b'; fenAfter: string; isCapture: boolean; isCheck: boolean }[] = [];
    for (const san of record.moves) {
      try {
        const m = game.move(san);
        out.push({
          san: m.san,
          from: m.from,
          to: m.to,
          color: m.color,
          fenAfter: m.after,
          isCapture: m.isCapture(),
          isCheck: m.san.includes('+') || m.san.includes('#'),
        });
      } catch {
        break;
      }
    }
    return out;
  }, [record]);

  const { toast } = useToast();
  const [plyIndex, setPlyIndex] = useState(plies.length); // 0 = start
  const [report, setReport] = useState<GameReport | null>(null);
  const [analysis, setAnalysis] = useState<{ done: number; total: number } | null>(null);
  // ECO opening identification is defined from the standard start only — a
  // custom-start game has no opening book line, so report none rather than a
  // misattributed one
  const opening = useMemo(() => (record && !record.initialFen ? identifyOpening(record.moves) : null), [record]);
  const criticalPlys = useMemo(() => (report ? criticalMoments(report, 99).sort((a, b) => a - b) : []), [report]);
  const [analyzing, setAnalyzing] = useState(false);
  const runTokenRef = useRef(0); // increments per run; stale runs self-abort
  const [practice, setPractice] = useState<{ startPly: number } | null>(null);
  const [practiceFen, setPracticeFen] = useState<string | null>(null);
  const [practiceHistory, setPracticeHistory] = useState<{ san: string; fenAfter: string }[]>([]);
  const [practiceFeedback, setPracticeFeedback] = useState<string | null>(null);
  // mistake-drill session: a queue of the player's critical positions
  const [revealBest, setRevealBest] = useState(false);
  const [drillQueue, setDrillQueue] = useState<number[] | null>(null);
  const [drillIdx, setDrillIdx] = useState(0);
  const [drillFirstTry, setDrillFirstTry] = useState<boolean[]>([]);
  const [greatPass, setGreatPass] = useState(false);

  // fens before each ply (index 0 = the game's actual start position)
  const fens = useMemo(() => [record?.initialFen ?? START_FEN, ...plies.map((p) => p.fenAfter)], [record?.initialFen, plies]);

  // fold a report's confirmed motifs into the persistent training stats —
  // once per game (applyMotifAnalysis is the idempotence set). Used by BOTH
  // the fresh-analysis path and the cached-report path so pre-existing
  // caches and interrupted refinements backfill exactly once.
  const contributeMotifs = useCallback(
    (rep: GameReport) => {
      if (!record?.id) return;
      try {
        contributeGameMotifs(fens, rep, record.id, record.playerColor, Date.now());
      } catch {
        /* stats must never break the review */
      }
    },
    [fens, record?.id, record?.playerColor],
  );

  const runAnalysis = useCallback(async () => {
    if (plies.length === 0 || analyzing) return;
    // finished games are immutable, cache the report so revisits are instant.
    // The fast path trusts a cache only when it is SEMANTICALLY aligned with
    // this game (shared chess-backed verification — the same check the
    // Mistake Lab applies): a same-length but mismatched cache would be
    // rejected by the Lab on every send with no way to refresh — bypass it
    // and regenerate instead.
    const cached = loadJSON<GameReport | null>(`review.${record?.id}`, null);
    if (isReportCacheUsable(cached, plies.map((p) => p.san), record?.initialFen)) {
      setReport(cached);
      contributeMotifs(cached); // backfill caches saved before contributions existed (idempotent)
      return;
    }
    const token = ++runTokenRef.current; // stale runs (StrictMode remount, redo) self-abort
    const isStale = () => runTokenRef.current !== token;
    setAnalyzing(true);
    setReport(null);
    await runGameAnalysis(
      plies,
      fens,
      (fen, depth) => engine.evaluate(fen, depth),
      (res) =>
        plyEvalFromEngineResult({
          cp: res.cp >= 9000 ? 10_000 : res.cp <= -9000 ? -10_000 : res.cp,
          mateIn: res.mateIn,
          bestSan: res.bestSan,
        }),
      {
        isStale,
        onProgress: (done, total) => {
          if (isStale()) return;
          setAnalysis({ done, total });
        },
        onComplete: (rep) => {
          if (isStale()) return;
          // the completeness contract: EVERY position must carry a real
          // engine reading. A partially failed run would invent flattering
          // classifications for the unanalysed moves (cpl 0) — reporting it
          // would be a false success and would overwrite the cached report
          // with data the Mistake Lab can never harvest. The old cache
          // stays; the user is told to retry.
          if (!isReportComplete(rep)) {
            setAnalyzing(false);
            setReport(null);
            toast('The analysis did not complete for every position — nothing was saved. Please try again.');
            return;
          }
          setReport(rep);
          setAnalyzing(false);
          if (record?.id) saveJSON(`review.${record.id}`, rep);
          refineGreat(rep)
            .then((refined) => {
              if (isStale()) return;
              setGreatPass(true);
              setReport(refined);
              if (record?.id) saveJSON(`review.${record.id}`, refined);
              contributeMotifs(refined); // final classifications -> stats, once per game
            })
            .catch(() => {
              if (!isStale()) contributeMotifs(rep); // refinement failed: the base report is final
            });
        },
        // a stale run owns no UI state: the newest run (or unmount) does
        onAbort: () => {},
      },
      record?.initialFen, // custom-start games never classify against the standard book
    );
  }, [plies, fens, engine, analyzing, record?.id, record?.initialFen, contributeMotifs]);

  // second pass: mark Great moves (top choice with a much worse alternative)
  const refineGreat = useCallback(
    async (base: GameReport) => {
      const candidates = base.reviews
        .map((_, i) => ({ i, fen: fens[i] }))
        .filter(({ i }) => base.reviews[i].classification === 'best')
        .slice(0, 24); // bounded: keeps the pass fast
      if (candidates.length === 0) return base;
      const secondLines = new Map<number, { best: number | null; second: number | null }>();
      for (const { i, fen } of candidates) {
        try {
          const res = await sfSearch(fen, { depth: 10, movetime: 700, multipv: 2, fullStrength: true });
          if (res && res.lines.length >= 2) {
            secondLines.set(i, { best: res.lines[0].cp, second: res.lines[1].cp });
          }
        } catch {
          // line unavailable, this move simply stays 'best'
        }
      }
      return refineGreatMoves(base, secondLines);
    },
    [fens],
  );

  // run the game report automatically, like chess.com
  useEffect(() => {
    runAnalysis();
    return () => {
      runTokenRef.current++; // unmount cancels the in-flight run
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record?.id]);

  const current = plyIndex > 0 ? plies[plyIndex - 1] : null;
  const fen = current?.fenAfter ?? record?.initialFen ?? START_FEN;
  const shownGame = useMemo(() => {
    try {
      return new Chess(fen);
    } catch {
      return null;
    }
  }, [fen]);

  const lastMove = current ? { from: current.from, to: current.to } : null;
  const checkSquare = useMemo<Square | null>(() => {
    if (!shownGame?.isCheck()) return null;
    for (const row of shownGame.board())
      for (const sq of row) if (sq && sq.type === 'k' && sq.color === shownGame.turn()) return sq.square;
    return null;
  }, [shownGame]);

  // evaluation for the bar/panel: prefer the analysis, fall back to live evaluation
  const analysisEval = report?.evals[plyIndex] ?? null;
  const [liveEval, setLiveEval] = useState<EvalResult | null>(null);
  useEffect(() => {
    if (analysisEval) return; // the report covers this position
    let cancelled = false;
    engine
      .evaluate(fen, ANALYSIS_DEPTH)
      .then((res) => {
        if (!cancelled) setLiveEval(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fen, analysisEval, engine]);

  const evaluation: EvalResult | null = analysisEval
    ? {
        cp: analysisEval.cp,
        mateIn: analysisEval.mateIn !== null ? Math.ceil(Math.abs(analysisEval.mateIn) / 2) * (analysisEval.mateIn > 0 ? 1 : -1) : null,
        bestSan: analysisEval.bestSan,
        depth: ANALYSIS_DEPTH,
      }
    : liveEval;

  const step = useCallback(
    (delta: number) => {
      setPlyIndex((i) => Math.max(0, Math.min(plies.length, i + delta)));
    },
    [plies.length],
  );

  // ---- practice-from-mistake: replay the position against the engine's known bests ----
  const practiceActive = practice !== null && practiceFen !== null;
  const practiceGame = useMemo(() => {
    try {
      return new Chess(practiceFen ?? START_FEN);
    } catch {
      return new Chess(START_FEN);
    }
  }, [practiceFen]);

  const startPractice = useCallback(
    (plyArg?: number) => {
      const ply = plyArg ?? plyIndex;
      if (ply === 0 || !report) return;
      // the position BEFORE the critical move — the player replaces their
      // mistake, never answers the move that followed it.
      const startFen = practiceStartFen(fens, ply);
      if (!startFen) return;
      setPractice({ startPly: ply });
      setPracticeFen(startFen);
      setPracticeHistory([]);
      setPracticeFeedback(null);
    },
    [plyIndex, fens, report],
  );

  const startDrill = useCallback(() => {
    if (!report) return;
    const you = record?.playerColor ?? 'w';
    const queue = criticalPlys.filter((ply) => {
      const r = report.reviews[ply - 1];
      return r && r.color === you && CRITICAL_CLASSES.includes(r.classification);
    });
    if (queue.length === 0) {
      toast('No mistakes to drill — clean game.');
      return;
    }
    const trimmed = queue.slice(0, 6);
    const startFen = practiceStartFen(fens, trimmed[0]);
    if (!startFen) return;
    setDrillQueue(trimmed);
    setDrillIdx(0);
    setDrillFirstTry([]);
    setPractice({ startPly: trimmed[0] });
    setPracticeFen(startFen);
    setPracticeHistory([]);
    setPracticeFeedback(null);
  }, [report, record?.playerColor, criticalPlys, fens, toast]);

  const retryDrillPosition = useCallback(() => {
    if (!drillQueue) return;
    const ply = drillQueue[drillIdx];
    const startFen = practiceStartFen(fens, ply);
    if (!startFen) return;
    setPractice({ startPly: ply });
    setPracticeFen(startFen);
    setPracticeHistory([]);
    setPracticeFeedback(null);
    setRevealBest(false);
  }, [drillQueue, drillIdx, fens]);

  const nextDrillPosition = useCallback(() => {
    if (!drillQueue) return;
    if (drillIdx + 1 >= drillQueue.length) {
      exitPractice();
      setDrillQueue(null);
      toast('Drill complete.');
      return;
    }
    setDrillIdx((i) => i + 1);
    const ply = drillQueue[drillIdx + 1];
    const startFen = practiceStartFen(fens, ply);
    if (!startFen) return;
    setPractice({ startPly: ply });
    setPracticeFen(startFen);
    setPracticeHistory([]);
    setPracticeFeedback(null);
    setRevealBest(false);
  }, [drillQueue, drillIdx, fens, toast]);

  const exitPractice = useCallback(() => {
    setPractice(null);
    setPracticeFen(null);
    setPracticeHistory([]);
    setPracticeFeedback(null);
    setDrillQueue(null);
    setDrillIdx(0);
    setDrillFirstTry([]);
    setRevealBest(false);
  }, []);

  const onPracticeMove = useCallback(
    async (from: Square, to: Square, promotion?: string) => {
      if (!practice || !report) return false;
      const g = practiceGame;
      let m;
      try {
        m = g.move({ from, to, promotion: promotion ?? 'q' });
      } catch {
        return false;
      }
      const playedSan = m.san;
      const fenAfterPlayer = g.fen();
      const historyAfter = [...practiceHistory, { san: playedSan, fenAfter: fenAfterPlayer }];

      // grade against the engine eval of the position before the move;
      // practice starts at fens[startPly - 1], so eval index = startPly - 1 + moves played
      const before = report.evals[practiceEvalIndex(practice.startPly, practiceHistory.length)];
      const expected = before?.bestSan ?? null;
      const isFirstMove = practiceHistory.length === 0;
      if (drillQueue && isFirstMove) {
        setDrillFirstTry((arr) => [...arr, expected !== null && playedSan === expected]);
      }
      if (expected && playedSan === expected) {
        setPracticeFeedback('Best, that is exactly what Stockfish wanted.');
        playSound('promote');
      } else if (expected) {
        setPracticeFeedback(`Not the best, Stockfish preferred ${expected}.`);
        playSound('illegal');
      } else {
        setPracticeFeedback('Move played.');
      }

      setPracticeHistory(historyAfter);
      setPracticeFen(fenAfterPlayer);

      // engine replies with the known best from the resulting position (free, already analyzed)
      const after = report.evals[practiceEvalIndex(practice.startPly, practiceHistory.length + 1)];
      if (after?.bestSan && !g.isGameOver()) {
        try {
          const reply = g.move(after.bestSan);
          setPracticeHistory((h) => [...h, { san: reply.san, fenAfter: g.fen() }]);
          setPracticeFen(g.fen());
        } catch {
          // reply unavailable, practice stays on the player's move
        }
      }
      return true;
    },
    [practice, practiceGame, practiceHistory, report],
  );

  const practiceMovable: 'w' | 'b' | null = practiceActive ? practiceGame.turn() : null;
  const practiceClick = useClickToMove({
    fen: practiceFen ?? START_FEN,
    movableColor: practiceMovable,
    tryMove: (from, to) => {
      void onPracticeMove(from, to);
      return 'ok';
    },
  });
  const practiceDrop = useCallback(
    (from: Square, to: Square) => {
      void onPracticeMove(from, to);
      return true;
    },
    [onPracticeMove],
  );

  const jumpToCritical = useCallback(
    (dir: 1 | -1) => {
      if (criticalPlys.length === 0) return;
      const next = dir === 1 ? criticalPlys.find((p) => p >= plyIndex) : [...criticalPlys].reverse().find((p) => p < plyIndex - 1);
      setPlyIndex(dir === 1 ? (next ?? plies.length) : (next ?? 0) + 1);
    },
    [criticalPlys, plyIndex, plies.length],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable) return;
      if (e.key === 'ArrowLeft') step(-1);
      if (e.key === 'ArrowRight') step(1);
      if (e.key === 'Home') setPlyIndex(0);
      if (e.key === 'End') setPlyIndex(plies.length);
      if (e.key === '[') jumpToCritical(-1);
      if (e.key === ']') jumpToCritical(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [step, plies.length, jumpToCritical]);

  // ---- Phase 8: coach + practice + deviation, all from the real report ----
  const coachLessons = useMemo(() => {
    if (!report || !record) return [];
    const motifs = motifAnalysisForReport(fens, report, record.playerColor);
    const repertoireMatch = matchRepertoire(loadRepertoires(), record.playerColor, record.moves, record.initialFen);
    const pressure = pressureCorrelation(record, report);
    return buildCoachLessons({ record, report, motifs, repertoireMatch, pressure });
  }, [report, record, fens]);

  const repertoireDeviation = useMemo(() => {
    if (!record) return null;
    return matchRepertoire(loadRepertoires(), record.playerColor, record.moves, record.initialFen);
  }, [record]);

  const saveForLater = useCallback(
    (fen: string, kind: 'mistake' | 'missed-tactic' | 'repertoire', ply: number, expectedSan: string | null) => {
      if (!record) return;
      const list = loadPractice();
      const created = addPracticeItem(list, {
        kind,
        sourceGameId: record.id,
        ply,
        fen,
        side: record.playerColor,
        objective: expectedSan ? `Find ${expectedSan}` : 'Find the better move',
        expectedSan: expectedSan ?? undefined,
      });
      savePractice(list);
      toast(created ? 'Saved for later — see Training.' : 'Already saved.');
    },
    [record, toast],
  );

  if (!record) {
    return (
      <div className="page container">
        <div className="empty-state">
          <div className="glyph">♟</div>
          <h1 style={{ fontFamily: 'var(--serif)', fontSize: '2rem' }}>Game not found</h1>
          <p>This game is no longer in your local history, it may have been reset or played in another browser.</p>
          <Link className="btn btn-primary" to="/profile">
            Back to profile
          </Link>
        </div>
      </div>
    );
  }

  const resultBadge = record.result === 'win' ? 'Win' : record.result === 'loss' ? 'Loss' : 'Draw';
  const classificationIconHint = (ply: number) => {
    const r = report?.reviews[ply];
    if (!r) return '';
    return ` (${CLASSIFICATION_META[r.classification].label.toLowerCase()} now: ${r.san})`;
  };
  const orientation = record.playerColor === 'b' ? 'black' : 'white';
  const youAreWhite = record.playerColor === 'w';
  const acc = report?.accuracy;
  const youAcc = acc ? (youAreWhite ? acc.w : acc.b) : null;
  const oppAcc = acc ? (youAreWhite ? acc.b : acc.w) : null;
  const youLabel = youAreWhite ? 'White (you)' : 'Black (you)';
  const oppLabel = youAreWhite ? 'Black (engine)' : 'White (engine)';

  const currentReview = plyIndex > 0 ? report?.reviews[plyIndex - 1] ?? null : null;

  const progressPct = analysis ? Math.round((analysis.done / analysis.total) * 100) : 0;

  return (
    <div className="page container">
      <div className="page-head row between wrap" style={{ gap: '1rem' }}>
        <div>
          <h1>
            vs {record.opponentName}{' '}
            <span className={`badge ${record.result}`} style={{ verticalAlign: 'super', fontSize: '0.7rem' }}>
              {resultBadge}
            </span>
          </h1>
          <p className="sub">
            {FULL_DATE.format(record.date)} · {record.reason} · as {record.playerColor === 'w' ? 'White' : 'Black'} ·{' '}
            {record.timeControl.minutes > 0 ? `${record.timeControl.minutes}+${record.timeControl.increment}` : 'no clock'}
            {record.ratingAfter !== record.ratingBefore && (
              <>
                {' '}
                · rating {record.ratingBefore} → {record.ratingAfter} (
                {record.ratingAfter > record.ratingBefore ? '+' : ''}
                {record.ratingAfter - record.ratingBefore})
              </>
            )}
          </p>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate(-1)}>
          <XIcon /> Back
        </button>
      </div>

      <div className="review-layout">
        <div>
          <div className="row" style={{ alignItems: 'stretch', gap: '0.6rem' }}>
            {!practiceActive && <EvalBar evaluation={evaluation} thinking={analyzing} />}
            <div className="grow">
              {practiceActive ? (
                <GameBoard
                  boardId="practice"
                  fen={practiceFen ?? START_FEN}
                  orientation={orientation}
                  lastMove={practiceHistory.length > 0 ? null : null}
                  movableColor={practiceMovable}
                  onSquareClick={practiceClick.onSquareClick}
                  selected={practiceClick.selected}
                  legalTargets={practiceClick.legalTargets}
                  onDrop={practiceDrop}
                />
              ) : (
                <GameBoard
                  boardId="review"
                  fen={fen}
                  orientation={orientation}
                  lastMove={lastMove}
                  checkSquare={checkSquare}
                  movableColor={null}
                  squareBadge={
                    currentReview && plyIndex > 0 && plies[plyIndex - 1]
                      ? {
                          square: plies[plyIndex - 1].to,
                          text: CLASSIFICATION_GLYPH[currentReview.classification] || '•',
                          color: CLASSIFICATION_META[currentReview.classification].color,
                          title: `${CLASSIFICATION_META[currentReview.classification].label} — ${plies[plyIndex - 1].san}`,
                        }
                      : null
                  }
                />
              )}
            </div>
          </div>
          {!practiceActive && (
            <MoveNavBar
              plyIndex={plyIndex}
              total={plies.length}
              criticalTotal={criticalPlys.length}
              criticalIdx={criticalPlys.findIndex((p) => p >= plyIndex)}
              onStep={step}
              onJump={jumpToCritical}
              onStart={() => setPlyIndex(0)}
              onEnd={() => setPlyIndex(plies.length)}
            />
          )}
          {!practiceActive && currentReview && report && (
            <VerdictStrip
              plyIndex={plyIndex}
              review={currentReview}
              bestSan={report.evals[plyIndex - 1]?.bestSan ?? null}
              playerColor={record.playerColor}
            />
          )}
          {!practiceActive && currentReview && record && report && currentReview.color === record.playerColor && CRITICAL_CLASSES.includes(currentReview.classification) && (
            <div className="row mt-2" style={{ gap: '0.4rem', flexWrap: 'wrap' }}>
              <button className="btn btn-accent btn-sm" onClick={() => startPractice()}>
                Practice now
              </button>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  saveForLater(
                    fens[plyIndex - 1],
                    'mistake',
                    plyIndex,
                    report?.evals[plyIndex - 1]?.bestSan ?? null,
                  )
                }
              >
                Save for later
              </button>
            </div>
          )}
          {practiceActive && (
            <div className="status-banner mt-2" role="status" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
              <span>
                {drillQueue && (
                  <strong className="mono" style={{ marginRight: '0.6rem' }}>
                    {drillIdx + 1}/{drillQueue.length}
                  </strong>
                )}
                {drillQueue && drillFirstTry.length > 0 && (
                  <span className="small muted" style={{ marginRight: '0.5rem' }}>
                    first-try {drillFirstTry.filter(Boolean).length}/{drillFirstTry.length}
                  </span>
                )}
                {practiceFeedback ?? 'Your move, find the best continuation.'}
              </span>
              <span className="row" style={{ gap: '0.35rem', marginLeft: 'auto', flexWrap: 'wrap' }}>
                {drillQueue && (
                  <>
                    <button className="btn btn-ghost btn-sm" onClick={retryDrillPosition}>
                      Retry
                    </button>
                    {practiceFeedback && practiceFeedback.startsWith('Best') && (
                      <button className="btn btn-accent btn-sm" onClick={nextDrillPosition}>
                        {drillIdx + 1 >= drillQueue.length ? 'Finish' : 'Next position'}
                      </button>
                    )}
                  </>
                )}
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    const expected = report?.evals[practice.startPly]?.bestSan ?? null;
                    setRevealBest((v) => !v);
                    if (!revealBest && expected) {
                      setPracticeFeedback(`Stockfish preferred ${expected}.`);
                    }
                  }}
                >
                  {revealBest ? 'Hide best' : 'Show best'}
                </button>
                <button className="btn btn-ghost btn-sm" onClick={exitPractice}>
                  Exit
                </button>
              </span>
            </div>
          )}

          {report && (
            <EvalGraph
              evals={report.evals}
              reviews={report.reviews}
              plyIndex={plyIndex}
              onSelect={(i) => setPlyIndex(i)}
            />
          )}
          {analyzing && analysis && (
            <div className="analysis-progress mt-1" role="status">
              <span className="small muted">
                {analysis.done === 0 ? 'Waking the engine…' : `Analyzing game, ${progressPct}%`}
              </span>
              <div className="analysis-bar">
                <div className="analysis-bar-fill" style={{ transform: `scaleX(${progressPct / 100})` }} />
              </div>
            </div>
          )}
        </div>

        <aside className="col" style={{ gap: '0.9rem' }}>
          {coachLessons.length > 0 && (
            <div className="panel panel-pad">
              <div className="section-label">What to take from this game</div>
              <ol className="coach-list">
                {coachLessons.map((lesson: CoachLesson) => (
                  <li key={`${lesson.type}-${lesson.ply ?? 0}`} className="coach-lesson">
                    <span className="coach-title">{lesson.title}</span>
                    <span className="coach-evidence">{lesson.evidence}</span>
                    {lesson.action && (
                      <span className="coach-action">
                        {lesson.action.kind === 'jump' && lesson.ply !== undefined && (
                          <button className="btn btn-ghost btn-sm" onClick={() => setPlyIndex(lesson.ply!)}>
                            {lesson.action.label}
                          </button>
                        )}
                        {lesson.action.kind === 'practice' && lesson.ply !== undefined && (
                          <button
                            className="btn btn-accent btn-sm"
                            onClick={() => {
                              setPlyIndex(lesson.ply!);
                              startPractice(lesson.ply!); // explicit ply — setPlyIndex won't land in this closure
                            }}
                          >
                            {lesson.action.label}
                          </button>
                        )}
                        {lesson.action.kind === 'repertoire' && (
                          <Link className="btn btn-ghost btn-sm" to="/repertoire">
                            {lesson.action.label}
                          </Link>
                        )}
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {repertoireDeviation?.deviation && (
            <div className="panel panel-pad">
              <div className="section-label">Repertoire</div>
              {repertoireDeviation.deviation.who === 'user' ? (
                <>
                  <p className="small" style={{ margin: 0 }}>
                    Followed {repertoireDeviation.followedPlies} plies, then played{' '}
                    <strong>{repertoireDeviation.deviation.playedSan}</strong>
                    {repertoireDeviation.deviation.expectedSan && (
                      <>
                        {' '}
                        — your repertoire prefers <strong style={{ color: 'var(--gold-ink)' }}>{repertoireDeviation.deviation.expectedSan}</strong>.
                      </>
                    )}
                  </p>
                  <div className="row mt-1" style={{ gap: '0.4rem' }}>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => setPlyIndex(repertoireDeviation.deviation!.ply - 1)}
                    >
                      See the position
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() =>
                        saveForLater(
                          repertoireDeviation.deviation!.fen,
                          'repertoire',
                          repertoireDeviation.deviation!.ply,
                          repertoireDeviation.deviation!.expectedSan,
                        )
                      }
                    >
                      Save for training
                    </button>
                  </div>
                </>
              ) : (
                <p className="small" style={{ margin: 0 }}>
                  You followed your repertoire for {repertoireDeviation.followedPlies} plies — your opponent left the
                  book with <strong>{repertoireDeviation.deviation.playedSan}</strong>.
                </p>
              )}
            </div>
          )}
          <div className="panel panel-pad">
            <div className="section-label">
              Game report
              {opening && (
                <span className="opening-tag mono" title={`${opening.eco} — ${opening.name}`}>
                  {opening.eco} · {opening.name}
                </span>
              )}
            </div>
            {greatPass && (
              <p className="small muted mt-1" style={{ marginBottom: 0 }}>
                Great moves marked with a second MultiPV pass.
              </p>
            )}
            {!report ? (
              <div>
                <p className="small muted m-0">
                  {analyzing
                    ? 'Stockfish is walking through every move of the game. The full report appears here.'
                    : 'The report will appear here once the engine has analyzed the game.'}
                </p>
                {!analyzing && plies.length > 0 && (
                  <button className="btn btn-ghost btn-sm mt-1" onClick={() => void runAnalysis()}>
                    Retry analysis
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="report-accuracy">
                  <div className="report-side">
                    <span className="report-name">{youLabel}</span>
                    <span className="report-acc">{youAcc != null ? `${youAcc}%` : '—'}</span>
                  </div>
                  <div className="report-side right">
                    <span className="report-name">{oppLabel}</span>
                    <span className="report-acc">{oppAcc != null ? `${oppAcc}%` : '—'}</span>
                  </div>
                </div>
                <div className="report-classes report-classes-head" aria-hidden="true">
                  <span />
                  <span />
                  <span className="report-class-count head">You</span>
                  <span className="report-class-count head">Opp.</span>
                </div>
                <div className="report-classes">
                  {(Object.keys(CLASSIFICATION_META) as MoveClass[]).map((cls) => {
                    const meta = CLASSIFICATION_META[cls];
                    const wCount = report.counts[record.playerColor === 'w' ? 'w' : 'b'][cls];
                    const bCount = report.counts[record.playerColor === 'w' ? 'b' : 'w'][cls];
                    if (wCount === 0 && bCount === 0) return null;
                    return (
                      <div className="report-class-row" key={cls} title={meta.label}>
                        <span className="report-dot" style={{ background: meta.color }} />
                        <span className="report-class-label">{meta.label}</span>
                        <span className="report-class-count">{wCount}</span>
                        <span className="report-class-count">{bCount}</span>
                      </div>
                    );
                  })}
                </div>
                <p className="small muted mt-1" style={{ marginBottom: 0 }}>
                  Columns count your moves and the engine’s. Percentages come from average centipawn loss at depth{' '}
                  {ANALYSIS_DEPTH}.
                </p>
                <button className="btn btn-accent btn-sm mt-2" onClick={startDrill} disabled={!report || analyzing}>
                  Learn from your mistakes
                </button>
                <button
                  className="btn btn-ghost btn-sm mt-2"
                  onClick={async () => {
                    if (!report || !record) return;
                    // the SHARED reconciliation contract, scoped to this one
                    // game: refreshed reports update/remove stale exercises,
                    // unchanged decisions keep their SR progress, and an
                    // unverifiable report changes nothing. The counts come
                    // from the LAST applied attempt (retries overwrite them).
                    let counts = { added: 0, updated: 0, changed: 0, removed: 0, rejected: false, reason: undefined as string | undefined };
                    const res = await mutateLab((lab) => {
                      const r = sendGameToLab(lab, record, report, Date.now());
                      counts = { added: r.added, updated: r.updated, changed: r.changed, removed: r.removed, rejected: r.rejected, reason: r.reason };
                      return r.state;
                    });
                    if (!res.ok) {
                      toast('Could not save to the Lab — storage rejected the write. The storage banner has details.');
                      return;
                    }
                    if (counts.rejected) {
                      toast(
                        counts.reason === 'game-deleted'
                          ? 'This game is no longer in your library (it was deleted, or the profile was reset, in another tab) — nothing was sent.'
                          : 'This game’s cached review could not be verified against the game record — nothing was sent. Re-run the Review to refresh it.',
                      );
                      return;
                    }
                    const refresh = counts.updated + counts.changed + counts.removed;
                    toast(
                      counts.added > 0
                        ? `Sent ${counts.added} mistake${counts.added === 1 ? '' : 's'} to the Lab — Train → Mistake Lab.${
                            refresh > 0 ? ` Also reconciled: ${refresh} refreshed.` : ''
                          }`
                        : refresh > 0
                          ? `The Lab was reconciled with this review: ${refresh} exercise${refresh === 1 ? '' : 's'} updated, reset or removed to match the verified report.`
                          : 'Nothing new to send — this game’s review has no critical decisions with a verified best move (or they are already in the Lab).',
                    );
                  }}
                  disabled={!report || analyzing}
                >
                  Send mistakes to the Lab
                </button>
              </>
            )}
          </div>

          {report && fens.length > 1 && <InsightsPanel report={report} fens={fens} onJump={(ply) => setPlyIndex(ply)} />}
          {record.moveTimings && record.moveTimings.length > 0 && report && (
            <TimePanel record={record} report={report} onJump={(ply) => setPlyIndex(ply)} />
          )}

          <div className="panel panel-pad">
            <div className="section-label">
              Moves
              <span className="small muted">
                {plyIndex} / {plies.length}
              </span>
            </div>
            <MoveList
              plies={plies}
              startFen={record?.initialFen}
              currentPly={plyIndex - 1}
              onSelect={(i) => setPlyIndex(i + 1)}
              markers={report?.reviews.map((r) => r.classification)}
            />
            {currentReview && (
              <div className="small mt-1" style={{ marginBottom: 0 }}>
                <p style={{ marginBottom: '0.3rem' }}>
                  <span className="report-dot" style={{ background: CLASSIFICATION_META[currentReview.classification].color }} />{' '}
                  <strong>{CLASSIFICATION_META[currentReview.classification].label}</strong> — {currentReview.san}{' '}
                  {currentReview.classification === 'book'
                    ? 'follows a known opening line.'
                    : `costs ${(currentReview.cpl / 100).toFixed(2)} pawns of engine value.`}
                </p>
                {(() => {
                  const before = report?.evals[plyIndex - 1] ?? null;
                  if (!before?.bestSan || before.bestSan === currentReview.san) return null;
                  return (
                    <p style={{ margin: 0 }} className="muted">
                      Stronger was <strong className="mono">{before.bestSan}</strong>
                      {classificationIconHint(plyIndex - 1)}
                    </p>
                  );
                })()}
              </div>
            )}
            <div className="row between" style={{ gap: '0.4rem', marginTop: '0.4rem' }}>
              <button className="btn btn-accent btn-sm" onClick={() => startPractice()} disabled={plyIndex === 0 || plyIndex === plies.length}>
                Practice from here
              </button>
              <span className="small muted">learn from your mistakes</span>
            </div>
            <div className="nav-steps">
              <button className="icon-btn" onClick={() => setPlyIndex(0)} aria-label="Go to start" disabled={plyIndex === 0}>
                <ChevronLeft />
                <ChevronLeft style={{ marginLeft: '-0.6rem' }} />
              </button>
              <button
                className="icon-btn"
                onClick={() => jumpToCritical(-1)}
                aria-label="Previous mistake"
                title="Previous mistake ( [ )"
                disabled={criticalPlys.length === 0}
              >
                <ChevronLeft />
                <span className="report-dot" style={{ background: 'var(--bad)', width: 6, height: 6, marginLeft: -6 }} />
              </button>
              <button
                className="icon-btn"
                onClick={() => jumpToCritical(1)}
                aria-label="Next mistake"
                title="Next mistake ( ] )"
                disabled={criticalPlys.length === 0}
              >
                <span className="report-dot" style={{ background: 'var(--bad)', width: 6, height: 6, marginRight: -6 }} />
                <ChevronRight />
              </button>
              <button className="icon-btn" onClick={() => step(-1)} aria-label="Previous move" disabled={plyIndex === 0}>
                <ChevronLeft />
              </button>
              <input
                type="range"
                min={0}
                max={plies.length}
                value={plyIndex}
                onChange={(e) => setPlyIndex(Number(e.target.value))}
                aria-label="Move slider"
              />
              <button className="icon-btn" onClick={() => step(1)} aria-label="Next move" disabled={plyIndex === plies.length}>
                <ChevronRight />
              </button>
              <button
                className="icon-btn"
                onClick={() => setPlyIndex(plies.length)}
                aria-label="Go to end"
                disabled={plyIndex === plies.length}
              >
                <ChevronRight />
                <ChevronRight style={{ marginLeft: '-0.6rem' }} />
              </button>
            </div>
          </div>

          <div className="panel panel-pad">
            <div className="section-label">Position</div>
            <p className="small" style={{ lineHeight: 1.6 }}>
              {shownGame?.isCheckmate() ? (
                <>Checkmate — {shownGame.turn() === 'w' ? 'Black' : 'White'} delivered the final blow.</>
              ) : evaluation?.mateIn != null ? (
                <>
                  Stockfish sees <strong>mate in {Math.abs(evaluation.mateIn)}</strong> for{' '}
                  {evaluation.cp > 0 ? 'White' : 'Black'}.
                </>
              ) : evaluation ? (
                <>
                  Stockfish view: {evaluation.cp > 0 ? 'White' : evaluation.cp < 0 ? 'Black' : 'either side'} is better by{' '}
                  <strong className="mono">{(Math.abs(evaluation.cp) / 100).toFixed(1)}</strong>
                  {evaluation.bestSan && (
                    <>
                      {' '}
                      — its move here: <strong className="mono">{evaluation.bestSan}</strong>.
                    </>
                  )}
                  {current && (
                    <>
                      {' '}
                      Played: <strong className="mono">{current.san}</strong>.
                    </>
                  )}
                </>
              ) : (
                <>Scanning this position…</>
              )}
            </p>
            <p className="small muted mt-1">← → to step through moves. The graph below the board shows the whole game.</p>
          </div>
        </aside>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Eval graph, white advantage area chart with classification markers */
/* ------------------------------------------------------------------ */

function EvalGraph({
  evals,
  reviews,
  plyIndex,
  onSelect,
}: {
  evals: (PlyEval | null)[];
  reviews: { classification: MoveClass; color: 'w' | 'b' }[];
  plyIndex: number;
  onSelect: (ply: number) => void;
}) {
  const points = evals.map((e) => (e ? evalToUnit(e.cp) : 0.5));
  const w = 600;
  const h = 84;

  const path = useMemo(() => {
    const n = points.length;
    if (n < 2) return null;
    const step = w / (n - 1);
    const coords = points.map((p, i) => `${i * step},${(1 - p) * h}`);
    return { line: `M${coords.join(' L')}`, area: `M0,${h} L${coords.join(' L')} L${w},${h} Z`, step };
  }, [points]);

  const handleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    onSelect(Math.round(frac * (points.length - 1)));
  };

  return (
    <div className="eval-graph" role="img" aria-label="Evaluation graph of the whole game. Click a point to jump there.">
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" onClick={handleClick}>
        {path && <path d={path.area} fill="var(--board-light)" />}
        {path && <path d={path.line} fill="none" stroke="var(--accent)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
        {reviews.map((r, i) => {
          const step = w / (points.length - 1);
          const x = (i + 1) * step;
          const y = (1 - points[i + 1]) * h;
          // restrained markers: mistakes/blunders/inaccuracies/misses stand out,
          // brilliant/great get a smaller quiet positive dot, ordinary moves none
          const positive = r.classification === 'brilliant' || r.classification === 'great';
          if (
            r.classification === 'best' ||
            r.classification === 'excellent' ||
            r.classification === 'good' ||
            r.classification === 'book'
          ) {
            return null;
          }
          return (
            <circle
              key={i}
              cx={x}
              cy={y}
              r={positive ? 2.5 : 4}
              fill={CLASSIFICATION_META[r.classification].color}
              opacity={positive ? 0.8 : 1}
              stroke="var(--surface)"
              strokeWidth={1}
            />
          );
        })}
        {plyIndex > 0 && points[plyIndex] !== undefined && (
          <circle
            cx={(plyIndex / Math.max(1, points.length - 1)) * w}
            cy={(1 - points[plyIndex]) * h}
            r={5}
            fill="none"
            stroke="var(--ice)"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
        )}
        {points.length > 1 && (
          <line
            x1={(plyIndex / (points.length - 1)) * w}
            x2={(plyIndex / (points.length - 1)) * w}
            y1={0}
            y2={h}
            stroke="var(--accent)"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
}

function InsightsPanel({
  report,
  fens,
  onJump,
}: {
  report: GameReport;
  fens: string[];
  onJump: (ply: number) => void;
}) {
  const phases = useMemo(() => phaseAccuracies(report, fens), [report, fens]);
  const swings = useMemo(() => biggestSwings(report, 3), [report]);
  const material = useMemo(() => materialSeries(fens), [fens]);
  const maxPly = fens.length;

  // sparkline points for the material balance (white - black, clamped)
  const w = 100;
  const h = 34;
  const clamp = (v: number) => Math.max(-12, Math.min(12, v));
  const pts = material
    .map((v, i) => `${(i / Math.max(1, maxPly - 1)) * w},${h / 2 - (clamp(v) / 12) * (h / 2 - 2)}`)
    .join(' ');

  return (
    <div className="panel panel-pad">
      <div className="section-label">Insights</div>
      <div className="phase-row">
        {(['opening', 'middlegame', 'endgame'] as const).map((p) => (
          <div key={p} className="phase-cell">
            <div className="v">{phases[p] !== null ? `${phases[p]}%` : '—'}</div>
            <div className="k">{p}</div>
          </div>
        ))}
      </div>
      <p className="small muted mt-1" style={{ marginBottom: 0 }}>
        Phase heuristic: opening is moves 1–10; endgame when non-king material ≤ 14 points or after move 40.
      </p>
      <div className="mt-2">
        <div className="lbl small muted mb-1">Material balance (white − black)</div>
        <svg viewBox={`0 0 ${w} ${h}`} className="material-graph" aria-hidden="true">
          <line x1="0" y1={h / 2} x2={w} y2={h / 2} stroke="var(--border-strong)" strokeWidth="0.5" />
          <polyline points={pts} fill="none" stroke="var(--ice)" strokeWidth="1.4" />
        </svg>
      </div>
      <div className="mt-2">
        <div className="lbl small muted mb-1">Largest evaluation swings</div>
        <div className="col" style={{ gap: '0.25rem' }}>
          {swings.map((sw) => (
            <button key={sw.ply} className="swing-row" onClick={() => onJump(sw.ply)}>
              <span className="mono">move {Math.ceil(sw.ply / 2)}</span>
              <span className="swing-delta">{(sw.delta / 100).toFixed(1)} pawns</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}


/* ---------- board-adjacent review chrome ---------- */

const VERDICT_COPY: Record<MoveClass, string> = {
  brilliant: 'A sacrifice — and the engine’s first choice.',
  great: 'The only move that keeps the advantage.',
  best: 'Matches the engine’s first line.',
  excellent: 'Practically as strong as the best move.',
  good: 'Solid — nothing to correct.',
  book: 'Known theory; carries no accuracy signal.',
  inaccuracy: 'A small slip that lets some of the advantage go.',
  mistake: 'A clear error — the position gets worse.',
  miss: 'Missed the chance to press a winning position.',
  blunder: 'A serious error that changes the evaluation.',
};

function VerdictStrip({
  plyIndex,
  review,
  bestSan,
  playerColor,
}: {
  plyIndex: number;
  review: { san: string; color: 'w' | 'b'; cpl: number; classification: MoveClass };
  bestSan: string | null;
  playerColor: 'w' | 'b';
}) {
  const meta = CLASSIFICATION_META[review.classification];
  const glyph = CLASSIFICATION_GLYPH[review.classification];
  const moveNumber = Math.ceil(plyIndex / 2);
  const dots = review.color === 'b' ? '…' : '.';
  const whose = review.color === playerColor ? 'you' : 'opponent';
  const meaningfulLoss = review.cpl >= 30 && review.classification !== 'book';
  const showBest = bestSan && bestSan !== review.san && review.classification !== 'book';

  return (
    <div className="verdict-strip" role="status" aria-label={`Move ${moveNumber}${dots === '…' ? '…' : '.'} ${review.san}: ${meta.label}`}>
      <span className="verdict-move mono">
        {moveNumber}
        {dots} {review.san}
      </span>
      <span className="verdict-class" style={{ color: meta.color }}>
        <span className="verdict-glyph" aria-hidden="true">
          {glyph}
        </span>
        {meta.label}
        <span className="verdict-whose"> · {whose}</span>
      </span>
      <span className="verdict-facts">
        {meaningfulLoss && (
          <span className="verdict-loss mono">
            −{(review.cpl / 100).toFixed(1)}
          </span>
        )}
        {showBest && (
          <span className="verdict-best mono">
            best: {bestSan}
          </span>
        )}
      </span>
      <span className="verdict-copy">{VERDICT_COPY[review.classification]}</span>
    </div>
  );
}

function MoveNavBar({
  plyIndex,
  total,
  criticalTotal,
  criticalIdx,
  onStep,
  onJump,
  onStart,
  onEnd,
}: {
  plyIndex: number;
  total: number;
  criticalTotal: number;
  criticalIdx: number;
  onStep: (delta: number) => void;
  onJump: (dir: 1 | -1) => void;
  onStart: () => void;
  onEnd: () => void;
}) {
  const critNow = criticalTotal === 0 ? null : criticalIdx === -1 ? null : criticalIdx + 1;
  return (
    <div className="move-navbar" role="navigation" aria-label="Move navigation">
      <div className="move-navbar-group">
        <button className="icon-btn" onClick={onStart} disabled={plyIndex === 0} aria-label="Go to start" title="Start (Home)">
          |◄
        </button>
        <button className="icon-btn" onClick={() => onStep(-1)} disabled={plyIndex === 0} aria-label="Previous move" title="Previous (←)">
          ◄
        </button>
      </div>
      <span className="move-position mono" aria-live="polite">
        {plyIndex} / {total}
      </span>
      <div className="move-navbar-group">
        <button className="icon-btn" onClick={() => onStep(1)} disabled={plyIndex >= total} aria-label="Next move" title="Next (→)">
          ►
        </button>
        <button className="icon-btn" onClick={onEnd} disabled={plyIndex >= total} aria-label="Go to end" title="End (End)">
          ►|
        </button>
      </div>
      <span className="move-navbar-sep" aria-hidden="true" />
      <div className="move-navbar-group">
        <button
          className="icon-btn"
          onClick={() => onJump(-1)}
          disabled={criticalTotal === 0}
          aria-label="Previous critical move"
          title="Previous critical ([)"
        >
          ◄!
        </button>
        <span className="move-critical small muted" aria-live="polite">
          {criticalTotal === 0 ? 'no critical' : critNow === null ? `${criticalTotal} critical` : `${critNow} / ${criticalTotal}`}
        </span>
        <button
          className="icon-btn"
          onClick={() => onJump(1)}
          disabled={criticalTotal === 0}
          aria-label="Next critical move"
          title="Next critical (])"
        >
          !►
        </button>
      </div>
    </div>
  );
}


function TimePanel({
  record,
  report,
  onJump,
}: {
  record: GameRecord;
  report: GameReport;
  onJump: (ply: number) => void;
}) {
  const stats = useMemo(() => timingStats(record), [record]);
  const correlation = useMemo(() => pressureCorrelation(record, report), [record, report]);
  if (!stats) return null;

  const maxThink = Math.max(...stats.playerTimings.map((t) => t.thinkMs), 1);
  const threshold = stats.pressureThresholdMs;
  const w = 100;

  return (
    <div className="panel panel-pad">
      <div className="section-label">Move time</div>
      <div className="rep-stats" style={{ maxWidth: 'none' }}>
        <div>
          <div className="v">{(stats.avgThinkMs / 1000).toFixed(1)}s</div>
          <div className="k">avg</div>
        </div>
        <div>
          <div className="v">{Math.round((stats.slowest?.thinkMs ?? 0) / 1000)}s</div>
          <div className="k">slowest</div>
        </div>
        <div>
          <div className="v">{stats.underPressure}</div>
          <div className="k">in pressure</div>
        </div>
      </div>
      <div className="mt-2" role="img" aria-label="Think time per move. Taller bars are slower moves. Bars at or below the pressure line are marked.">
        <div className="time-graph">
          {stats.playerTimings.map((t) => (
            <button
              key={t.ply}
              type="button"
              className={`time-bar${t.clockBeforeMs !== null && threshold > 0 && t.clockBeforeMs <= threshold ? ' pressured' : ''}`}
              style={{ height: `${Math.max(6, (t.thinkMs / maxThink) * 100)}%` }}
              onClick={() => onJump(t.ply)}
              title={`Move ${Math.ceil(t.ply / 2)}: ${(t.thinkMs / 1000).toFixed(1)}s${t.clockBeforeMs !== null ? `, clock ${(t.clockBeforeMs / 1000).toFixed(0)}s` : ''}`}
              aria-label={`Move ${Math.ceil(t.ply / 2)}: ${(t.thinkMs / 1000).toFixed(1)} seconds`}
            />
          ))}
        </div>
        <div className="time-axis small muted">
          {stats.avgThinkOpeningMs !== null && stats.avgThinkMiddlegameMs !== null && (
            <span>
              opening {(stats.avgThinkOpeningMs / 1000).toFixed(1)}s · middlegame{' '}
              {(stats.avgThinkMiddlegameMs / 1000).toFixed(1)}s
            </span>
          )}
        </div>
      </div>
      {correlation.criticalTotal > 0 && correlation.sampleAdequate && (
        <p className="small muted mt-1" style={{ marginBottom: 0 }}>
          {correlation.criticalUnderPressure} of your {correlation.criticalTotal} critical mistakes were played under
          time pressure (below {(threshold / 1000).toFixed(0)}s remaining).
        </p>
      )}
      <p className="small muted mt-1" style={{ marginBottom: 0 }}>
        Think time = your clock from move entitlement to commit, at 15% of the initial clock or 20 s (whichever is
        higher) a move counts as time-pressured.
      </p>
      <div style={{ display: 'none' }}>{w}</div>
    </div>
  );
}

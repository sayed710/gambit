import { Suspense, lazy } from 'react';
import { Route, Routes } from 'react-router-dom';
import Layout from './components/Layout';
import { KnightMark } from './components/Icons';
import { useUnsavedUnloadGuard } from './lib/persistStatus';
import Home from './pages/Home';
import Play from './pages/Play';
import Online from './pages/Online';

const Puzzles = lazy(() => import('./pages/Puzzles'));
const PuzzleChallenges = lazy(() => import('./pages/PuzzleChallenges'));
const Editor = lazy(() => import('./pages/Editor'));
const Studies = lazy(() => import('./pages/Studies').then((m) => ({ default: m.Studies })));
const StudyDetail = lazy(() => import('./pages/Studies').then((m) => ({ default: m.StudyDetail })));
const RepertoireList = lazy(() => import('./pages/Repertoire').then((m) => ({ default: m.RepertoireList })));
const Coordinates = lazy(() => import('./pages/Coordinates'));
const Training = lazy(() => import('./pages/Training'));
const Insights = lazy(() => import('./pages/Insights'));
const Endgames = lazy(() => import('./pages/Endgames').then((m) => ({ default: m.Endgames })));
const EndgameDrill = lazy(() => import('./pages/Endgames').then((m) => ({ default: m.EndgameDrill })));
const Library = lazy(() => import('./pages/Library'));
const RepertoireDetail = lazy(() => import('./pages/Repertoire').then((m) => ({ default: m.RepertoireDetail })));
const Analysis = lazy(() => import('./pages/Analysis'));
const Profile = lazy(() => import('./pages/Profile'));
const Review = lazy(() => import('./pages/Review'));
const Blindfold = lazy(() => import('./pages/Blindfold'));
const MistakeLab = lazy(() => import('./pages/MistakeLab'));
const Guide = lazy(() => import('./pages/Guide'));

export default function App() {
  // App-level unload guard: finished games that never persisted keep warning
  // across SPA navigation (the game screen unmounts; the session store does not).
  // The compatibility gate lives one level up (AppGate) — it must decide
  // BEFORE these routes (and their providers) ever mount.
  useUnsavedUnloadGuard();
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="/play" element={<Play />} />
        <Route path="/online" element={<Online />} />
        <Route path="/online/join" element={<Online />} />
        <Route path="/online/live" element={<Online />} />
        <Route
          path="/analysis"
          element={
            <Suspense fallback={<PageLoading label="Loading analysis board…" />}>
              <Analysis />
            </Suspense>
          }
        />
        <Route
          path="/editor"
          element={
            <Suspense fallback={<PageLoading label="Loading editor…" />}>
              <Editor />
            </Suspense>
          }
        />
        <Route
          path="/studies"
          element={
            <Suspense fallback={<PageLoading label="Loading studies…" />}>
              <Studies />
            </Suspense>
          }
        />
        <Route
          path="/studies/:id"
          element={
            <Suspense fallback={<PageLoading label="Loading study…" />}>
              <StudyDetail />
            </Suspense>
          }
        />
        <Route
          path="/insights"
          element={
            <Suspense fallback={<PageLoading label="Loading insights…" />}>
              <Insights />
            </Suspense>
          }
        />
        <Route
          path="/training"
          element={
            <Suspense fallback={<PageLoading label="Loading today’s training…" />}>
              <Training />
            </Suspense>
          }
        />
        <Route
          path="/lab"
          element={
            <Suspense fallback={<PageLoading label="Loading the Mistake Lab…" />}>
              <MistakeLab />
            </Suspense>
          }
        />
        <Route
          path="/repertoire"
          element={
            <Suspense fallback={<PageLoading label="Loading repertoire…" />}>
              <RepertoireList />
            </Suspense>
          }
        />
        <Route
          path="/repertoire/:id"
          element={
            <Suspense fallback={<PageLoading label="Loading repertoire…" />}>
              <RepertoireDetail />
            </Suspense>
          }
        />
        <Route
          path="/library"
          element={
            <Suspense fallback={<PageLoading label="Loading library…" />}>
              <Library />
            </Suspense>
          }
        />
        <Route
          path="/endgames"
          element={
            <Suspense fallback={<PageLoading label="Loading Endgame Academy…" />}>
              <Endgames />
            </Suspense>
          }
        />
        <Route
          path="/endgames/:id"
          element={
            <Suspense fallback={<PageLoading label="Loading drill…" />}>
              <EndgameDrill />
            </Suspense>
          }
        />
        <Route
          path="/coordinates"
          element={
            <Suspense fallback={<PageLoading label="Loading trainer…" />}>
              <Coordinates />
            </Suspense>
          }
        />
        <Route
          path="/blindfold"
          element={
            <Suspense fallback={<PageLoading label="Loading blindfold training…" />}>
              <Blindfold />
            </Suspense>
          }
        />
        <Route
          path="/puzzles"
          element={
            <Suspense fallback={<PageLoading label="Loading puzzles…" />}>
              <Puzzles />
            </Suspense>
          }
        />
        <Route
          path="/challenges"
          element={
            <Suspense fallback={<PageLoading label="Loading challenges…" />}>
              <PuzzleChallenges />
            </Suspense>
          }
        />
        <Route
          path="/profile"
          element={
            <Suspense fallback={<PageLoading label="Loading profile…" />}>
              <Profile />
            </Suspense>
          }
        />
        <Route
          path="/review/:id"
          element={
            <Suspense fallback={<PageLoading label="Loading game…" />}>
              <Review />
            </Suspense>
          }
        />
        <Route
          path="/guide"
          element={
            <Suspense fallback={<PageLoading label="Loading the guide…" />}>
              <Guide />
            </Suspense>
          }
        />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}

function PageLoading({ label }: { label: string }) {
  return (
    <div className="page container" aria-busy="true">
      <div className="empty-state">
        <div className="skeleton" style={{ width: 180, height: 20, margin: '0 auto 1rem' }} />
        <p>{label}</p>
      </div>
    </div>
  );
}

function NotFound() {
  return (
    <div className="page container">
      <div className="empty-state">
        <div className="glyph">
          <KnightMark />
        </div>
        <h1 style={{ fontFamily: 'var(--serif)', fontSize: '2rem' }}>Nothing here</h1>
        <p>This page doesn’t exist — perhaps the knight took a wrong turn.</p>
        <a className="btn btn-primary" href="#/play">
          Back to the board
        </a>
      </div>
    </div>
  );
}

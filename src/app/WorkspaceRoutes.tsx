import { lazy, Suspense, useCallback, useState, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { addSearchHistoryEntry } from '../features/search/search-history';
import { LibraryView } from '../components/library/LibraryView';
import { ReaderView } from '../components/reader/ReaderView';
import { SettingsView } from '../components/settings/SettingsView';
import { InformationPage } from '../components/settings/InformationPage';
import { PlannedFeaturePage } from '../components/common/PlannedFeaturePage';
import { SeriesView } from '../components/series/SeriesView';
import { ApplicationShell } from './ApplicationShell';
import { PRIVACY_PATH, TERMS_PATH, WELCOME_PATH } from './legal';
import { getShelfPath, isShelfId } from '../features/library/shelf-path';
import { PrivateSessionProvider } from '../features/private-mode/PrivateSessionProvider';

const PrivateModePage = lazy(() => import('../components/private-mode/PrivateModePage'));

function ShelfRoute() {
  const { shelfId } = useParams();
  const { pathname, search, hash, state } = useLocation();
  if (!isShelfId(shelfId)) return <Navigate to="/" replace />;
  const canonicalPath = getShelfPath(shelfId);
  if (pathname !== canonicalPath) return <Navigate to={{ pathname: canonicalPath, search, hash }} state={state} replace />;
  return <LibraryView key={shelfId} shelfId={shelfId} />;
}

export default function WorkspaceRoutes({ welcomeDialog }: { welcomeDialog?: ReactElement }) {
  const [libraryReady, setLibraryReady] = useState(false);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const markLibraryReady = useCallback(() => setLibraryReady(true), []);
  const recordSearch = useCallback((query: string) => {
    setSearchHistory((prev) => addSearchHistoryEntry(prev, query));
  }, []);
  const libraryBlocked = Boolean(welcomeDialog);
  const library = <LibraryView onReady={libraryBlocked ? markLibraryReady : undefined} />;
  return (
    <PrivateSessionProvider>
      <Routes>
        <Route path="/read/:bookId" element={<ReaderView />} />
        <Route
          element={
            <ApplicationShell
              blocked={libraryBlocked}
              searchHistory={searchHistory}
              onRecordSearch={recordSearch}
            />
          }
        >
          <Route path="/" element={library} />
          <Route path={WELCOME_PATH} element={library} />
          <Route path="/shelves/:shelfId" element={<ShelfRoute />} />
          <Route path="/settings" element={<SettingsView />} />
          <Route path="/series" element={<SeriesView />} />
          <Route path="/series/:seriesId" element={<SeriesView />} />
          <Route path="/private-mode" element={
            <Suspense fallback={<p role="status">Opening Private Mode…</p>}><PrivateModePage /></Suspense>
          } />
          <Route path="/stats" element={<PlannedFeaturePage title="Stats" />} />
          <Route path="/about" element={<InformationPage kind="about" />} />
          <Route path={PRIVACY_PATH} element={<InformationPage kind="privacy" />} />
          <Route path={TERMS_PATH} element={<InformationPage kind="terms" />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      {libraryReady && welcomeDialog}
    </PrivateSessionProvider>
  );
}

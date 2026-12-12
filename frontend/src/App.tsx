import type { Space } from '@simplearchitecture/shared';
import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes } from 'react-router';
import { onSessionEnded } from './api';
import { ConnectedAppsPage } from './agents/ConnectedAppsPage';
import { ConsentPage } from './agents/ConsentPage';
import { MeContext, useAuth, useMe } from './auth';
import { PageLoadError } from './ErrorBoundary';
import { Shell } from './Shell';
import { NoAccessPage } from './routes/NoAccessPage';
import { NotFoundPage } from './routes/NotFoundPage';
import { SignedOutPage } from './routes/SignedOutPage';
import { UnavailablePage } from './routes/UnavailablePage';
import { ModelsPage } from './viewing/ModelsPage';

// Pages that load only when opened, so the first visit downloads less: the explorer (React
// Flow, the layout) when a model is opened, and the Admin and Help pages. A page that fails to
// load is caught by the Shell's error boundary, whose Try again then reloads the app (React
// keeps a failed load, so only a reload fetches the page again).
function loadPage(load: () => Promise<ComponentType>) {
  return lazy(async () => {
    try {
      return { default: await load() };
    } catch (error) {
      throw new PageLoadError(error);
    }
  });
}

const ExplorerPage = loadPage(async () => (await import('./viewing/ExplorerPage')).ExplorerPage);
const PropertiesPage = loadPage(
  async () => (await import('./admin/PropertiesPage')).PropertiesPage,
);
const DatabasePage = loadPage(async () => (await import('./admin/DatabasePage')).DatabasePage);
const BrandingPage = loadPage(async () => (await import('./admin/BrandingPage')).BrandingPage);
const ConnectedAppsAdminPage = loadPage(
  async () => (await import('./admin/ConnectedAppsAdminPage')).ConnectedAppsAdminPage,
);
const LogsPage = loadPage(async () => (await import('./admin/LogsPage')).LogsPage);
const UsersPage = loadPage(async () => (await import('./admin/UsersPage')).UsersPage);
const HelpIndexPage = loadPage(async () => (await import('./help/HelpIndexPage')).HelpIndexPage);
const ViewingHelp = loadPage(async () => (await import('./help/ViewingHelp')).ViewingHelp);
const ModellingHelp = loadPage(async () => (await import('./help/ModellingHelp')).ModellingHelp);
const AdminHelp = loadPage(async () => (await import('./help/AdminHelp')).AdminHelp);

/**
 * Shows Loading… while a page loads. Each route has its own boundary, so a link to a page that
 * isn't loaded yet shows this at once, instead of keeping the previous page on screen.
 */
function Lazy({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <p className="app-message" role="status">
          Loading…
        </p>
      }
    >
      {children}
    </Suspense>
  );
}

/**
 * Renders a space only for users whose roles open it. Otherwise the No access page is shown
 * and the space's component (and so its data requests) never mounts. The API enforces the
 * same rule on its own.
 */
function SpaceGate({ space, children }: { space: Space; children: ReactNode }) {
  const me = useMe();
  return me.spaces.includes(space) ? children : <NoAccessPage space={space} />;
}

/** Admin → Users: only with local users. With a provider, users are managed there. */
function LocalUsersOnly({ children }: { children: ReactNode }) {
  const me = useMe();
  return me.signIn === 'local' ? children : <NotFoundPage />;
}

/** Lands on the first space the user can use, or explains that they have none. */
function Home() {
  const me = useMe();
  const first = me.spaces[0];
  return first ? <Navigate to={`/${first}`} replace /> : <NoAccessPage />;
}

/** The app's pages. */
function SignedInRoutes() {
  return (
    <Routes>
      {/* Outside the shell: one step in a flow that started in an AI agent. */}
      <Route path="agents/connect" element={<ConsentPage />} />
      <Route element={<Shell />}>
        <Route index element={<Home />} />
        {/* For everyone signed in, with or without a role: they can always disconnect. */}
        <Route path="agents" element={<ConnectedAppsPage />} />
        {/*
          For everyone signed in, outside the space gates: the help pages hold no model data and
          ask the API for nothing, and a user can read what a space they can't use offers.
        */}
        <Route path="help">
          <Route
            index
            element={
              <Lazy>
                <HelpIndexPage />
              </Lazy>
            }
          />
          <Route
            path="viewing"
            element={
              <Lazy>
                <ViewingHelp />
              </Lazy>
            }
          />
          <Route
            path="modelling"
            element={
              <Lazy>
                <ModellingHelp />
              </Lazy>
            }
          />
          <Route
            path="admin"
            element={
              <Lazy>
                <AdminHelp />
              </Lazy>
            }
          />
        </Route>
        <Route
          path="admin"
          element={
            <SpaceGate space="admin">
              <Outlet />
            </SpaceGate>
          }
        >
          {/* Roles and the metamodel follow. */}
          <Route index element={<Navigate to="models" replace />} />
          <Route path="models" element={<ModelsPage mode="manage" />} />
          <Route
            path="properties"
            element={
              <Lazy>
                <PropertiesPage />
              </Lazy>
            }
          />
          <Route
            path="database"
            element={
              <Lazy>
                <DatabasePage />
              </Lazy>
            }
          />
          <Route
            path="branding"
            element={
              <Lazy>
                <BrandingPage />
              </Lazy>
            }
          />
          <Route
            path="apps"
            element={
              <Lazy>
                <ConnectedAppsAdminPage />
              </Lazy>
            }
          />
          <Route
            path="logs"
            element={
              <Lazy>
                <LogsPage />
              </Lazy>
            }
          />
          <Route
            path="users"
            element={
              <LocalUsersOnly>
                <Lazy>
                  <UsersPage />
                </Lazy>
              </LocalUsersOnly>
            }
          />
        </Route>
        <Route
          path="modelling"
          element={
            <SpaceGate space="modelling">
              <Outlet />
            </SpaceGate>
          }
        >
          <Route index element={<ModelsPage mode="model" />} />
          {/* The same explorer as Viewing, with editing on. */}
          <Route
            path="models/:modelId/*"
            element={
              <Lazy>
                <ExplorerPage />
              </Lazy>
            }
          />
        </Route>
        <Route
          path="viewing"
          element={
            <SpaceGate space="viewing">
              <Outlet />
            </SpaceGate>
          }
        >
          <Route index element={<ModelsPage mode="view" />} />
          {/* One route for the explorer, so focusing elements never reloads the model. */}
          <Route
            path="models/:modelId/*"
            element={
              <Lazy>
                <ExplorerPage />
              </Lazy>
            }
          />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

export function App() {
  const auth = useAuth();
  // Any API call that answers 401 means the session ended (timed out or signed out elsewhere).
  const [sessionEnded, setSessionEnded] = useState(false);
  useEffect(
    () =>
      onSessionEnded(() => {
        setSessionEnded(true);
      }),
    [],
  );

  if (sessionEnded) return <SignedOutPage ended />;

  switch (auth.state) {
    case 'loading':
      return (
        <p className="app-message" role="status">
          Loading…
        </p>
      );
    case 'signed-out':
      return <SignedOutPage />;
    case 'error':
      return <UnavailablePage />;
    case 'signed-in':
      return (
        <MeContext value={auth.me}>
          <SignedInRoutes />
        </MeContext>
      );
  }
}

import { Component, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Home } from './pages/Home';
import { StructurePage } from './pages/StructurePage';
import { signOut } from './api';
import { useApp } from './store';
import { Avatar, Icon, IconButton, MenuButton, Toasts } from './ui';

/** The part of the URL after '#': '' for the list, 's/<id>' for a structure. */
function useRoute(): string {
  const [route, setRoute] = useState(() => location.hash.replace(/^#\/?/, ''));
  useEffect(() => {
    const onChange = () => setRoute(location.hash.replace(/^#\/?/, ''));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function navigate(route: string): void {
  location.hash = route ? `#/${route}` : '#/';
}

export function App() {
  const session = useApp((s) => s.session);
  const meta = useApp((s) => s.meta);
  const bootError = useApp((s) => s.bootError);
  const theme = useApp((s) => s.theme);
  const boot = useApp((s) => s.boot);
  const route = useRoute();

  useEffect(() => {
    void boot();
  }, [boot]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  if (bootError) {
    return (
      <div className="boot-state">
        <h1>Lace cannot start</h1>
        <p>{bootError}</p>
        <button className="btn btn-primary" onClick={() => void boot()}>
          Try again
        </button>
      </div>
    );
  }
  if (!session || !meta) return <div className="boot-state" aria-busy="true" />;

  const structureId = route.startsWith('s/') ? route.slice(2) : null;
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#/" aria-label="Lace, all structures">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="brand-name">Lace</span>
        </a>
        <span className="topbar-slot" />
        <div className="topbar-end">
          {session.mock && <span className="demo-flag" title="Changes are saved to a local sample data set, not to Jira.">Sample data</span>}
          <ThemeToggle />
          <UserMenu />
        </div>
      </header>
      <ErrorBoundary key={structureId ?? 'home'}>{structureId ? <StructurePage key={structureId} id={structureId} /> : <Home />}</ErrorBoundary>
      <Toasts />
    </div>
  );
}

function ThemeToggle() {
  const theme = useApp((s) => s.theme);
  const toggle = useApp((s) => s.toggleTheme);
  return <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={theme === 'dark' ? 'Use light theme' : 'Use dark theme'} onClick={toggle} />;
}

function UserMenu() {
  const session = useApp((s) => s.session)!;
  const switchUser = useApp((s) => s.switchUser);
  if (!session.mock && session.signInPath) {
    return (
      <MenuButton
        className="user-chip user-chip-btn"
        title="Your account"
        align="right"
        items={[
          { label: session.user.email ?? session.user.name, heading: true },
          { label: 'Sign out', onSelect: () => void signOut() },
        ]}
        label={session.user.name}
      />
    );
  }
  if (!session.mock || !session.mockUsers) {
    return (
      <span className="user-chip">
        <Avatar user={session.user} size={24} />
        <span>{session.user.name}</span>
      </span>
    );
  }
  return (
    <MenuButton
      className="user-chip user-chip-btn"
      title="Switch sample user"
      align="right"
      items={[
        { label: 'View the sample data as', heading: true },
        ...session.mockUsers.map((u) => ({
          label: u.name,
          checked: u.id === session.user.id,
          hint: (u.groups ?? []).join(', '),
          onSelect: () => switchUser(u.id),
        })),
      ]}
      label={session.user.name}
    />
  );
}

/** Keeps one broken screen from blanking the whole app, and says what happened. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="boot-state">
        <h1>This page stopped working</h1>
        <p>Your data is safe: nothing was changed by this. Reloading usually fixes it.</p>
        <p className="muted small">{error.message}</p>
        <p>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Reload
          </button>{' '}
          <a className="btn" href="#/">
            Back to all structures
          </a>
        </p>
      </main>
    );
  }
}

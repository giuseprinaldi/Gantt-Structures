import { describe, expect, it } from 'vitest';
import type { User } from '../../../shared/types';
import { buildApp } from '../../app';
import { loadConfig, loadRestConfig } from '../../config';
import { MemoryStore } from '../../store/store';
import { JiraError } from '../client';
import { MockJira } from '../mock/mockJira';
import { PerUserTokenAuth, SESSION_COOKIE, ServiceAccountAuth, authorizationHeader, parseCookies } from './auth';
import type { UserDirectory } from './auth';

const MIA: User = { id: 'mia', name: 'Mia Krystof', groups: ['platform-team'] };
const FRED: User = { id: 'fred', name: 'Fred F. User' };
const SECRET = 'a-secret-that-is-at-least-32-characters-long';

/** A directory in which a token is valid when it names a known user: "Bearer mia". */
function directory(users: User[] = [MIA, FRED]): UserDirectory & { calls: string[]; revoked: Set<string> } {
  const calls: string[] = [];
  const revoked = new Set<string>();
  return {
    calls,
    revoked,
    async whoAmI(credential) {
      calls.push(`whoAmI ${credential ?? 'service'}`);
      if (credential === undefined) return { id: 'svc', name: 'Service account' };
      const id = credential.replace('Bearer ', '');
      const user = users.find((u) => u.id === id);
      if (!user || revoked.has(id)) throw new JiraError('Jira did not accept the credentials.', 401);
      return user;
    },
    async findUser(_credential, idOrEmail) {
      calls.push(`findUser ${idOrEmail}`);
      return users.find((u) => u.id === idOrEmail) ?? null;
    },
  };
}

describe('authorizationHeader', () => {
  it('uses Basic with e-mail and API token on Cloud', () => {
    expect(authorizationHeader({ flavor: 'cloud', email: 'mia@example.com', token: 'tok' })).toBe(`Basic ${Buffer.from('mia@example.com:tok').toString('base64')}`);
    expect(() => authorizationHeader({ flavor: 'cloud', token: 'tok' })).toThrow(/e-mail/);
  });

  it('uses Bearer with a personal access token on Data Center, or Basic when a username is given', () => {
    expect(authorizationHeader({ flavor: 'datacenter', token: ' pat ' })).toBe('Bearer pat');
    expect(authorizationHeader({ flavor: 'datacenter', email: 'fred', token: 'pw' })).toBe(`Basic ${Buffer.from('fred:pw').toString('base64')}`);
    expect(() => authorizationHeader({ flavor: 'datacenter', token: '  ' })).toThrow(/token is required/);
  });
});

describe('ServiceAccountAuth', () => {
  it('makes everyone the service account when no header is configured', async () => {
    const dir = directory();
    const auth = new ServiceAccountAuth({ directory: dir });
    expect(await auth.authenticate({})).toEqual({ user: { id: 'svc', name: 'Service account' } });
    await auth.authenticate({ 'x-forwarded-user': 'mia' });
    expect(dir.calls).toEqual(['whoAmI service']);
  });

  it('identifies people by the proxy header, looking each up once', async () => {
    const dir = directory();
    const auth = new ServiceAccountAuth({ directory: dir, userHeader: 'X-Forwarded-User' });
    const ctx = await auth.authenticate({ 'x-forwarded-user': 'mia' });
    expect(ctx.user).toEqual(MIA);
    expect(ctx.credential).toBeUndefined();
    await auth.authenticate({ 'x-forwarded-user': 'MIA' });
    expect(dir.calls).toEqual(['findUser mia']);
  });

  it('turns away requests without the header, unknown people and deactivated accounts', async () => {
    const auth = new ServiceAccountAuth({ directory: directory([MIA, { id: 'gone', name: 'Gone', active: false }]), userHeader: 'x-forwarded-user' });
    await expect(auth.authenticate({})).rejects.toMatchObject({ status: 401 });
    await expect(auth.authenticate({ 'x-forwarded-user': 'nobody' })).rejects.toMatchObject({ status: 403 });
    await expect(auth.authenticate({ 'x-forwarded-user': 'gone' })).rejects.toMatchObject({ status: 403 });
  });
});

describe('PerUserTokenAuth', () => {
  const make = (dir = directory(), store = new MemoryStore(), extra = {}) =>
    ({ dir, store, auth: new PerUserTokenAuth({ directory: dir, store, flavor: 'datacenter', secret: SECRET, ...extra }) });
  const cookieOf = (sessionId: string) => ({ cookie: `other=1; ${SESSION_COOKIE}=${encodeURIComponent(sessionId)}` });

  it('signs in with a token Jira accepts and then recognises the session cookie', async () => {
    const { auth } = make();
    const { sessionId, user } = await auth.signIn({ token: 'mia' });
    expect(user).toEqual(MIA);
    expect(await auth.authenticate(cookieOf(sessionId))).toEqual({ user: MIA, credential: 'Bearer mia' });
  });

  it('refuses a token Jira rejects, and requests without a session', async () => {
    const { auth } = make();
    await expect(auth.signIn({ token: 'nobody' })).rejects.toMatchObject({ status: 401 });
    await expect(auth.signIn({ token: '' })).rejects.toMatchObject({ status: 400 });
    await expect(auth.authenticate({})).rejects.toMatchObject({ status: 401 });
    await expect(auth.authenticate(cookieOf('made-up'))).rejects.toMatchObject({ status: 401 });
  });

  it('keeps sessions across restarts without storing the token or the session id in the clear', async () => {
    const first = make();
    const { sessionId } = await first.auth.signIn({ token: 'mia' });
    const stored = JSON.stringify(await first.store.list('sessions'));
    expect(stored).not.toContain('Bearer');
    expect(stored).not.toContain(sessionId);
    expect(stored).not.toContain('"mia"}');
    const second = make(first.dir, first.store);
    expect(await second.auth.authenticate(cookieOf(sessionId))).toMatchObject({ credential: 'Bearer mia' });
    // With another server secret the stored token cannot be opened.
    const other = new PerUserTokenAuth({ directory: first.dir, store: first.store, flavor: 'datacenter', secret: `${SECRET}-changed` });
    await expect(other.authenticate(cookieOf(sessionId))).rejects.toMatchObject({ status: 401 });
  });

  it('ends the session on sign-out', async () => {
    const { auth, store } = make();
    const { sessionId } = await auth.signIn({ token: 'fred' });
    await auth.signOut(cookieOf(sessionId));
    await expect(auth.authenticate(cookieOf(sessionId))).rejects.toMatchObject({ status: 401 });
    expect(await store.list('sessions')).toEqual([]);
  });

  it('ends the session when Jira stops accepting the token', async () => {
    const { auth, dir } = make(directory(), new MemoryStore(), { refreshMs: -1 });
    const { sessionId } = await auth.signIn({ token: 'mia' });
    expect((await auth.authenticate(cookieOf(sessionId))).user.id).toBe('mia');
    dir.revoked.add('mia');
    await expect(auth.authenticate(cookieOf(sessionId))).rejects.toMatchObject({ status: 401 });
  });

  it('sets a cookie scripts cannot read', () => {
    const { auth } = make();
    expect(auth.cookie('abc')).toBe(`${SESSION_COOKIE}=abc; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=1209600`);
    expect(auth.cookie(null)).toContain('Max-Age=0');
    expect(make(directory(), new MemoryStore(), { secureCookie: false }).auth.cookie('abc')).not.toContain('Secure');
    expect(() => new PerUserTokenAuth({ directory: directory(), store: new MemoryStore(), flavor: 'cloud', secret: 'short' })).toThrow(/32 characters/);
  });

  it('parses cookie headers', () => {
    expect(parseCookies('a=1; b=two%20words; broken; c=%E0%A4%A')).toEqual({ a: '1', b: 'two words' });
    expect(parseCookies(undefined)).toEqual({});
  });

  it('serves the sign-in page and guards the app with it', async () => {
    const { auth } = make();
    const jira = new MockJira({ today: '2026-12-08' });
    const app = buildApp({ store: new MemoryStore(), jira, auth, options: { forestCacheMs: 0, adminUserIds: [] } });
    auth.register(app.server);
    await app.server.ready();

    // The API answers 401 without a session; the page loads are sent to the form.
    expect((await app.server.inject({ method: 'GET', url: '/api/session' })).statusCode).toBe(401);
    const page = await app.server.inject({ method: 'GET', url: '/auth/login' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Sign in with your Jira token');

    const bad = await app.server.inject({ method: 'POST', url: '/auth/login', payload: { token: 'nobody' } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error).toContain('did not accept');

    const good = await app.server.inject({ method: 'POST', url: '/auth/login', payload: { token: 'mia' } });
    expect(good.statusCode).toBe(200);
    const cookie = String(good.headers['set-cookie']).split(';')[0]!;
    const session = await app.server.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    expect(session.json()).toMatchObject({ user: { id: 'mia' } });

    const out = await app.server.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } });
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await app.server.inject({ method: 'GET', url: '/api/session', headers: { cookie } })).statusCode).toBe(401);
    await app.server.close();
  });

  it('sends page loads without a session to the sign-in page', async () => {
    const { auth } = make();
    const jira = new MockJira({ today: '2026-12-08' });
    const app = buildApp({ store: new MemoryStore(), jira, auth, options: { forestCacheMs: 0, adminUserIds: [] } });
    auth.register(app.server);
    app.server.get('/', async () => 'the app');
    await app.server.ready();
    const anonymous = await app.server.inject({ method: 'GET', url: '/', headers: { accept: 'text/html,application/xhtml+xml' } });
    expect(anonymous.statusCode).toBe(302);
    expect(anonymous.headers.location).toBe('/auth/login');
    // Deep links are answered by the not-found handler (the single-page app's fallback); they are guarded too.
    const deep = await app.server.inject({ method: 'GET', url: '/structure/s1', headers: { accept: 'text/html' } });
    expect(deep.statusCode).toBe(302);
    // Scripts and API calls are not redirected: they get their own answers.
    expect((await app.server.inject({ method: 'GET', url: '/api/meta', headers: { accept: 'application/json' } })).statusCode).toBe(401);
    const { sessionId } = await auth.signIn({ token: 'mia' });
    const signedIn = await app.server.inject({ method: 'GET', url: '/', headers: { accept: 'text/html', ...cookieOf(sessionId) } });
    expect(signedIn.body).toBe('the app');
    await app.server.close();
  });
});

describe('configuration', () => {
  const base = { LACE_JIRA: 'rest', JIRA_BASE_URL: 'https://jira.example.com/jira/', JIRA_FLAVOR: 'datacenter', JIRA_TOKEN: 'pat' };

  it('defaults to the mock and needs nothing else', () => {
    const config = loadConfig({});
    expect(config.jira).toBe('mock');
    expect(config.rest).toBeUndefined();
    expect(config.forestCacheMs).toBe(0);
  });

  it('reads a Data Center service-account setup', () => {
    const config = loadConfig({ ...base, JIRA_PROJECTS: 'PLAT, OPS', JIRA_FIELD_START_DATE: 'Target start', LACE_JIRA_READONLY: '1' });
    expect(config.forestCacheMs).toBe(15000);
    expect(config.rest).toMatchObject({
      baseUrl: 'https://jira.example.com/jira',
      flavor: 'datacenter',
      authMode: 'service',
      token: 'pat',
      projects: ['PLAT', 'OPS'],
      overrides: { startDate: 'Target start' },
      readOnly: true,
      secureCookie: true,
    });
  });

  it('recognises Cloud by its address', () => {
    expect(loadRestConfig({ JIRA_BASE_URL: 'https://example.atlassian.net', JIRA_EMAIL: 'a@example.com', JIRA_TOKEN: 't' }).flavor).toBe('cloud');
  });

  it('lists everything that is missing at once', () => {
    const problems = (env: NodeJS.ProcessEnv): string => {
      try {
        loadConfig(env);
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('accepted');
    };
    const none = problems({ LACE_JIRA: 'rest' });
    expect(none).toContain('JIRA_BASE_URL');
    expect(none).toContain('JIRA_TOKEN');
    const cloud = problems({ LACE_JIRA: 'rest', JIRA_BASE_URL: 'https://example.atlassian.net', JIRA_TOKEN: 't' });
    expect(cloud).toContain('JIRA_EMAIL');
    expect(cloud).not.toContain('JIRA_FLAVOR');
    expect(problems({ ...base, JIRA_FLAVOR: undefined })).toContain('JIRA_FLAVOR');
    expect(problems({ ...base, JIRA_BASE_URL: 'http://jira.example.com' })).toContain('https://');
    expect(problems({ ...base, LACE_AUTH: 'user', JIRA_TOKEN: undefined })).toContain('LACE_SESSION_SECRET');
    expect(problems({ ...base, JIRA_TIMEOUT_MS: 'soon' })).toContain('JIRA_TIMEOUT_MS');
    expect(problems({ LACE_JIRA: 'real' })).toContain('LACE_JIRA');
  });

  it('accepts per-user sign-in without a server token', () => {
    const rest = loadRestConfig({ ...base, JIRA_TOKEN: undefined, LACE_AUTH: 'user', LACE_SESSION_SECRET: SECRET, LACE_COOKIE_SECURE: '0' });
    expect(rest).toMatchObject({ authMode: 'user', secureCookie: false });
    expect(rest.token).toBeUndefined();
  });
});

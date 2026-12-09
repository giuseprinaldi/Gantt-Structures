/**
 * Who is using the app when it is connected to a real Jira. Two models:
 *
 *  ServiceAccountAuth  One Jira credential, held by the server, does everything.
 *                      People are told apart by a header set by a reverse proxy
 *                      that has already signed them in (or not at all).
 *                      Jira sees one account: its permissions apply to everybody
 *                      and every change in Jira's history carries its name.
 *
 *  PerUserTokenAuth    Each person signs in to the app once with their own Jira
 *                      token. The server keeps it (encrypted) and uses it for
 *                      that person's requests, so Jira applies their permissions
 *                      and records their name.
 *
 * STATUS: like restJira.ts, this is written from documentation and has not met a
 * real Jira. The session handling is covered by auth.test.ts.
 * See docs/JIRA_INTEGRATION.md, "Choosing how people sign in".
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { User } from '../../../shared/types';
import type { AuthProvider } from '../../auth';
import { HttpError } from '../../services/errors';
import type { AppStore } from '../../store/store';
import { JiraError } from '../client';
import type { RequestContext } from '../client';
import type { Flavor } from './normalize';

/** The part of RestJira the auth providers need. */
export interface UserDirectory {
  whoAmI(credential?: string): Promise<User>;
  findUser(credential: string | undefined, idOrEmail: string): Promise<User | null>;
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface CredentialInput {
  flavor: Flavor;
  /** Cloud: the Atlassian account e-mail. Data Center: a username, only for Basic auth. */
  email?: string;
  /** Cloud: an API token. Data Center: a personal access token, or a password when `email` holds a username. */
  token: string;
}

/**
 * Builds the Authorization header value.
 *   Cloud        Basic base64(email:api-token)
 *   Data Center  Bearer <personal access token>, or Basic base64(username:password) when a username is given
 */
export function authorizationHeader(input: CredentialInput): string {
  const token = input.token.trim();
  const name = input.email?.trim();
  if (!token) throw new Error('A Jira token is required.');
  if (input.flavor === 'cloud') {
    if (!name) throw new Error('Jira Cloud needs the account e-mail address together with the API token.');
    return `Basic ${Buffer.from(`${name}:${token}`).toString('base64')}`;
  }
  return name ? `Basic ${Buffer.from(`${name}:${token}`).toString('base64')}` : `Bearer ${token}`;
}

const firstHeader = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value)?.trim() || undefined;

// ---------------------------------------------------------------------------
// One shared credential
// ---------------------------------------------------------------------------

export interface ServiceAccountOptions {
  directory: UserDirectory;
  /**
   * Name of a request header carrying the signed-in person's Jira identity (username on Data
   * Center; accountId or e-mail on Cloud), set by a reverse proxy that authenticates people.
   * The proxy MUST remove this header from incoming requests, and the app must be reachable
   * only through the proxy; otherwise anyone can claim to be anyone.
   * Leave unset and everybody is the service account itself.
   */
  userHeader?: string;
  /** How long a looked-up user is remembered. */
  cacheMs?: number;
}

export class ServiceAccountAuth implements AuthProvider {
  private readonly header?: string;
  private readonly cacheMs: number;
  private readonly users = new Map<string, { at: number; user: Promise<User | null> }>();
  private self: { at: number; user: Promise<User> } | null = null;

  constructor(private readonly options: ServiceAccountOptions) {
    this.header = options.userHeader?.toLowerCase();
    this.cacheMs = options.cacheMs ?? 10 * 60_000;
  }

  async authenticate(headers: IncomingHttpHeaders): Promise<RequestContext> {
    try {
      if (!this.header) return { user: await this.serviceUser() };
      const claimed = firstHeader(headers[this.header]);
      if (!claimed) throw new HttpError(401, 'You are not signed in. Open the app through its usual address.');
      const user = await this.lookup(claimed);
      if (!user) throw new HttpError(403, `Jira has no user "${claimed}", or the app's account cannot see them.`);
      if (user.active === false) throw new HttpError(403, 'Your Jira account is deactivated.');
      // No credential: RestJira falls back to the shared one.
      return { user };
    } catch (err) {
      if (err instanceof JiraError) throw new HttpError(err.status === 401 ? 502 : err.status, `Jira sign-in check failed: ${err.message}`);
      throw err;
    }
  }

  private serviceUser(): Promise<User> {
    if (!this.self || Date.now() - this.self.at > this.cacheMs) {
      const user = this.options.directory.whoAmI();
      this.self = { at: Date.now(), user };
      user.catch(() => (this.self = null));
    }
    return this.self.user;
  }

  private lookup(claimed: string): Promise<User | null> {
    const key = claimed.toLowerCase();
    const hit = this.users.get(key);
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.user;
    const user = this.options.directory.findUser(undefined, claimed);
    this.users.set(key, { at: Date.now(), user });
    user.catch(() => this.users.delete(key));
    if (this.users.size > 5000) this.users.delete(this.users.keys().next().value as string);
    return user;
  }
}

// ---------------------------------------------------------------------------
// One credential per person
// ---------------------------------------------------------------------------

interface SessionDoc {
  /** SHA-256 of the session id; the id itself exists only in the person's cookie. */
  id: string;
  user: User;
  /** The Authorization header value, encrypted with a key derived from the server secret and the session id. */
  sealed: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface PerUserTokenOptions {
  directory: UserDirectory;
  store: AppStore;
  flavor: Flavor;
  /** Server-side secret (32+ random characters) protecting stored tokens. Changing it signs everyone out. */
  secret: string;
  /** Mark the cookie Secure. Leave on unless the app is served over plain http on localhost. */
  secureCookie?: boolean;
  /** Days of inactivity after which a session ends. */
  idleDays?: number;
  /** How often a session's user details and groups are refreshed from Jira. */
  refreshMs?: number;
}

export const SESSION_COOKIE = 'lace_session';
const SESSIONS = 'sessions';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      // A malformed cookie is not ours.
    }
  }
  return out;
}

export class PerUserTokenAuth implements AuthProvider {
  readonly signInPath = '/auth/login';
  private readonly idleMs: number;
  private readonly refreshMs: number;
  private readonly live = new Map<string, { doc: SessionDoc; authorization: string; refreshedAt: number }>();

  constructor(private readonly options: PerUserTokenOptions) {
    if (options.secret.length < 32) throw new Error('LACE_SESSION_SECRET must be at least 32 characters long.');
    this.idleMs = (options.idleDays ?? 14) * 86_400_000;
    this.refreshMs = options.refreshMs ?? 15 * 60_000;
  }

  async authenticate(headers: IncomingHttpHeaders): Promise<RequestContext> {
    const sessionId = parseCookies(firstHeader(headers.cookie))[SESSION_COOKIE];
    const session = sessionId ? await this.load(sessionId) : null;
    if (!session) throw new HttpError(401, 'You are not signed in.');
    return { user: session.doc.user, credential: session.authorization };
  }

  /** Checks a credential with Jira and starts a session. Returns the cookie value to set. */
  async signIn(input: { email?: string; token: string }): Promise<{ sessionId: string; user: User }> {
    let authorization: string;
    try {
      authorization = authorizationHeader({ flavor: this.options.flavor, email: input.email, token: input.token ?? '' });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    let user: User;
    try {
      user = await this.options.directory.whoAmI(authorization);
    } catch (err) {
      if (err instanceof JiraError && (err.status === 401 || err.status === 403)) {
        throw new HttpError(401, 'Jira did not accept that token. Check it has not expired and try again.');
      }
      throw err;
    }
    const sessionId = randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    const doc: SessionDoc = { id: this.hash(sessionId), user, sealed: this.seal(authorization, sessionId), createdAt: now, lastSeenAt: now };
    await this.options.store.put(SESSIONS, doc.id, doc);
    this.live.set(doc.id, { doc, authorization, refreshedAt: Date.now() });
    return { sessionId, user };
  }

  async signOut(headers: IncomingHttpHeaders): Promise<void> {
    const sessionId = parseCookies(firstHeader(headers.cookie))[SESSION_COOKIE];
    if (!sessionId) return;
    const id = this.hash(sessionId);
    this.live.delete(id);
    await this.options.store.delete(SESSIONS, id);
  }

  cookie(sessionId: string | null): string {
    const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax'];
    if (this.options.secureCookie !== false) attrs.push('Secure');
    if (sessionId === null) return `${SESSION_COOKIE}=; ${attrs.join('; ')}; Max-Age=0`;
    return `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; ${attrs.join('; ')}; Max-Age=${Math.round(this.idleMs / 1000)}`;
  }

  /**
   * Adds the sign-in page and its endpoints to the server:
   *   GET  /auth/login   a small form (the web app needs no changes to use it)
   *   POST /auth/login   { email?, token } -> sets the session cookie
   *   POST /auth/logout  ends the session
   * and sends page loads without a session to the form.
   */
  register(server: FastifyInstance): void {
    server.get('/auth/login', async (_request, reply) => reply.type('text/html; charset=utf-8').send(loginPage(this.options.flavor)));
    server.post<{ Body: { email?: string; token?: string } }>('/auth/login', async (request, reply) => {
      const { sessionId, user } = await this.signIn({ email: request.body?.email, token: request.body?.token ?? '' });
      return reply.header('set-cookie', this.cookie(sessionId)).send({ user });
    });
    server.post('/auth/logout', async (request, reply) => {
      await this.signOut(request.headers);
      return reply.header('set-cookie', this.cookie(null)).send({ ok: true });
    });
    server.addHook('onRequest', async (request, reply) => {
      const path = request.url.split('?')[0] ?? '';
      const wantsPage = request.method === 'GET' && !path.startsWith('/api/') && !path.startsWith('/auth/') && (request.headers.accept ?? '').includes('text/html');
      if (!wantsPage) return;
      try {
        await this.authenticate(request.headers);
      } catch {
        return reply.redirect('/auth/login');
      }
    });
  }

  private async load(sessionId: string): Promise<{ doc: SessionDoc; authorization: string } | null> {
    const id = this.hash(sessionId);
    let entry = this.live.get(id);
    if (!entry) {
      const doc = await this.options.store.get<SessionDoc>(SESSIONS, id);
      if (!doc) return null;
      const authorization = this.open(doc.sealed, sessionId);
      if (!authorization) return null;
      entry = { doc, authorization, refreshedAt: 0 };
      this.live.set(id, entry);
    }
    const now = Date.now();
    if (now - Date.parse(entry.doc.lastSeenAt) > this.idleMs) {
      this.live.delete(id);
      await this.options.store.delete(SESSIONS, id);
      return null;
    }
    if (now - entry.refreshedAt > this.refreshMs) {
      entry.refreshedAt = now;
      try {
        // Also notices a token that was revoked or an account that was deactivated.
        entry.doc.user = await this.options.directory.whoAmI(entry.authorization);
      } catch (err) {
        if (err instanceof JiraError && (err.status === 401 || err.status === 403)) {
          this.live.delete(id);
          await this.options.store.delete(SESSIONS, id);
          return null;
        }
        // Jira being briefly unreachable should not sign people out.
      }
      entry.doc.lastSeenAt = new Date(now).toISOString();
      await this.options.store.put(SESSIONS, id, entry.doc);
    }
    return entry;
  }

  private hash(sessionId: string): string {
    return createHash('sha256').update(sessionId).digest('hex');
  }

  /** The key depends on the cookie value, so the stored file alone cannot be decrypted even with the server secret. */
  private key(sessionId: string): Buffer {
    return createHash('sha256').update(`${this.options.secret}\n${sessionId}`).digest();
  }

  private seal(text: string, sessionId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(sessionId), iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
  }

  private open(sealed: string, sessionId: string): string | null {
    try {
      const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', this.key(sessionId), iv!);
      decipher.setAuthTag(tag!);
      return Buffer.concat([decipher.update(body!), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}

function loginPage(flavor: Flavor): string {
  const cloud = flavor === 'cloud';
  const tokenHelp = cloud
    ? 'Create an API token under Atlassian account settings, Security, API tokens.'
    : 'Create a personal access token in Jira under your profile, Personal Access Tokens.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title>
<style>
  body { font: 15px/1.5 "Segoe UI", system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f5f8; color: #1c2430; }
  form { width: min(26rem, calc(100vw - 2rem)); background: #fff; padding: 1.75rem; border: 1px solid #d5dbe3; border-radius: 6px; }
  h1 { font-size: 1.25rem; margin: 0 0 0.25rem; }
  p { margin: 0 0 1rem; color: #4a5565; }
  label { display: block; font-weight: 600; margin-top: 0.9rem; }
  input { width: 100%; box-sizing: border-box; font: inherit; padding: 0.5rem 0.6rem; margin-top: 0.25rem; border: 1px solid #a9b3c1; border-radius: 4px; }
  input:focus-visible, button:focus-visible { outline: 2px solid #2447d6; outline-offset: 1px; }
  button { margin-top: 1.25rem; font: inherit; font-weight: 600; padding: 0.55rem 1rem; border: 0; border-radius: 4px; background: #2447d6; color: #fff; cursor: pointer; }
  button[disabled] { opacity: 0.6; cursor: default; }
  #error { color: #b3261e; margin-top: 0.9rem; min-height: 1.5em; }
  small { display: block; color: #4a5565; margin-top: 0.25rem; }
</style>
</head>
<body>
<form id="form">
  <h1>Sign in with your Jira token</h1>
  <p>The app reads and changes Jira as you, so it needs a token for your account. It is stored encrypted on this server and never shown again.</p>
  ${cloud ? '<label for="email">Atlassian account e-mail</label><input id="email" name="email" type="email" autocomplete="username" required>' : ''}
  <label for="token">${cloud ? 'API token' : 'Personal access token'}</label>
  <input id="token" name="token" type="password" autocomplete="off" required>
  <small>${tokenHelp}</small>
  <button type="submit">Sign in</button>
  <div id="error" role="alert"></div>
</form>
<script>
  const form = document.getElementById('form');
  const error = document.getElementById('error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    error.textContent = '';
    try {
      const body = { token: form.token.value, email: form.email ? form.email.value : undefined };
      const res = await fetch('/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) { location.href = '/' + location.hash; return; }
      const data = await res.json().catch(() => ({}));
      error.textContent = data.error || 'Sign-in failed. Try again.';
    } catch {
      error.textContent = 'The server cannot be reached. Try again.';
    }
    button.disabled = false;
  });
</script>
</body>
</html>`;
}

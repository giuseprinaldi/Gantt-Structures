/**
 * Who is making a request.
 *
 * The server asks an AuthProvider to turn an incoming request into a
 * RequestContext (the user, plus whatever credential the Jira adapter needs to
 * act as them). The mock provider trusts a header chosen in the browser, which
 * is fine for a demo with fake data and must never be used against a real Jira.
 */
import type { IncomingHttpHeaders } from 'node:http';
import type { User } from '../shared/types';
import type { RequestContext } from './jira/client';
import { HttpError } from './services/errors';

export interface AuthProvider {
  /** Resolves the caller, or throws HttpError(401). */
  authenticate(headers: IncomingHttpHeaders): Promise<RequestContext>;
  /** Where people sign in, when the provider has a sign-in page of its own. Sign-out is POST /auth/logout. */
  readonly signInPath?: string;
}

export const MOCK_USER_HEADER = 'x-lace-user';

export class MockAuthProvider implements AuthProvider {
  constructor(private readonly users: () => User[]) {}

  async authenticate(headers: IncomingHttpHeaders): Promise<RequestContext> {
    const users = this.users();
    const wanted = headers[MOCK_USER_HEADER];
    const id = Array.isArray(wanted) ? wanted[0] : wanted;
    const user = users.find((u) => u.id === id) ?? users[0];
    if (!user) throw new HttpError(401, 'No users are available.');
    return { user };
  }
}

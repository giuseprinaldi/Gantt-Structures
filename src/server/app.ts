/**
 * Builds the HTTP server. Everything it needs is passed in, so tests can run it
 * against an in-memory store and mock Jira without touching the network or disk.
 */
import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  BulkUpdateResponse,
  CreateStructureRequest,
  GanttPatch,
  IssueUpdate,
  OpsRequest,
  UpdateStructureRequest,
} from '../shared/api';
import type { Session } from '../shared/types';
import type { AuthProvider } from './auth';
import { JiraError } from './jira/client';
import type { CreateIssueInput, JiraClient, RequestContext } from './jira/client';
import { MockJira } from './jira/mock/mockJira';
import { HttpError } from './services/errors';
import { StructureService } from './services/structures';
import type { StructureServiceOptions } from './services/structures';
import { ViewService } from './services/views';
import type { SaveViewRequest } from './services/views';
import type { AppStore } from './store/store';

export interface AppDeps {
  store: AppStore;
  jira: JiraClient;
  auth: AuthProvider;
  options: StructureServiceOptions;
  /** Built web app to serve alongside the API, if present. */
  webDir?: string;
  logger?: boolean;
}

export interface App {
  server: FastifyInstance;
  structures: StructureService;
  views: ViewService;
}

type IdParams = { Params: { id: string } };
type KeyParams = { Params: { key: string } };

export function buildApp(deps: AppDeps): App {
  const { store, jira, auth } = deps;
  const server = Fastify({ logger: deps.logger ?? false, bodyLimit: 8 * 1024 * 1024 });
  const structures = new StructureService(store, jira, deps.options);
  const views = new ViewService(store, jira);

  server.setErrorHandler((err, _request, reply) => {
    const error = err as Error & { statusCode?: number; validation?: unknown };
    if (error instanceof HttpError || error instanceof JiraError) {
      return reply.status(error.status).send({ error: error.message });
    }
    if (error.validation || (error.statusCode && error.statusCode < 500)) {
      return reply.status(error.statusCode ?? 400).send({ error: error.message });
    }
    server.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({ error: 'Something went wrong on the server. The details are in the server log.' });
  });

  const ctxOf = (request: FastifyRequest): Promise<RequestContext> => auth.authenticate(request.headers);

  /** Runs a Jira write and then drops cached forests, since any structure may show the changed issue. */
  const writing = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } finally {
      structures.invalidate();
    }
  };

  server.register(
    async (api) => {
      // -- session and reference data ---------------------------------------
      api.get('/session', async (request): Promise<Session> => {
        const ctx = await ctxOf(request);
        const mock = jira instanceof MockJira;
        return { user: ctx.user, mock, ...(mock ? { mockUsers: jira.listUsers() } : {}), ...(auth.signInPath ? { signInPath: auth.signInPath } : {}) };
      });
      api.get('/meta', async (request) => jira.getMeta(await ctxOf(request)));

      // -- structures -------------------------------------------------------
      api.get('/structures', async (request) => structures.list(await ctxOf(request)));
      api.post<{ Body: CreateStructureRequest }>('/structures', async (request) =>
        structures.create(await ctxOf(request), request.body),
      );
      api.patch<IdParams & { Body: UpdateStructureRequest }>('/structures/:id', async (request) =>
        structures.update(await ctxOf(request), request.params.id, request.body),
      );
      api.delete<IdParams>('/structures/:id', async (request) => {
        await structures.remove(await ctxOf(request), request.params.id);
        return { ok: true };
      });
      api.post<IdParams & { Body: { name?: string } }>('/structures/:id/copy', async (request) =>
        structures.copy(await ctxOf(request), request.params.id, request.body?.name),
      );
      api.post<IdParams & { Body: { favorite: boolean } }>('/structures/:id/favorite', async (request) => {
        await structures.setFavorite(await ctxOf(request), request.params.id, request.body.favorite);
        return { ok: true };
      });
      api.get<IdParams>('/structures/:id/forest', async (request, reply) => {
        const payload = await structures.forest(await ctxOf(request), request.params.id);
        const etag = `"${payload.etag}"`;
        if (request.headers['if-none-match'] === etag) return reply.status(304).send();
        return reply.header('etag', etag).header('cache-control', 'no-cache').send(payload);
      });
      api.post<IdParams & { Body: OpsRequest }>('/structures/:id/ops', async (request) =>
        structures.applyOps(await ctxOf(request), request.params.id, request.body.ops, request.body.history !== false),
      );
      api.patch<IdParams & { Body: GanttPatch }>('/structures/:id/gantt', async (request) =>
        structures.patchGantt(await ctxOf(request), request.params.id, request.body),
      );
      api.get<IdParams>('/structures/:id/history', async (request) =>
        structures.history(await ctxOf(request), request.params.id),
      );
      api.post<IdParams>('/structures/:id/undo', async (request) =>
        structures.undo(await ctxOf(request), request.params.id),
      );
      api.post<IdParams>('/structures/:id/redo', async (request) =>
        structures.undo(await ctxOf(request), request.params.id, true),
      );

      // -- views ------------------------------------------------------------
      api.get('/views', async (request) => views.list(await ctxOf(request)));
      api.post<{ Body: SaveViewRequest }>('/views', async (request) => views.create(await ctxOf(request), request.body));
      api.put<IdParams & { Body: Partial<SaveViewRequest> }>('/views/:id', async (request) =>
        views.update(await ctxOf(request), request.params.id, request.body),
      );
      api.delete<IdParams>('/views/:id', async (request) => {
        await views.remove(await ctxOf(request), request.params.id);
        return { ok: true };
      });

      // -- Jira passthrough -------------------------------------------------
      api.post<{ Body: { jql: string; limit?: number } }>('/jira/search', async (request) =>
        jira.search(await ctxOf(request), request.body.jql, Math.min(request.body.limit ?? 200, 2000)),
      );
      api.post<{ Body: { jql: string; keys: string[] } }>('/jira/match', async (request) => ({
        keys: await jira.matchKeys(await ctxOf(request), request.body.jql, request.body.keys),
      }));
      api.post<{ Body: { jql: string } }>('/jira/validate', async (request) => ({
        errors: await jira.validateJql(await ctxOf(request), request.body.jql),
      }));
      api.get<KeyParams>('/jira/issues/:key', async (request) =>
        jira.getIssueDetail(await ctxOf(request), request.params.key),
      );
      api.post<{ Body: CreateIssueInput }>('/jira/issues', async (request) => {
        const ctx = await ctxOf(request);
        return writing(() => jira.createIssue(ctx, request.body));
      });
      api.patch<KeyParams & { Body: { fields: Record<string, unknown> } }>('/jira/issues/:key', async (request) => {
        const ctx = await ctxOf(request);
        return writing(() => jira.updateIssue(ctx, request.params.key, request.body.fields));
      });
      api.post<{ Body: { updates: IssueUpdate[] } }>('/jira/bulk-update', async (request): Promise<BulkUpdateResponse> => {
        const ctx = await ctxOf(request);
        const result: BulkUpdateResponse = { updated: [], failed: [] };
        await writing(async () => {
          // A few at a time: fast enough for a reschedule, gentle on Jira.
          const queue = [...request.body.updates];
          const worker = async () => {
            for (let next = queue.shift(); next; next = queue.shift()) {
              try {
                await jira.updateIssue(ctx, next.key, next.fields);
                result.updated.push(next.key);
              } catch (err) {
                result.failed.push({ key: next.key, message: err instanceof Error ? err.message : String(err) });
              }
            }
          };
          await Promise.all(Array.from({ length: 4 }, worker));
        });
        return result;
      });
      api.post<KeyParams & { Body: { transitionId: string } }>('/jira/issues/:key/transition', async (request) => {
        const ctx = await ctxOf(request);
        return writing(() => jira.transitionIssue(ctx, request.params.key, request.body.transitionId));
      });
      api.post<KeyParams & { Body: { body: string } }>('/jira/issues/:key/comments', async (request) => {
        const ctx = await ctxOf(request);
        return writing(() => jira.addComment(ctx, request.params.key, request.body.body));
      });
      api.post<{ Body: { typeId: string; sourceKey: string; targetKey: string } }>('/jira/links', async (request) => {
        const ctx = await ctxOf(request);
        const { typeId, sourceKey, targetKey } = request.body;
        await writing(() => jira.createLink(ctx, typeId, sourceKey, targetKey));
        return { ok: true };
      });
      api.delete<IdParams>('/jira/links/:id', async (request) => {
        const ctx = await ctxOf(request);
        await writing(() => jira.deleteLink(ctx, request.params.id));
        return { ok: true };
      });
      api.get<{ Querystring: { query?: string } }>('/jira/users', async (request) =>
        jira.searchUsers(await ctxOf(request), request.query.query ?? ''),
      );
      api.get('/jira/boards', async (request) => jira.getBoards(await ctxOf(request)));
      api.get('/jira/sprints', async (request) => jira.getSprints(await ctxOf(request)));
      api.get<{ Querystring: { project: string } }>('/jira/versions', async (request) =>
        jira.getVersions(await ctxOf(request), request.query.project),
      );
      api.get<{ Querystring: { project: string } }>('/jira/components', async (request) =>
        jira.getComponents(await ctxOf(request), request.query.project),
      );

      api.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: 'No such API endpoint.' }));
    },
    { prefix: '/api' },
  );

  if (deps.webDir && existsSync(deps.webDir)) {
    server.register(fastifyStatic, { root: deps.webDir });
    server.setNotFoundHandler((_request, reply) => reply.sendFile('index.html'));
  }

  return { server, structures, views };
}

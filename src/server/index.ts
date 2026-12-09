/**
 * Server entry point: wires configuration, storage, the Jira adapter and auth
 * together and starts listening.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import tls from 'node:tls';
import { buildApp } from './app';
import { MockAuthProvider } from './auth';
import type { AuthProvider } from './auth';
import { ConfigError, loadConfig } from './config';
import type { JiraRestConfig } from './config';
import type { JiraClient } from './jira/client';
import { MockJira } from './jira/mock/mockJira';
import { PerUserTokenAuth, ServiceAccountAuth, authorizationHeader } from './jira/rest/auth';
import { readOnly, writersOnly } from './jira/rest/readOnly';
import { RestJira } from './jira/rest/restJira';
import { seedDemoStructures } from './seedDemo';
import { JsonFileStore } from './store/store';
import type { AppStore } from './store/store';

/**
 * Makes Node trust an extra certificate authority, for a Jira whose certificate is
 * signed by a company CA. Verification is never switched off.
 */
function trustCaFile(file: string): void {
  if (process.env.NODE_EXTRA_CA_CERTS === file) return; // Node loaded it at startup.
  const pem = readFileSync(file, 'utf8');
  const api = tls as unknown as {
    getCACertificates?: (type: string) => string[];
    setDefaultCACertificates?: (certs: string[]) => void;
  };
  if (typeof api.setDefaultCACertificates === 'function' && typeof api.getCACertificates === 'function') {
    api.setDefaultCACertificates([...api.getCACertificates('default'), pem]);
    return;
  }
  throw new ConfigError([
    `LACE_JIRA_CA_FILE is set, but this version of Node can only load extra certificate authorities at startup. Start the server with NODE_EXTRA_CA_CERTS="${file}" instead.`,
  ]);
}

async function connectJira(rest: JiraRestConfig, store: AppStore): Promise<{ jira: JiraClient; auth: AuthProvider; register?: PerUserTokenAuth }> {
  if (rest.caFile) trustCaFile(rest.caFile);
  const client = new RestJira({
    baseUrl: rest.baseUrl,
    flavor: rest.flavor,
    authorization: rest.authMode === 'service' ? authorizationHeader({ flavor: rest.flavor, email: rest.email, token: rest.token ?? '' }) : undefined,
    overrides: rest.overrides,
    customFields: rest.customFields,
    projects: rest.projects,
    epicTypeNames: rest.epicTypeNames,
    hierarchyLevels: rest.hierarchyLevels,
    timeoutMs: rest.timeoutMs,
    maxConcurrent: rest.maxConcurrent,
    log: (message) => console.warn(`[jira] ${message}`),
  });
  const jira = rest.readOnly ? readOnly(client) : rest.writeGroups ? writersOnly(client, rest.writeGroups) : client;

  if (rest.authMode === 'user') {
    const auth = new PerUserTokenAuth({
      directory: client,
      store,
      flavor: rest.flavor,
      secret: rest.sessionSecret ?? '',
      secureCookie: rest.secureCookie,
    });
    return { jira, auth, register: auth };
  }

  // Fail at startup, with a readable reason, rather than on the first page load.
  const account = await client.whoAmI();
  console.log(`Connected to Jira as ${account.name}.`);
  if (!rest.userHeader) {
    console.warn('Everyone using this app acts as that one Jira account (LACE_USER_HEADER is not set). See docs/JIRA_INTEGRATION.md, "Choosing how people sign in".');
  } else if (!rest.readOnly && !rest.writeGroups) {
    console.warn('Anyone who can open this app can change Jira with the permissions of that account (LACE_JIRA_WRITE_GROUPS is not set).');
  }
  if (!rest.projects) console.warn('The app can reach every project that account can (JIRA_PROJECTS is not set).');
  return { jira, auth: new ServiceAccountAuth({ directory: client, userHeader: rest.userHeader }) };
}

/** Settings may be kept in a `.env` file beside package.json; real environment variables win over it. */
function loadEnvFile(): void {
  const load = (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (typeof load === 'function' && existsSync('.env')) load.call(process, '.env');
}

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig();
  const store = new JsonFileStore(join(config.dataDir, 'app'));

  let jira: JiraClient;
  let auth: AuthProvider;
  let mock: MockJira | null = null;
  let signIn: PerUserTokenAuth | undefined;
  if (config.jira === 'mock') {
    mock = new MockJira({ dataFile: join(config.dataDir, 'mock-jira.json') });
    jira = mock;
    auth = new MockAuthProvider(() => mock!.listUsers());
  } else {
    ({ jira, auth, register: signIn } = await connectJira(config.rest!, store));
  }

  const app = buildApp({
    store,
    jira,
    auth,
    options: { forestCacheMs: config.forestCacheMs, adminUserIds: config.adminUserIds },
    webDir: config.webDir,
    logger: process.env.LACE_LOG === '1',
  });
  signIn?.register(app.server);

  // Demo structures belong to the demo data only; a real Jira starts empty.
  if (mock && (await app.structures.isEmpty())) {
    const owner = mock.listUsers()[0];
    if (owner) {
      const ctx = { user: owner };
      await seedDemoStructures(app.structures, mock, ctx, await mock.getMeta(ctx));
    }
  }

  const shutdown = async () => {
    await app.server.close();
    await store.flush();
    mock?.flush();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.server.listen({ port: config.port, host: config.host });
  const target = config.rest ? `${config.rest.baseUrl} (${config.rest.flavor}${config.rest.readOnly ? ', read-only' : ''})` : 'built-in demo data';
  console.log(`LACE server listening on http://${config.host}:${config.port} (Jira: ${target})`);
}

main().catch((err) => {
  // Configuration and connection problems are for the person starting the server: no stack trace needed.
  if (err instanceof ConfigError || (err instanceof Error && err.name === 'JiraError')) console.error(err.message);
  else console.error(err);
  process.exit(1);
});

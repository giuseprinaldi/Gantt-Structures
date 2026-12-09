/**
 * Server configuration, read once from the environment.
 * Every setting is listed with an explanation in .env.example.
 */
import { resolve } from 'node:path';
import type { FieldOverrides, Flavor } from './jira/rest/normalize';

/** Settings for a real Jira (LACE_JIRA=rest). */
export interface JiraRestConfig {
  baseUrl: string;
  flavor: Flavor;
  /**
   * 'service': one Jira credential from the environment acts for everybody.
   * 'user': each person signs in with their own Jira token.
   */
  authMode: 'service' | 'user';
  /** Service credential. Cloud: account e-mail + API token. Data Center: a personal access token (or username + password). */
  email?: string;
  token?: string;
  /** Service mode: request header in which a trusted reverse proxy names the signed-in person. */
  userHeader?: string;
  /** User mode: secret protecting stored tokens. */
  sessionSecret?: string;
  secureCookie: boolean;
  overrides: FieldOverrides;
  customFields?: string[];
  projects?: string[];
  epicTypeNames?: string[];
  /** Levels of issue types above epics, by name, from JIRA_HIERARCHY_TYPES. */
  hierarchyLevels?: Record<string, number>;
  /** Refuse every change to Jira. For a first, safe run against real data. */
  readOnly: boolean;
  /** When given, only members of these Jira groups may change Jira through the app. */
  writeGroups?: string[];
  timeoutMs?: number;
  maxConcurrent?: number;
  /** Extra certificate authorities (PEM) for a Jira behind a corporate CA. */
  caFile?: string;
}

export interface ServerConfig {
  port: number;
  host: string;
  /** Directory for app-owned data (and the mock Jira's state). */
  dataDir: string;
  /** Which Jira adapter to use: the built-in mock, or a real Jira over REST. */
  jira: 'mock' | 'rest';
  /** Present when `jira` is 'rest'. */
  rest?: JiraRestConfig;
  /** User ids with control over every structure. */
  adminUserIds: string[];
  /** How long a generated forest may be reused, in ms. */
  forestCacheMs: number;
  /** Directory of the built web app to serve, if it exists. */
  webDir: string;
}

/** Thrown for settings that are missing or wrong; the message lists every problem at once. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The server is not configured correctly:\n${problems.map((p) => `  - ${p}`).join('\n')}\nSee .env.example and docs/JIRA_INTEGRATION.md.`);
    this.name = 'ConfigError';
  }
}

const list = (value: string | undefined): string[] | undefined => {
  const items = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
};

const text = (value: string | undefined): string | undefined => value?.trim() || undefined;

function positiveInt(env: NodeJS.ProcessEnv, name: string, problems: string[]): number | undefined {
  const raw = text(env[name]);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    problems.push(`${name} must be a positive whole number, not "${raw}".`);
    return undefined;
  }
  return n;
}

export function loadRestConfig(env: NodeJS.ProcessEnv = process.env): JiraRestConfig {
  const problems: string[] = [];

  let baseUrl = text(env.JIRA_BASE_URL)?.replace(/\/+$/, '') ?? '';
  let host = '';
  if (!baseUrl) problems.push('JIRA_BASE_URL is not set. Use the address you open Jira at, e.g. https://jira.example.com.');
  else {
    try {
      const url = new URL(baseUrl);
      host = url.hostname;
      if (url.protocol !== 'https:' && host !== 'localhost' && host !== '127.0.0.1') {
        problems.push('JIRA_BASE_URL must start with https:// so credentials are not sent in the clear.');
      }
      baseUrl = url.origin + url.pathname.replace(/\/+$/, '');
    } catch {
      problems.push(`JIRA_BASE_URL is not a URL: "${baseUrl}".`);
    }
  }

  const flavorRaw = text(env.JIRA_FLAVOR)?.toLowerCase();
  let flavor: Flavor = 'datacenter';
  if (flavorRaw === 'cloud' || flavorRaw === 'datacenter') flavor = flavorRaw;
  else if (flavorRaw === 'server' || flavorRaw === 'dc') flavor = 'datacenter';
  else if (flavorRaw) problems.push(`JIRA_FLAVOR must be "cloud" or "datacenter", not "${flavorRaw}".`);
  else if (host.endsWith('.atlassian.net')) flavor = 'cloud';
  else problems.push('JIRA_FLAVOR is not set. Use "cloud" or "datacenter" (run `npm run jira:check` to find out which).');

  const authRaw = text(env.LACE_AUTH)?.toLowerCase() ?? 'service';
  const authMode = authRaw === 'user' ? 'user' : 'service';
  if (authRaw !== 'user' && authRaw !== 'service') problems.push(`LACE_AUTH must be "service" or "user", not "${authRaw}".`);

  const email = text(env.JIRA_EMAIL);
  const token = text(env.JIRA_TOKEN);
  const sessionSecret = text(env.LACE_SESSION_SECRET);
  if (authMode === 'service') {
    if (!token) problems.push('JIRA_TOKEN is not set. It holds the API token (Cloud) or personal access token (Data Center) the server uses.');
    if (flavor === 'cloud' && !email) problems.push('JIRA_EMAIL is not set. Jira Cloud needs the account e-mail together with the API token.');
  } else if (!sessionSecret || sessionSecret.length < 32) {
    problems.push('LACE_SESSION_SECRET must be set to at least 32 random characters when LACE_AUTH=user.');
  }

  // "Initiative=2, Theme=3": the level of each issue type above epics (epics are 1).
  let hierarchyLevels: Record<string, number> | undefined;
  for (const entry of list(env.JIRA_HIERARCHY_TYPES) ?? []) {
    const match = /^(.+?)\s*[=:]\s*(\d+)$/.exec(entry);
    const level = match ? Number(match[2]) : NaN;
    if (!match || level < 2 || level > 20) {
      problems.push(`JIRA_HIERARCHY_TYPES: "${entry}" should be an issue type name and its level, 2 or higher, such as Initiative=2.`);
      continue;
    }
    (hierarchyLevels ??= {})[match[1]!.trim()] = level;
  }

  const timeoutMs = positiveInt(env, 'JIRA_TIMEOUT_MS', problems);
  const maxConcurrent = positiveInt(env, 'JIRA_MAX_CONCURRENT', problems);
  if (problems.length) throw new ConfigError(problems);

  const overrides: FieldOverrides = {};
  const override = (key: keyof FieldOverrides, name: string) => {
    const value = text(env[name]);
    if (value) overrides[key] = value;
  };
  override('startDate', 'JIRA_FIELD_START_DATE');
  override('storyPoints', 'JIRA_FIELD_STORY_POINTS');
  override('sprint', 'JIRA_FIELD_SPRINT');
  override('epicLink', 'JIRA_FIELD_EPIC_LINK');
  override('parentLink', 'JIRA_FIELD_PARENT_LINK');
  override('epicName', 'JIRA_FIELD_EPIC_NAME');
  override('rank', 'JIRA_FIELD_RANK');

  return {
    baseUrl,
    flavor,
    authMode,
    email,
    token,
    userHeader: text(env.LACE_USER_HEADER),
    sessionSecret,
    secureCookie: env.LACE_COOKIE_SECURE !== '0',
    overrides,
    customFields: list(env.JIRA_CUSTOM_FIELDS),
    projects: list(env.JIRA_PROJECTS),
    epicTypeNames: list(env.JIRA_EPIC_TYPES),
    hierarchyLevels,
    readOnly: env.LACE_JIRA_READONLY === '1',
    writeGroups: list(env.LACE_JIRA_WRITE_GROUPS),
    timeoutMs,
    maxConcurrent,
    caFile: text(env.LACE_JIRA_CA_FILE),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const mode = text(env.LACE_JIRA)?.toLowerCase() ?? 'mock';
  if (mode !== 'mock' && mode !== 'rest') throw new ConfigError([`LACE_JIRA must be "mock" or "rest", not "${mode}".`]);
  const jira = mode;
  return {
    port: Number(env.PORT ?? 4400),
    host: env.HOST ?? '127.0.0.1',
    dataDir: resolve(env.LACE_DATA_DIR ?? 'data'),
    jira,
    ...(jira === 'rest' ? { rest: loadRestConfig(env) } : {}),
    adminUserIds: list(env.LACE_ADMINS) ?? [],
    // The mock answers instantly, so always regenerate; a real Jira should not be re-queried on every poll.
    forestCacheMs: Number(env.LACE_FOREST_CACHE_MS ?? (jira === 'mock' ? 0 : 15000)),
    webDir: resolve(env.LACE_WEB_DIR ?? 'dist/web'),
  };
}

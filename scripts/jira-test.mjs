// Runs the JiraClient contract suite against a real Jira. Usage: npm run test:jira
//
// Loads settings from .env (if present) and the environment. Reads only, unless
// LACE_JIRA_TEST_PROJECT names a sandbox project; then it also creates and edits
// issues there (and leaves them behind). See src/server/jira/rest/contract.live.test.ts.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (existsSync('.env') && typeof process.loadEnvFile === 'function') process.loadEnvFile('.env');

const result = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', 'src/server/jira/rest/contract.live.test.ts', '--testTimeout=60000', '--hookTimeout=120000', ...process.argv.slice(2)],
  { stdio: 'inherit', env: { ...process.env, LACE_JIRA_LIVE: '1' } },
);
process.exit(result.status ?? 1);

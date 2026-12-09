// Read-only connection check for a real Jira. Usage: npm run jira:check
//
// Loads settings from .env (if present) and the environment, then runs
// src/server/jira/rest/check.ts, which shares its code with the server.
// Changes nothing in Jira. Exit code 0 = connected, 1 = a check failed, 2 = settings missing.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (existsSync('.env') && typeof process.loadEnvFile === 'function') process.loadEnvFile('.env');

const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/jira/rest/check.ts'], { stdio: 'inherit', env: process.env });
process.exit(result.status ?? 1);

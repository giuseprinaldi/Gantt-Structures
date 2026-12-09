// Deletes everything the app has stored locally, so the next start begins fresh. Usage: npm run reset-data
//
// What goes: structures, views, history, sign-in sessions, and the demo Jira's data
// (which is recreated on the next start in demo mode). Nothing in a real Jira is touched.
// Stop the server first: a running server would write its in-memory state back.
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (existsSync('.env') && typeof process.loadEnvFile === 'function') process.loadEnvFile('.env');

const dir = resolve(process.env.LACE_DATA_DIR ?? 'data');

if (!existsSync(dir)) {
  console.log(`Nothing to remove: ${dir} does not exist.`);
  process.exit(0);
}

/** Every file under a directory, with sizes, for the report. */
function listFiles(folder, prefix = '') {
  const out = [];
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const stats = statSync(path);
    if (stats.isDirectory()) out.push(...listFiles(path, `${prefix}${name}/`));
    else out.push({ name: `${prefix}${name}`, bytes: stats.size });
  }
  return out;
}

const entries = readdirSync(dir);
if (!entries.length) {
  console.log(`Nothing to remove: ${dir} is already empty.`);
  process.exit(0);
}

console.log(`Removing the contents of ${dir}:`);
for (const file of listFiles(dir)) console.log(`  ${file.name}  (${Math.max(1, Math.round(file.bytes / 1024))} KB)`);
for (const name of entries) rmSync(join(dir, name), { recursive: true, force: true });
console.log('Done. Start the server again to begin with fresh data.');

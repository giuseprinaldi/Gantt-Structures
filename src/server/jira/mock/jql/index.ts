/**
 * JQL engine for the mock Jira adapter: parses a JQL query and evaluates it
 * against normalized issues held in memory. A real Jira evaluates JQL itself,
 * so nothing outside the mock adapter should import this.
 */
export { JqlError } from './errors';
export { compileJql, validateJql } from './evaluate';
export type { CompiledJql, JqlContext } from './evaluate';

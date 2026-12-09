/** A JQL query that cannot be parsed or evaluated. `position` is a 0-based offset into the query text. */
export class JqlError extends Error {
  position?: number;

  constructor(message: string, position?: number) {
    super(message);
    this.name = 'JqlError';
    if (position !== undefined) this.position = position;
  }
}

/**
 * Storage for everything the app owns (structures, views, preferences, history).
 * Nothing Jira-owned is stored here.
 *
 * The interface is a minimal document store so the backing can be swapped (for a
 * database, say) without touching the services. The default implementation keeps
 * each collection in memory and mirrors it to one JSON file, written atomically.
 * That is sound for a single server process, which is the supported deployment.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AppStore {
  get<T>(collection: string, id: string): Promise<T | undefined>;
  list<T>(collection: string): Promise<T[]>;
  put<T>(collection: string, id: string, doc: T): Promise<void>;
  delete(collection: string, id: string): Promise<void>;
  /** Writes anything still buffered. */
  flush(): Promise<void>;
}

export class MemoryStore implements AppStore {
  protected readonly collections = new Map<string, Map<string, unknown>>();

  protected collection(name: string): Map<string, unknown> {
    let c = this.collections.get(name);
    if (!c) this.collections.set(name, (c = new Map()));
    return c;
  }

  async get<T>(collection: string, id: string): Promise<T | undefined> {
    const doc = this.collection(collection).get(id);
    return doc === undefined ? undefined : (structuredClone(doc) as T);
  }

  async list<T>(collection: string): Promise<T[]> {
    return [...this.collection(collection).values()].map((d) => structuredClone(d) as T);
  }

  async put<T>(collection: string, id: string, doc: T): Promise<void> {
    this.collection(collection).set(id, structuredClone(doc));
    this.changed(collection);
  }

  async delete(collection: string, id: string): Promise<void> {
    if (this.collection(collection).delete(id)) this.changed(collection);
  }

  async flush(): Promise<void> {}

  protected changed(_collection: string): void {}
}

export class JsonFileStore extends MemoryStore {
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
  }

  protected override collection(name: string): Map<string, unknown> {
    let c = this.collections.get(name);
    if (!c) {
      c = new Map();
      const file = this.fileOf(name);
      if (existsSync(file)) {
        const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        for (const [id, doc] of Object.entries(data)) c.set(id, doc);
      }
      this.collections.set(name, c);
    }
    return c;
  }

  protected override changed(collection: string): void {
    this.dirty.add(collection);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writeDirty();
    }, 200);
    this.timer.unref();
  }

  override async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.writeDirty();
  }

  private fileOf(collection: string): string {
    return join(this.dir, `${collection.replace(/[^a-z0-9_-]/gi, '_')}.json`);
  }

  private writeDirty(): void {
    for (const name of this.dirty) {
      const file = this.fileOf(name);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.collection(name))));
      renameSync(tmp, file);
    }
    this.dirty.clear();
  }
}

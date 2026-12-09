/**
 * Saved views: named column sets that can be used with any structure.
 */
import { builtInViews } from '../../shared/defaults';
import type { ColumnSpec, ViewDoc } from '../../shared/types';
import type { JiraClient, RequestContext } from '../jira/client';
import type { AppStore } from '../store/store';
import { HttpError } from './errors';

const VIEWS = 'views';

export interface SaveViewRequest {
  name: string;
  shared: boolean;
  columns: ColumnSpec[];
}

export class ViewService {
  constructor(
    private readonly store: AppStore,
    private readonly jira: JiraClient,
  ) {}

  /** Built-in views first, then the user's own and everyone's shared views. */
  async list(ctx: RequestContext): Promise<ViewDoc[]> {
    const meta = await this.jira.getMeta(ctx);
    const stored = (await this.store.list<ViewDoc>(VIEWS))
      .filter((v) => v.shared || v.ownerId === ctx.user.id)
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...builtInViews(meta), ...stored];
  }

  async create(ctx: RequestContext, req: SaveViewRequest): Promise<ViewDoc> {
    const name = req.name.trim();
    if (!name) throw new HttpError(400, 'A view needs a name.');
    const view: ViewDoc = {
      id: `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name,
      ownerId: ctx.user.id,
      shared: req.shared,
      columns: req.columns,
      updatedAt: new Date().toISOString(),
    };
    await this.store.put(VIEWS, view.id, view);
    return view;
  }

  private async own(ctx: RequestContext, id: string): Promise<ViewDoc> {
    const view = await this.store.get<ViewDoc>(VIEWS, id);
    if (!view) throw new HttpError(id.startsWith('builtin-') ? 400 : 404, id.startsWith('builtin-') ? 'Built-in views cannot be changed. Save a copy instead.' : 'This view no longer exists.');
    if (view.ownerId !== ctx.user.id) throw new HttpError(403, 'Only the owner of a view can change it. Save a copy instead.');
    return view;
  }

  async update(ctx: RequestContext, id: string, req: Partial<SaveViewRequest>): Promise<ViewDoc> {
    const view = await this.own(ctx, id);
    if (req.name !== undefined) {
      const name = req.name.trim();
      if (!name) throw new HttpError(400, 'A view needs a name.');
      view.name = name;
    }
    if (req.shared !== undefined) view.shared = req.shared;
    if (req.columns !== undefined) view.columns = req.columns;
    view.updatedAt = new Date().toISOString();
    await this.store.put(VIEWS, id, view);
    return view;
  }

  async remove(ctx: RequestContext, id: string): Promise<void> {
    await this.own(ctx, id);
    await this.store.delete(VIEWS, id);
  }
}

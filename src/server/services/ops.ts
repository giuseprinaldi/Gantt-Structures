/**
 * Applies row operations to a structure.
 *
 * Manually placed rows live in the stored structure, so moving them just edits
 * the document. Generated rows are a picture of Jira data, so moving one means
 * changing the Jira data that put it there: dragging between groups sets the
 * grouped field, and dragging a child to another parent re-parents or re-links it.
 * A move that has no such meaning is refused with an explanation.
 */
import type { OpsResponse, Position, StructureOp } from '../../shared/api';
import { toWriteForm } from '../../shared/defaults';
import { parseGroupItem } from '../../shared/forest/ops';
import { buildTree, findNode, flattenTree, indexForest, topmostOf, walkTree } from '../../shared/forest/tree';
import type { ForestIndex, TreeNode } from '../../shared/forest/tree';
import type {
  FieldDef,
  ForestPayload,
  ForestRow,
  GeneratorItem,
  Issue,
  IssueLink,
  ItemId,
  JiraMeta,
  Status,
  StructureDoc,
} from '../../shared/types';
import { isEmptyValue, isIssueItem, issueItem, issueKeyOf, itemLocalId, itemType, valueKey, valueLabel } from '../../shared/values';
import type { FieldWrites, JiraClient, RequestContext } from '../jira/client';
import { HttpError } from './errors';

export interface OpsContext {
  jira: JiraClient;
  ctx: RequestContext;
  meta: JiraMeta;
  /** The forest as generated just before these operations. */
  forest: ForestPayload;
  /** Whether the caller may add and change generators. */
  canAutomate: boolean;
}

interface Working {
  doc: StructureDoc;
  /** Static rows (including generator rows) as a tree; flattened back into doc.rows at the end. */
  roots: TreeNode[];
  index: ForestIndex;
  env: OpsContext;
  response: OpsResponse;
  changed: boolean;
  fields: Map<string, FieldDef>;
}

const bad = (message: string) => new HttpError(400, message);

export async function applyOps(doc: StructureDoc, ops: StructureOp[], env: OpsContext): Promise<OpsResponse> {
  const w: Working = {
    doc,
    roots: buildTree(doc.rows),
    index: indexForest(env.forest.rows),
    env,
    response: { createdRowIds: [], createdIssueKeys: [], undoable: false, messages: [] },
    changed: false,
    fields: new Map(env.meta.fields.map((f) => [f.id, f])),
  };
  for (const op of ops) await applyOne(w, op);
  if (w.changed) {
    doc.rows = flattenTree(w.roots).map(({ id, depth, item }) => ({ id, depth, item }));
    w.response.undoable = true;
  }
  return w.response;
}

async function applyOne(w: Working, op: StructureOp): Promise<void> {
  switch (op.op) {
    case 'add': {
      const nodes = op.items.map((item) => newNode(w, item));
      insertStatic(w, nodes, op);
      return;
    }
    case 'addFolder': {
      const name = op.name.trim();
      if (!name) throw bad('A folder needs a name.');
      const id = `f${w.doc.nextId++}`;
      w.doc.items[id] = { type: 'folder', id, name };
      insertStatic(w, [newNode(w, `folder/${id}`)], op);
      return;
    }
    case 'addTask': {
      if (!String(op.fields.summary ?? '').trim()) throw bad('A task needs a summary.');
      const id = `t${w.doc.nextId++}`;
      w.doc.items[id] = { type: 'task', id, fields: { ...op.fields } };
      insertStatic(w, [newNode(w, `task/${id}`)], op);
      return;
    }
    case 'createIssue':
      return createIssue(w, op);
    case 'copy': {
      // Copies become manually placed rows showing the same items, keeping the selection's own nesting.
      const selected = new Set(op.rowIds.filter((id) => w.index.byId.has(id)));
      const copyOf = (id: string): TreeNode => {
        const row = w.index.byId.get(id)!;
        if (!['issue', 'folder', 'task'].includes(itemType(row.item))) throw bad('Only issues, folders and tasks can be copied.');
        const node = newNode(w, row.item);
        node.children = (w.index.children.get(id) ?? []).filter((c) => selected.has(c)).map(copyOf);
        return node;
      };
      insertStatic(w, topmostOf(w.index, selected).map(copyOf), op);
      return;
    }
    case 'move':
      return moveRows(w, op.rowIds, op);
    case 'remove':
      return removeRows(w, op.rowIds);
    case 'updateItem': {
      const local = w.doc.items[itemLocalId(op.item)];
      if (!local || local.type === 'generator') throw bad('That item cannot be edited here.');
      if (local.type === 'folder') {
        const name = (op.name ?? '').trim();
        if (!name) throw bad('A folder needs a name.');
        local.name = name;
      } else {
        const fields = { ...local.fields, ...(op.fields ?? {}) };
        if (!String(fields.summary ?? '').trim()) throw bad('A task needs a summary.');
        local.fields = fields;
      }
      w.changed = true;
      return;
    }
    case 'addGenerator': {
      requireAutomate(w);
      const id = `g${w.doc.nextId++}`;
      w.doc.items[id] = { type: 'generator', id, spec: op.spec };
      const node = newNode(w, `generator/${id}`);
      const parent = op.parentId === null ? null : findNode(w.roots, op.parentId);
      if (op.parentId !== null && !parent) throw bad('Automation can only be added at the top or under a manually placed row.');
      const list = parent ? parent.children : w.roots;
      // Generators sit together ahead of ordinary rows; their own order matters for grouping and sorting.
      let at = 0;
      while (at < list.length && itemType(list[at]!.item) === 'generator') at++;
      list.splice(at, 0, node);
      w.changed = true;
      return;
    }
    case 'updateGenerator': {
      requireAutomate(w);
      const gen = w.doc.items[op.id];
      if (gen?.type !== 'generator') throw new HttpError(404, 'That automation rule no longer exists.');
      if (op.spec) gen.spec = op.spec;
      if (op.disabled !== undefined) gen.disabled = op.disabled;
      w.changed = true;
      return;
    }
    case 'setNote': {
      const text = op.text.trim();
      if (text) w.doc.notes[op.item] = text;
      else delete w.doc.notes[op.item];
      w.changed = true;
      return;
    }
    case 'convertTask':
      return convertTask(w, op.item, op.projectKey, op.issueTypeId);
  }
}

function requireAutomate(w: Working): void {
  if (!w.env.canAutomate) throw new HttpError(403, 'You need Automate access to change automation in this structure.');
}

function newNode(w: Working, item: ItemId): TreeNode {
  const id = `s${w.doc.nextId++}`;
  w.response.createdRowIds.push(id);
  return { id, item, children: [] };
}

/** Inserts manually placed rows. The parent must itself be manually placed (or the top level). */
function insertStatic(w: Working, nodes: TreeNode[], pos: Position): void {
  if (!nodes.length) return;
  const parent = pos.parentId === null ? null : findNode(w.roots, pos.parentId);
  if (pos.parentId !== null && !parent) {
    throw bad('Rows can only be placed at the top level or under a manually placed row, not under a row produced by automation.');
  }
  if (parent && itemType(parent.item) === 'generator') throw bad('Rows cannot be placed under an automation rule.');
  const list = parent ? parent.children : w.roots;
  let at: number;
  if (pos.afterId === undefined) at = list.length;
  else if (pos.afterId === null) {
    at = 0;
    while (at < list.length && itemType(list[at]!.item) === 'generator') at++;
  } else {
    const i = list.findIndex((n) => n.id === pos.afterId);
    at = i < 0 ? list.length : i + 1;
  }
  list.splice(at, 0, ...nodes);
  w.changed = true;
}

function detachStatic(roots: TreeNode[], id: string): TreeNode | null {
  for (let i = 0; i < roots.length; i++) {
    if (roots[i]!.id === id) return roots.splice(i, 1)[0]!;
    const found = detachStatic(roots[i]!.children, id);
    if (found) return found;
  }
  return null;
}

async function moveRows(w: Working, rowIds: string[], pos: Position): Promise<void> {
  const ids = topmostOf(w.index, rowIds);
  // Generator rows are not part of the generated forest, so they are addressed by their stored row id.
  const generatorIds = rowIds.filter((id) => !w.index.byId.has(id) && findNode(w.roots, id));
  const staticIds = [...generatorIds, ...ids.filter((id) => !w.index.byId.get(id)!.origin)];
  const generatedIds = ids.filter((id) => w.index.byId.get(id)!.origin);

  if (staticIds.length) {
    if (generatorIds.length) requireAutomate(w);
    if (pos.parentId !== null) {
      const target = findNode(w.roots, pos.parentId);
      if (!target) throw bad('Manually placed rows can only be moved to the top level or under another manually placed row.');
      for (const id of staticIds) {
        const moving = findNode(w.roots, id);
        if (moving && (moving.id === target.id || findNode(moving.children, target.id))) {
          throw bad('A row cannot be moved into itself.');
        }
      }
    }
    const nodes: TreeNode[] = [];
    for (const id of staticIds) {
      if (id === pos.afterId) continue;
      const node = detachStatic(w.roots, id);
      if (node) nodes.push(node);
    }
    const before = w.response.createdRowIds.length;
    insertStatic(w, nodes, pos);
    w.response.createdRowIds.length = before;
  }

  for (const id of generatedIds) await moveGenerated(w, w.index.byId.get(id)!, pos.parentId);
}

function generatorOf(w: Working, id: string): GeneratorItem | undefined {
  const gen = w.doc.items[id];
  return gen?.type === 'generator' ? gen : undefined;
}

/** Enabled automation rules that apply to a row: those at the top level, and those placed in a row above it. */
function rulesInScope(w: Working, rowId: string | null): GeneratorItem[] {
  const above = new Set<string>();
  for (let id = rowId; id !== null; id = w.index.parent.get(id) ?? null) above.add(id);
  const found: GeneratorItem[] = [];
  const visit = (nodes: TreeNode[], inScope: boolean) => {
    for (const node of nodes) {
      if (itemType(node.item) !== 'generator') visit(node.children, above.has(node.id));
      else if (inScope) {
        const gen = generatorOf(w, itemLocalId(node.item));
        if (gen && !gen.disabled) found.push(gen);
      }
    }
  };
  visit(w.roots, true);
  return found;
}

/** The rule that would show an issue under a parent issue once Jira says it belongs there, if moves may change Jira. */
function parentRuleAt(w: Working, parentRowId: string): GeneratorItem | undefined {
  return rulesInScope(w, parentRowId).find(
    (g) => g.spec.kind === 'extend-children' && g.spec.mode !== 'subtasks' && g.spec.allowChanges !== false,
  );
}

/** The chain of group rows directly above a position, innermost first. */
function groupChain(w: Working, parentId: string | null): ForestRow[] {
  const chain: ForestRow[] = [];
  for (let id = parentId; id !== null; id = w.index.parent.get(id) ?? null) {
    const row = w.index.byId.get(id);
    if (!row || row.origin?.kind !== 'group') break;
    chain.push(row);
  }
  return chain;
}

async function moveGenerated(w: Working, row: ForestRow, newParentId: string | null): Promise<void> {
  const { jira, ctx, forest } = w.env;
  const origin = row.origin!;
  const oldParentId = w.index.parent.get(row.id) ?? null;
  const key = issueKeyOf(row.item);
  if (origin.kind === 'group' || !key) throw bad('Group rows cannot be moved; they follow the values of the issues in them.');
  if (oldParentId === newParentId) {
    throw bad('The order of these rows is set by automation (the insert query or a sort). Add a sort rule, or place rows manually, to control the order.');
  }
  const newParent = newParentId === null ? null : w.index.byId.get(newParentId);
  if (newParentId !== null && !newParent) throw bad('The place you dropped the row no longer exists. Refresh and try again.');
  const issue = forest.issues[key];
  if (!issue) throw bad(`${key} is no longer available.`);

  const oldParent = oldParentId === null ? null : w.index.byId.get(oldParentId)!;
  const underGroup = oldParent?.origin?.kind === 'group';
  const toGroup = newParent?.origin?.kind === 'group';

  if (underGroup || toGroup) {
    // Moving between groups: set each grouped field whose value differs between the two positions.
    const oldChain = groupChain(w, oldParentId);
    const newChain = groupChain(w, newParentId);
    const oldGens = oldChain.map((r) => r.origin!.gen).join('>');
    const newGens = newChain.map((r) => r.origin!.gen).join('>');
    if (oldGens !== newGens) throw bad('Drop the row onto a group of the same kind to change its value.');
    const writes: FieldWrites = {};
    const notes: string[] = [];
    let transitionTo: Status | null = null;
    for (let i = 0; i < newChain.length; i++) {
      const from = forest.groups[oldChain[i]!.item];
      const to = forest.groups[newChain[i]!.item];
      if (!from || !to || valueKey(from.value) === valueKey(to.value)) continue;
      const gen = generatorOf(w, newChain[i]!.origin!.gen);
      if (gen?.spec.kind === 'group-field' && gen.spec.allowChanges === false) {
        throw bad('This grouping does not allow changes by moving rows.');
      }
      const def = w.fields.get(to.fieldId);
      if (!def) throw bad('This grouping cannot be changed by moving rows.');
      if (def.kind === 'status') {
        if (isEmptyValue(to.value)) throw bad('An issue must have a status.');
        transitionTo = to.value as Status;
        continue;
      }
      if (!def.editable) throw bad(`"${def.name}" cannot be changed, so rows cannot be moved between its groups.`);
      if (def.array) {
        // Multi-value field: swap the old value for the new one, leaving the others alone.
        const current = (issue.fields[def.id] as unknown[] | null) ?? [];
        const kept = current.filter((v) => valueKey(v) !== valueKey(from.value));
        const next = isEmptyValue(to.value) ? [] : [...kept.filter((v) => valueKey(v) !== valueKey(to.value)), to.value];
        writes[def.id] = toWriteForm(def, next);
      } else {
        writes[def.id] = toWriteForm(def, to.value);
      }
      notes.push(`${def.name} → ${isEmptyValue(to.value) ? 'none' : valueLabel(to.value)}`);
    }
    if (Object.keys(writes).length) await jira.updateIssue(ctx, key, writes);
    if (transitionTo) {
      const detail = await jira.getIssueDetail(ctx, key);
      const transition = detail.transitions.find((t) => t.to.id === transitionTo!.id);
      if (!transition) throw bad(`${key} cannot move from "${(issue.fields.status as Status).name}" to "${transitionTo.name}" in its workflow.`);
      await jira.transitionIssue(ctx, key, transition.id);
      notes.push(`Status → ${transitionTo.name}`);
    }
    if (notes.length) w.response.messages.push(`${key}: ${notes.join(', ')}`);
    return;
  }

  if (origin.kind === 'extend') {
    const newParentKey = newParent ? issueKeyOf(newParent.item) : null;
    const gen = generatorOf(w, origin.gen);
    const locked = gen && 'allowChanges' in gen.spec && gen.spec.allowChanges === false;
    if (!newParentKey && newParentId === null && origin.relation === 'parent' && !(issue.fields.issuetype as { subtask: boolean }).subtask) {
      // Dropped at the top level: take the issue out from under its parent, provided an insert rule keeps it in the structure.
      if (locked) throw bad('This automation rule does not allow changes by moving rows.');
      let stays = false;
      for (const rule of rulesInScope(w, null)) {
        if (rule.spec.kind !== 'insert-jql') continue;
        try {
          if ((await jira.matchKeys(ctx, rule.spec.jql, [key])).length) stays = true;
        } catch {
          // A query Jira rejects inserts nothing.
        }
        if (stays) break;
      }
      if (!stays) {
        throw bad(`${key} is in this structure only because of its parent. Taking it out would remove it from the structure, so nothing was changed. Drop it onto another issue to move it there.`);
      }
      await jira.updateIssue(ctx, key, { parent: null });
      w.response.messages.push(`${key}: parent removed`);
      return;
    }
    if (!newParentKey) throw bad('This row is here because of its parent issue. Drop it onto another issue to move it there.');
    if (locked) throw bad('This automation rule does not allow changes by moving rows.');
    if (origin.relation === 'parent') {
      await jira.updateIssue(ctx, key, { parent: newParentKey });
      w.response.messages.push(`${key}: parent → ${newParentKey}`);
      return;
    }
    const oldParentKey = oldParent ? issueKeyOf(oldParent.item) : null;
    const oldLink = (issue.fields.issuelinks as IssueLink[] | undefined)?.find((l) => l.id === origin.linkId);
    if (!oldLink || !oldParentKey) throw bad('The link behind this row has changed. Refresh and try again.');
    // `oldLink.direction` is from the child's side: 'inward' means the parent row was the link's source.
    if (oldLink.direction === 'inward') await jira.createLink(ctx, oldLink.typeId, newParentKey, key);
    else await jira.createLink(ctx, oldLink.typeId, key, newParentKey);
    await jira.deleteLink(ctx, oldLink.id);
    w.response.messages.push(`${key}: link moved from ${oldParentKey} to ${newParentKey}`);
    return;
  }

  // An inserted issue dropped onto another issue: where a rule shows children under their parent, make it a child in Jira.
  const targetKey = newParent ? issueKeyOf(newParent.item) : null;
  if (origin.kind === 'insert' && targetKey && newParentId !== null && parentRuleAt(w, newParentId)) {
    await jira.updateIssue(ctx, key, { parent: targetKey });
    w.response.messages.push(`${key}: parent → ${targetKey}`);
    return;
  }

  throw bad('This row is placed by an insert rule. To move it elsewhere, place the issue manually or change the automation.');
}

async function removeRows(w: Working, rowIds: string[]): Promise<void> {
  const { jira, ctx, forest } = w.env;
  for (const id of rowIds) {
    const row = w.index.byId.get(id);
    if (!row) {
      // A generator row, or a row that is already gone.
      const node = findNode(w.roots, id);
      if (!node) continue;
      if (itemType(node.item) === 'generator') {
        requireAutomate(w);
        delete w.doc.items[itemLocalId(node.item)];
      }
      detachStatic(w.roots, id);
      w.changed = true;
      continue;
    }
    if (!row.origin) {
      const node = detachStatic(w.roots, id);
      if (node) {
        // Drop local items that are no longer shown anywhere.
        const stillUsed = new Set<ItemId>();
        walkTree(w.roots, (n) => stillUsed.add(n.item));
        walkTree([node], (n) => {
          if (!stillUsed.has(n.item) && !isIssueItem(n.item)) {
            delete w.doc.items[itemLocalId(n.item)];
            delete w.doc.notes[n.item];
          }
        });
        w.changed = true;
      }
      continue;
    }
    const key = issueKeyOf(row.item);
    if (row.origin.kind === 'extend' && key) {
      const gen = generatorOf(w, row.origin.gen);
      if (gen && 'allowChanges' in gen.spec && gen.spec.allowChanges === false) {
        throw bad('This automation rule does not allow changes by removing rows.');
      }
      if (row.origin.relation === 'link') {
        const link = (forest.issues[key]?.fields.issuelinks as IssueLink[] | undefined)?.find((l) => l.id === (row.origin as { linkId?: string }).linkId);
        if (!link) throw bad('The link behind this row has changed. Refresh and try again.');
        await jira.deleteLink(ctx, link.id);
        w.response.messages.push(`${key}: link to ${link.key} removed`);
      } else {
        await jira.updateIssue(ctx, key, { parent: null });
        w.response.messages.push(`${key}: removed from its parent`);
      }
      continue;
    }
    throw bad('This row is produced by automation and cannot be removed on its own. Change or filter the automation instead.');
  }
}

/**
 * Creates a Jira issue at a position, filling in whatever the position implies:
 * the grouped field values of the groups it sits in, and the parent when it is
 * created beneath an issue whose children are shown by an extender.
 */
async function createIssue(w: Working, op: Extract<StructureOp, { op: 'createIssue' }>): Promise<void> {
  const { jira, ctx, forest, meta } = w.env;
  const fields: FieldWrites = { ...op.fields };
  const parentRow = op.parentId === null ? null : w.index.byId.get(op.parentId) ?? null;
  const type = meta.issueTypes.find((t) => t.id === op.issueTypeId);

  for (const group of groupChain(w, op.parentId)) {
    const info = forest.groups[group.item];
    const def = info && w.fields.get(info.fieldId);
    if (!info || !def || !def.editable || isEmptyValue(info.value) || fields[def.id] !== undefined) continue;
    fields[def.id] = toWriteForm(def, def.array ? [info.value] : info.value);
  }
  const parentKey = parentRow ? issueKeyOf(parentRow.item) : null;
  const parentIssue = parentKey ? forest.issues[parentKey] : undefined;
  if (parentIssue && type && fields.parent === undefined) {
    const parentLevel = (parentIssue.fields.issuetype as { level: number }).level;
    if ((type.subtask && parentLevel === 0) || (!type.subtask && parentLevel === type.level + 1)) fields.parent = parentIssue.key;
  }

  const issue = await jira.createIssue(ctx, { projectKey: op.projectKey, issueTypeId: op.issueTypeId, fields });
  w.response.createdIssueKeys.push(issue.key);
  w.response.messages.push(`Created ${issue.key}`);

  // If the position is among manually placed rows, place the new issue there;
  // otherwise automation decides where it appears (or whether it appears at all).
  const staticParent = op.parentId === null || Boolean(findNode(w.roots, op.parentId));
  const shownByAutomation = staticParent && scopeHasGenerators(w, op.parentId) && !isStaticSibling(w, op);
  if (staticParent && !shownByAutomation) insertStatic(w, [newNode(w, issueItem(issue.key))], op);
}

/** True when insert/extend rules cover rows directly under this parent, so a new issue may show up by itself. */
function scopeHasGenerators(w: Working, parentId: string | null): boolean {
  const covers = (list: TreeNode[]) =>
    list.some((n) => {
      const gen = itemType(n.item) === 'generator' ? generatorOf(w, itemLocalId(n.item)) : undefined;
      return gen && !gen.disabled && gen.spec.kind.startsWith('insert');
    });
  return covers(parentId === null ? w.roots : findNode(w.roots, parentId)?.children ?? []);
}

/** True when the row is being created next to a manually placed sibling, a sign the user is building by hand. */
function isStaticSibling(w: Working, pos: Position): boolean {
  return typeof pos.afterId === 'string' && Boolean(findNode(w.roots, pos.afterId));
}

async function convertTask(w: Working, item: ItemId, projectKey: string, issueTypeId: string): Promise<void> {
  const { jira, ctx } = w.env;
  const task = w.doc.items[itemLocalId(item)];
  if (task?.type !== 'task') throw bad('Only local tasks can be converted to issues.');
  const writes: FieldWrites = {};
  for (const [fieldId, value] of Object.entries(task.fields)) {
    const def = w.fields.get(fieldId);
    if (def?.editable && !isEmptyValue(value)) writes[fieldId] = toWriteForm(def, value);
  }
  const issue: Issue = await jira.createIssue(ctx, { projectKey, issueTypeId, fields: writes });
  const newItem = issueItem(issue.key);
  walkTree(w.roots, (node) => {
    if (node.item === item) node.item = newItem;
  });
  // Carry over what was attached to the task.
  if (w.doc.notes[item]) {
    w.doc.notes[newItem] = w.doc.notes[item]!;
    delete w.doc.notes[item];
  }
  const g = w.doc.gantt;
  if (g.tasks[item]) {
    g.tasks[newItem] = g.tasks[item]!;
    delete g.tasks[item];
  }
  for (const dep of g.localDeps) {
    if (dep.source === item) dep.source = newItem;
    if (dep.target === item) dep.target = newItem;
  }
  delete w.doc.items[task.id];
  w.response.createdIssueKeys.push(issue.key);
  w.response.messages.push(`Converted to ${issue.key}`);
  w.changed = true;
}

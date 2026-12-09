import { describe, expect, it } from 'vitest';
import { indexForest } from '../forest/tree';
import { SjqlError, collectJql, evaluateSjql, parseSjql } from './index';

/**
 * The forest used throughout:
 *
 *   r1  folder  "Next release"
 *   r2    A-1   (epic)
 *   r3      A-2
 *   r4        A-3   (sub-task)
 *   r5      A-4
 *   r6    folder "Later ideas"
 *   r7  A-5
 *   r8    A-2   (the same issue a second time)
 *   r9  task  "Book the venue"
 *   r10 A-6
 */
const ROWS = [
  { id: 'r1', depth: 0, item: 'folder/f1' },
  { id: 'r2', depth: 1, item: 'issue/A-1' },
  { id: 'r3', depth: 2, item: 'issue/A-2' },
  { id: 'r4', depth: 3, item: 'issue/A-3' },
  { id: 'r5', depth: 2, item: 'issue/A-4' },
  { id: 'r6', depth: 1, item: 'folder/f2' },
  { id: 'r7', depth: 0, item: 'issue/A-5' },
  { id: 'r8', depth: 1, item: 'issue/A-2' },
  { id: 'r9', depth: 0, item: 'task/t1' },
  { id: 'r10', depth: 0, item: 'issue/A-6' },
];

const NAMES: Record<string, string> = {
  'folder/f1': 'Next release',
  'folder/f2': 'Later ideas',
  'task/t1': 'Book the venue',
  'issue/A-1': 'Checkout epic',
  'issue/A-2': 'Card form',
  'issue/A-3': 'Validate card number',
  'issue/A-4': 'Receipt email',
  'issue/A-5': 'Search',
  'issue/A-6': 'Standalone bug',
};

/** JQL fragments the fake Jira understands, by the keys they match. */
const JQL: Record<string, string[]> = {
  'type = Epic': ['A-1'],
  'status = Done': ['A-2', 'A-4'],
  'assignee is empty': ['A-3', 'A-6'],
  'labels in (a, "b]c")': ['A-5'],
  'cf[10010] = 1': ['A-6'],
};

const index = indexForest(ROWS);

function run(query: string): string[] {
  const matched = evaluateSjql(parseSjql(query), {
    index,
    matchesJql: (rowId, jql) => (JQL[jql] ?? []).includes(index.byId.get(rowId)!.item.slice(6)),
    nameOf: (rowId) => NAMES[index.byId.get(rowId)!.item] ?? '',
  });
  // Report in display order so expectations read like the forest.
  return ROWS.map((r) => r.id).filter((id) => matched.has(id));
}

describe('basic constraints', () => {
  it('matches issues by bracketed JQL, and only issues', () => {
    expect(run('[status = Done]')).toEqual(['r3', 'r5', 'r8']);
    expect(run('[type = Epic]')).toEqual(['r2']);
  });

  it('keeps brackets and quotes inside bracketed JQL intact', () => {
    expect(run('[cf[10010] = 1]')).toEqual(['r10']);
    expect(run('[labels in (a, "b]c")]')).toEqual(['r7']);
    expect([...collectJql(parseSjql('[cf[10010] = 1] or [labels in (a, "b]c")]'))]).toEqual([
      'cf[10010] = 1',
      'labels in (a, "b]c")',
    ]);
  });

  it('root, leaf and issue keys', () => {
    expect(run('root')).toEqual(['r1', 'r7', 'r9', 'r10']);
    expect(run('leaf')).toEqual(['r4', 'r5', 'r6', 'r8', 'r9', 'r10']);
    expect(run('A-2')).toEqual(['r3', 'r8']);
    expect(run('a-2, A-6')).toEqual(['r3', 'r8', 'r10']);
  });

  it('folder() matches folders by name, word prefix, exact text or pattern', () => {
    expect(run('folder(Next release)')).toEqual(['r1']);
    expect(run('folder(rel)')).toEqual(['r1']);
    expect(run('folder(ideas later)')).toEqual(['r6']);
    expect(run('folder(*)')).toEqual(['r1', 'r6']);
    expect(run('folder()')).toEqual(['r1', 'r6']);
    expect(run('folder(/^later/)')).toEqual(['r6']);
    expect(run('folder(release next extra)')).toEqual([]);
  });

  it('item() matches any item type by name', () => {
    expect(run('item(task, venue)')).toEqual(['r9']);
    expect(run('item(issue, card)')).toEqual(['r3', 'r4', 'r8']);
    expect(run('item(*, book)')).toEqual(['r9']);
    expect(run('item(folder, *)')).toEqual(['r1', 'r6']);
  });

  it('row_id picks rows directly', () => {
    expect(run('row_id r3')).toEqual(['r3']);
    expect(run('row_id r3, r9')).toEqual(['r3', 'r9']);
  });

  it('empty matches nothing on its own', () => {
    expect(run('empty')).toEqual([]);
  });
});

describe('relations with IN, IS and =', () => {
  it('child in: rows having such a child', () => {
    expect(run('child in [status = Done]')).toEqual(['r2', 'r7']);
    expect(run('children in [status = Done]')).toEqual(['r2', 'r7']);
    expect(run('child = A-3')).toEqual(['r3']);
    expect(run('child is A-3')).toEqual(['r3']);
  });

  it('parent in: rows whose parent matches', () => {
    expect(run('parent in [type = Epic]')).toEqual(['r3', 'r5']);
    expect(run('parent in folder(next)')).toEqual(['r2', 'r6']);
  });

  it('descendant and ancestor reach through every level', () => {
    expect(run('descendant in [assignee is empty]')).toEqual(['r1', 'r2', 'r3']);
    expect(run('ancestor in folder(next)')).toEqual(['r2', 'r3', 'r4', 'r5', 'r6']);
    expect(run('ancestor in A-1')).toEqual(['r3', 'r4', 'r5']);
  });

  it('sibling, prevSibling and nextSibling', () => {
    expect(run('sibling in A-4')).toEqual(['r3']);
    expect(run('prevSibling in A-2')).toEqual(['r5']);
    expect(run('nextSibling in A-4')).toEqual(['r3']);
    expect(run('nextSibling in folder(later)')).toEqual(['r2']);
  });

  it('the OrSelf forms include the row itself', () => {
    expect(run('descendantOrSelf in A-3')).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(run('ancestorOrSelf in A-1')).toEqual(['r2', 'r3', 'r4', 'r5']);
    expect(run('selfOrParent in A-1')).toEqual(['r2', 'r3', 'r5']);
  });

  it('the OrIssue forms include the row itself only when it is an issue', () => {
    // r1 is a folder, so it counts only through its children; r9 is a local task and never counts.
    expect(run('childOrIssue in (folder(next) or A-1 or item(task, *))')).toEqual(['r1', 'r2']);
    expect(run('childOrSelf in (folder(next) or A-1 or item(task, *))')).toEqual(['r1', 'r2', 'r9']);
  });

  it('self and issue', () => {
    expect(run('self in A-5')).toEqual(['r7']);
    expect(run('issue in (root)')).toEqual(['r7', 'r10']);
  });
});

describe('relations with OF', () => {
  it('returns the relatives themselves', () => {
    expect(run('child of root')).toEqual(['r2', 'r6', 'r8']);
    expect(run('child of A-1')).toEqual(['r3', 'r5']);
    expect(run('parent of A-3')).toEqual(['r3']);
    expect(run('descendant of A-1')).toEqual(['r3', 'r4', 'r5']);
    expect(run('ancestor of A-3')).toEqual(['r1', 'r2', 'r3']);
    expect(run('sibling of A-1')).toEqual(['r6']);
    expect(run('prevSibling of A-4')).toEqual(['r3']);
    expect(run('nextSibling of A-5')).toEqual(['r9']);
  });

  it('nests', () => {
    expect(run('child of child of root')).toEqual(['r3', 'r5']);
    expect(run('parent of parent of A-3')).toEqual(['r2']);
    expect(run('descendant of child of folder(next)')).toEqual(['r3', 'r4', 'r5']);
    expect(run('child of (root and [labels in (a, "b]c")])')).toEqual(['r8']);
  });

  it('OrSelf with OF adds the starting rows', () => {
    expect(run('descendantOrSelf of A-1')).toEqual(['r2', 'r3', 'r4', 'r5']);
    expect(run('childOrSelf of folder(next)')).toEqual(['r1', 'r2', 'r6']);
  });
});

describe('negation', () => {
  it('NOT IN, IS NOT and != mean "has no such relative"', () => {
    const expected = ['r1', 'r2', 'r4', 'r6', 'r7', 'r8', 'r9', 'r10'];
    expect(run('parent not in [type = Epic]')).toEqual(expected);
    expect(run('parent is not [type = Epic]')).toEqual(expected);
    expect(run('parent != [type = Epic]')).toEqual(expected);
  });

  it('NOT negates a whole term', () => {
    expect(run('not root')).toEqual(['r2', 'r3', 'r4', 'r5', 'r6', 'r8']);
    expect(run('not not root')).toEqual(run('root'));
    expect(run('not child in [status = Done]')).toEqual(['r1', 'r3', 'r4', 'r5', 'r6', 'r8', 'r9', 'r10']);
  });

  it('"is empty" asks whether any such relative exists', () => {
    expect(run('child is empty')).toEqual(run('leaf'));
    expect(run('parent is empty')).toEqual(run('root'));
    expect(run('child is not empty')).toEqual(['r1', 'r2', 'r3', 'r7']);
    expect(run('sibling is empty')).toEqual(['r4', 'r8']);
    expect(run('prevSibling is empty')).toEqual(['r1', 'r2', 'r3', 'r4', 'r8']);
  });
});

describe('combining', () => {
  it('AND binds tighter than OR', () => {
    expect(run('root and leaf or A-3')).toEqual(['r4', 'r9', 'r10']);
    expect(run('A-3 or root and leaf')).toEqual(['r4', 'r9', 'r10']);
    expect(run('(A-3 or root) and leaf')).toEqual(['r4', 'r9', 'r10']);
    expect(run('A-3 or A-5 and leaf')).toEqual(['r4']);
    expect(run('(A-3 or A-5) and leaf')).toEqual(['r4']);
    expect(run('A-5 or A-3 and root')).toEqual(['r7']);
    expect(run('(A-5 or A-3) and leaf')).toEqual(['r4']);
  });

  it('NOT binds tighter than AND', () => {
    expect(run('not root and leaf')).toEqual(['r4', 'r5', 'r6', 'r8']);
    expect(run('not (root and leaf)')).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']);
  });

  it('a relation takes one operand; parentheses widen it', () => {
    expect(run('child of root and leaf')).toEqual(['r6', 'r8']);
    expect(run('child of (root and leaf)')).toEqual([]);
  });

  it('keywords are case-insensitive', () => {
    expect(run('ROOT AND Leaf')).toEqual(run('root and leaf'));
    expect(run('Child OF Root')).toEqual(run('child of root'));
    expect(run('PARENT NOT IN [type = Epic]')).toEqual(run('parent not in [type = Epic]'));
  });

  it('answers the examples in the module header', () => {
    expect(run('descendant of A-1 and [assignee is empty]')).toEqual(['r4']);
    expect(run('root and descendants in [status = Done]')).toEqual(['r1', 'r7']);
    expect(run('[status = Done] and parent not in [type = Epic]')).toEqual(['r8']);
  });
});

describe('collectJql', () => {
  it('returns each distinct fragment once, wherever it sits', () => {
    const query = parseSjql('[status = Done] and not child in ([type = Epic] or parent of [status = Done])');
    expect([...collectJql(query)].sort()).toEqual(['status = Done', 'type = Epic']);
    expect([...collectJql(parseSjql('root and leaf'))]).toEqual([]);
  });
});

describe('errors', () => {
  const messageOf = (query: string): string => {
    try {
      parseSjql(query);
    } catch (err) {
      expect(err).toBeInstanceOf(SjqlError);
      return (err as Error).message;
    }
    throw new Error(`"${query}" parsed, but should not have`);
  };

  it('explains what is wrong', () => {
    expect(messageOf('')).toBe('The query is empty.');
    expect(messageOf('   ')).toBe('The query is empty.');
    expect(messageOf('[status = Done')).toBe('Missing closing "]".');
    expect(messageOf('folder("abc)')).toBe('Missing closing quote.');
    expect(messageOf('(root and leaf')).toBe('Expected ")".');
    expect(messageOf('root leaf')).toBe('Unexpected "leaf".');
    expect(messageOf('root and')).toBe('Unexpected "end of query".');
    expect(messageOf('bogus')).toBe('Unknown term "bogus".');
    expect(messageOf('child of')).toBe('Unexpected "end of query".');
    expect(messageOf('folder(abc')).toBe('Missing ")".');
    expect(messageOf('item()')).toBe('item() needs a type.');
    expect(messageOf('row_id')).toBe('row_id needs a row id.');
  });

  it('reports where the problem is', () => {
    try {
      parseSjql('root and [status = Done');
      throw new Error('should not parse');
    } catch (err) {
      expect((err as SjqlError).position).toBe(9);
    }
  });

  it('a relation word without an operator is not a term', () => {
    expect(messageOf('child')).toBe('Unknown term "child".');
    expect(messageOf('parent root')).toBe('Unknown term "parent".');
  });
});

/**
 * Writes the Gantt chart as Microsoft Project XML (the "MSPDI" format that
 * Project opens through File > Open, file type "XML format").
 *
 * Elements are written in the order the schema lists them. Durations assume
 * the eight-hour day declared in the file's header.
 */
import { fromDay, weekday } from '../../shared/dates';
import type { GanttModel, GanttTask } from '../../shared/gantt/model';
import type { DependencyType, ForestRow } from '../../shared/types';
import { issueKeyOf, itemType } from '../../shared/values';
import type { ForestStage } from '../derive';
import { escapeXml } from './xlsx';

const HOURS_PER_DAY = 8;
const DAY_START = 'T08:00:00';
const DAY_END = 'T17:00:00';

/** Project's codes for dependency types. */
const LINK_TYPE: Record<DependencyType, number> = { FF: 0, FS: 1, SF: 2, SS: 3 };
/**
 * Lag is stored in tenths of a minute. Lag in this app is counted in calendar
 * days, which Project calls elapsed days: 24 hours each, format code 8 ("ed").
 */
export const LAG_UNITS_PER_DAY = 24 * 60 * 10;
const LAG_FORMAT_ELAPSED_DAYS = 8;
/** "Start no earlier than": keeps a task where it was planned without stopping its predecessors from pushing it later. */
const CONSTRAINT_START_NO_EARLIER = 4;
const DURATION_FORMAT_DAYS = 7;

const tag = (name: string, value: string | number): string => `<${name}>${typeof value === 'number' ? value : escapeXml(value)}</${name}>`;

function duration(hours: number): string {
  return `PT${hours}H0M0S`;
}

interface Entry {
  uid: number;
  row: ForestRow;
  task: GanttTask | undefined;
  summary: boolean;
  outlineNumber: string;
}

/** The weekly pattern and the holidays inside the plan, read back from the working calendar. */
function calendarXml(model: GanttModel, from: number | null, to: number | null): string {
  const anchor = from ?? 0;
  const worked = new Array<boolean>(8).fill(false);
  // A weekday is worked if it is worked in any week of the year around the plan; a holiday cannot hide it for that long.
  for (let day = anchor; day < anchor + 371; day++) if (model.calendar.isWorking(day)) worked[weekday(day)] = true;
  const shifts =
    '<WorkingTimes>' +
    '<WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime>' +
    '<WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime>' +
    '</WorkingTimes>';
  let weekDays = '';
  // Project numbers the days of the week from Sunday = 1.
  for (let dayType = 1; dayType <= 7; dayType++) {
    const iso = dayType === 1 ? 7 : dayType - 1;
    weekDays += `<WeekDay>${tag('DayType', dayType)}${tag('DayWorking', worked[iso] ? 1 : 0)}${worked[iso] ? shifts : ''}</WeekDay>\n`;
  }
  let exceptions = '';
  if (from !== null && to !== null) {
    for (let day = from; day <= to && day - from < 3660; day++) {
      if (!worked[weekday(day)] || model.calendar.isWorking(day)) continue;
      const iso = fromDay(day);
      exceptions +=
        '<Exception>' +
        tag('EnteredByOccurrences', 0) +
        `<TimePeriod>${tag('FromDate', `${iso}T00:00:00`)}${tag('ToDate', `${iso}T23:59:00`)}</TimePeriod>` +
        tag('Occurrences', 1) +
        tag('Name', 'Non-working day') +
        tag('Type', 1) +
        tag('DayWorking', 0) +
        '</Exception>\n';
    }
  }
  return (
    '<Calendars>\n<Calendar>\n' +
    tag('UID', 1) +
    tag('Name', 'Standard') +
    tag('IsBaseCalendar', 1) +
    tag('BaseCalendarUID', -1) +
    `\n<WeekDays>\n${weekDays}</WeekDays>\n` +
    (exceptions ? `<Exceptions>\n${exceptions}</Exceptions>\n` : '') +
    '</Calendar>\n</Calendars>\n'
  );
}

export function toMsProjectXml(args: {
  title: string;
  /** The rows to export, in display order. */
  rows: ForestRow[];
  stage: ForestStage;
  model: GanttModel;
  /** Percent complete (0..100) by row id. */
  progress: Map<string, number>;
}): string {
  const { stage, model } = args;
  const rows = args.rows.filter((r) => itemType(r.item) !== 'generator');

  // Number the rows the way Project does: 1, 1.1, 1.2, 2, ...
  const entries: Entry[] = [];
  const counters: number[] = [];
  rows.forEach((row, i) => {
    const depth = Math.max(0, row.depth);
    // Going back up the tree forgets the numbering of the levels left behind.
    counters.length = Math.min(counters.length, depth + 1);
    for (let d = 0; d < depth; d++) counters[d] ??= 1;
    counters[depth] = (counters[depth] ?? 0) + 1;
    entries.push({
      uid: i + 1,
      row,
      task: model.tasks.get(model.taskOfRow.get(row.id) ?? ''),
      summary: (rows[i + 1]?.depth ?? -1) > row.depth,
      outlineNumber: counters.slice(0, depth + 1).join('.'),
    });
  });

  // A task shown on several rows is linked through its first row.
  const firstEntry = new Map<string, Entry>();
  for (const entry of entries) if (entry.task && !firstEntry.has(entry.task.id)) firstEntry.set(entry.task.id, entry);
  const isAncestor = (ancestor: string, rowId: string): boolean => {
    for (let p = stage.index.parent.get(rowId) ?? null; p !== null; p = stage.index.parent.get(p) ?? null) if (p === ancestor) return true;
    return false;
  };
  const predecessors = new Map<number, string[]>();
  for (const dep of model.deps) {
    if (dep.soft) continue;
    const source = firstEntry.get(dep.source);
    const target = firstEntry.get(dep.target);
    if (!source || !target || source === target) continue;
    // Project refuses a link between a summary task and its own subtasks, and a link that drives a summary task's finish.
    if (isAncestor(source.row.id, target.row.id) || isAncestor(target.row.id, source.row.id)) continue;
    if (target.summary && (dep.type === 'FF' || dep.type === 'SF')) continue;
    const list = predecessors.get(target.uid) ?? [];
    list.push(
      '<PredecessorLink>' +
        tag('PredecessorUID', source.uid) +
        tag('Type', LINK_TYPE[dep.type]) +
        tag('CrossProject', 0) +
        tag('LinkLag', Math.round(dep.lag * LAG_UNITS_PER_DAY)) +
        tag('LagFormat', LAG_FORMAT_ELAPSED_DAYS) +
        '</PredecessorLink>',
    );
    predecessors.set(target.uid, list);
  }

  let first: number | null = null;
  let last: number | null = null;
  const tasks: string[] = [];
  for (const entry of entries) {
    const { row, task } = entry;
    const key = issueKeyOf(row.item);
    const summary = stage.src.summary(row.item);
    const name = (key ? `${key} ${summary}` : summary).trim() || '(untitled)';
    const manual = task ? task.mode === 'manual' || task.mode === 'locked' : false;
    const milestone = Boolean(task?.milestone);
    // A task with one date is a one-day task on that date; a task with none is left for Project to place.
    const start = task ? task.start ?? task.end : null;
    const end = task ? task.end ?? task.start : null;
    const dated = start !== null && end !== null && end >= start;
    let startText = '';
    let finishText = '';
    let durationText = '';
    if (dated) {
      first = first === null ? start : Math.min(first, start);
      last = last === null ? end : Math.max(last, end);
      startText = `${fromDay(milestone ? end : start)}${DAY_START}`;
      finishText = milestone ? startText : `${fromDay(end)}${DAY_END}`;
      const days = milestone ? 0 : Math.max(1, model.calendar.workingDaysBetween(start, end));
      durationText = duration(days * HOURS_PER_DAY);
    }
    const percent = Math.max(0, Math.min(100, Math.round(args.progress.get(row.id) ?? 0)));

    let xml = '<Task>\n';
    xml += tag('UID', entry.uid) + tag('ID', entry.uid) + tag('Name', name.slice(0, 255)) + tag('Active', 1) + tag('Manual', manual ? 1 : 0);
    xml += tag('Type', 0) + tag('IsNull', 0);
    xml += tag('WBS', entry.outlineNumber) + tag('OutlineNumber', entry.outlineNumber) + tag('OutlineLevel', Math.max(0, row.depth) + 1);
    if (dated) {
      xml += tag('Start', startText) + tag('Finish', finishText) + tag('Duration', durationText);
      if (manual) xml += tag('ManualStart', startText) + tag('ManualFinish', finishText) + tag('ManualDuration', durationText);
      xml += tag('DurationFormat', DURATION_FORMAT_DAYS);
    }
    xml += tag('Milestone', milestone ? 1 : 0) + tag('Summary', entry.summary ? 1 : 0);
    xml += tag('PercentComplete', percent);
    if (dated && !manual && !entry.summary) {
      xml += tag('ConstraintType', CONSTRAINT_START_NO_EARLIER) + tag('ConstraintDate', startText);
    }
    xml += `\n${(predecessors.get(entry.uid) ?? []).join('\n')}`;
    tasks.push(`${xml.trimEnd()}\n</Task>`);
  }

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Project xmlns="http://schemas.microsoft.com/project">\n' +
    tag('SaveVersion', 14) +
    tag('Name', args.title) +
    tag('Title', args.title) +
    tag('ScheduleFromStart', 1) +
    (first !== null ? tag('StartDate', `${fromDay(first)}${DAY_START}`) : '') +
    tag('CalendarUID', 1) +
    tag('DefaultStartTime', '08:00:00') +
    tag('DefaultFinishTime', '17:00:00') +
    tag('MinutesPerDay', HOURS_PER_DAY * 60) +
    tag('MinutesPerWeek', HOURS_PER_DAY * 60 * 5) +
    tag('DaysPerMonth', 20) +
    tag('NewTasksAreManual', 0) +
    '\n' +
    calendarXml(model, first, last) +
    `<Tasks>\n${tasks.join('\n')}\n</Tasks>\n` +
    '</Project>\n'
  );
}

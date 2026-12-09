/**
 * Small building blocks shared across the interface: icons, dialogs, menus,
 * and the visual forms of common Jira values.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { IssueType, Priority, Status, User } from '../shared/types';
import { useApp } from './store';

const ICONS = {
  chevronRight: 'M6 3.5 10.5 8 6 12.5',
  chevronDown: 'M3.5 6 8 10.5 12.5 6',
  plus: 'M8 3v10M3 8h10',
  x: 'M4 4l8 8M12 4l-8 8',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zm3.6-1.4L14 14',
  filter: 'M2.5 3.5h11L9.5 8.5v4l-3 1v-5z',
  sort: 'M4.5 3v10m0 0L2 10.5M4.5 13 7 10.5M11.5 13V3m0 0L9 5.5M11.5 3 14 5.5',
  group: 'M2.5 3.5h11M5 8h8.5M5 12.5h8.5M2.5 7v6',
  folder: 'M2 4.5a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z',
  bolt: 'M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z',
  columns: 'M2.5 3h11v10h-11zM6.2 3v10M9.8 3v10',
  settings: 'M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M12.4 3.6l-1.2 1.2M4.8 11.2l-1.2 1.2',
  star: 'M8 2l1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3 4.3 13.3l.8-4.1L2 6.3l4.2-.5z',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5M6.8 7v4M9.2 7v4',
  copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7',
  undo: 'M5.5 3 2.5 6l3 3M2.5 6h7a3.5 3.5 0 0 1 0 7H6',
  redo: 'M10.5 3l3 3-3 3M13.5 6h-7a3.5 3.5 0 0 0 0 7H10',
  indent: 'M2.5 3.5h11M7.5 8h6M7.5 12.5h6M2.5 6.5 5 8.5l-2.5 2',
  outdent: 'M2.5 3.5h11M7.5 8h6M7.5 12.5h6M5 6.5 2.5 8.5l2.5 2',
  up: 'M8 13V3M8 3 4 7M8 3l4 4',
  down: 'M8 3v10M8 13l-4-4M8 13l4-4',
  gantt: 'M2 3.5h6M5 8h7M8 12.5h6',
  panel: 'M2.5 3h11v10h-11zM10 3v10',
  history: 'M8 4.5V8l2.5 1.5M2.5 8a5.5 5.5 0 1 0 1.7-4M2.5 2.5v2.7h2.7',
  download: 'M8 2.5v8M8 10.5 5 7.5M8 10.5l3-3M3 13.5h10',
  link: 'M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1',
  flag: 'M3.5 14V2.5M3.5 3h8l-1.5 2.5L11.5 8h-8',
  calendar: 'M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5v3M10.5 2.5v3',
  lock: 'M4 7.5h8v6H4zM5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2',
  check: 'M3 8.5 6.5 12 13 4.5',
  warning: 'M8 2.5 14 13H2zM8 6.5v3M8 11.2v.3',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  sun: 'M8 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1',
  moon: 'M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z',
  grip: 'M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01',
  refresh: 'M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3',
  info: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.5v3.5M8 5v.3',
  scissors: 'M4.5 6.5a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4zM4.5 12.9a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4zM5.8 5.8 13.5 12M5.8 10.2 13.5 4',
  clipboard: 'M5.5 3h-2v10.5h9V3h-2M5.5 2h5v2.5h-5z',
  expandAll: 'M4 6 8 2.5 12 6M4 10l4 3.5 4-3.5',
  collapseAll: 'M4 2.5 8 6l4-3.5M4 13.5 8 10l4 3.5',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  note: 'M3 2.5h7l3 3v8H3zM10 2.5v3h3M5.5 8.5h5M5.5 11h3',
  home: 'M2.5 7.5 8 2.5l5.5 5M4 6.5v7h8v-7',
  users: 'M6 7.5A2.5 2.5 0 1 0 6 2.5a2.5 2.5 0 0 0 0 5zM1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M11 7.3a2.3 2.3 0 0 0 0-4.6M12 9.7c1.5.4 2.5 1.7 2.5 3.8',
  target: 'M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  zoomIn: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zm3.6-1.4L14 14M7 5v4M5 7h4',
  zoomOut: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zm3.6-1.4L14 14M5 7h4',
  fit: 'M2.5 5.5v-3h3M13.5 5.5v-3h-3M2.5 10.5v3h3M13.5 10.5v3h-3',
  play: 'M5 3.5v9l7-4.5z',
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={`icon${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export function IconButton(props: {
  icon: IconName;
  label: string;
  onClick?: (e: React.MouseEvent) => void;
  disabled?: boolean;
  active?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`icon-btn${props.active ? ' is-active' : ''}${props.className ? ` ${props.className}` : ''}`}
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('[autofocus], input, select, textarea, button:not(.dialog-close)');
    // A field marked autoFocus has already taken focus; leave it there.
    if (!ref.current?.contains(document.activeElement)) first?.focus();
    return () => previous?.focus?.();
  }, []);
  return createPortal(
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div
        ref={ref}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        style={{ width: props.width ?? 520 }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            props.onClose();
          }
        }}
      >
        <header className="dialog-head">
          <h2>{props.title}</h2>
          <IconButton icon="x" label="Close" className="dialog-close" onClick={props.onClose} />
        </header>
        <div className="dialog-body">{props.children}</div>
        {props.footer && <footer className="dialog-foot">{props.footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

export function Field(props: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span className="field-hint">{props.hint}</span>}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Popover menu
// ---------------------------------------------------------------------------

export interface MenuItem {
  label: string;
  icon?: IconName;
  onSelect?: () => void;
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
  hint?: string;
  separator?: boolean;
  heading?: boolean;
  /** A row of colour choices in place of a single item; `className` gives each its colour. */
  swatches?: { label: string; className: string; selected?: boolean; onSelect: () => void }[];
}

/** A floating panel anchored to a point or element, closed by clicking elsewhere or pressing Escape. */
export function Popover(props: {
  anchor: { x: number; y: number } | HTMLElement;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  align?: 'left' | 'right';
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = props.anchor instanceof HTMLElement ? props.anchor.getBoundingClientRect() : null;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let x = rect ? (props.align === 'right' ? rect.right - w : rect.left) : (props.anchor as { x: number }).x;
    let y = rect ? rect.bottom + 4 : (props.anchor as { y: number }).y;
    x = Math.max(8, Math.min(x, window.innerWidth - w - 8));
    if (y + h > window.innerHeight - 8) y = Math.max(8, (rect ? rect.top - 4 : y) - h);
    setStyle({ left: x, top: y });
  }, [props.anchor, props.align]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) props.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose();
    };
    // Registered after the opening click has finished, so it does not close the menu it opened.
    const t = setTimeout(() => {
      document.addEventListener('mousedown', onDown, true);
      document.addEventListener('keydown', onKey, true);
    }, 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [props.onClose]);
  return createPortal(
    <div ref={ref} className={`popover${props.className ? ` ${props.className}` : ''}`} style={style}>
      {props.children}
    </div>,
    document.body,
  );
}

export function Menu(props: { anchor: { x: number; y: number } | HTMLElement; items: MenuItem[]; onClose: () => void; align?: 'left' | 'right' }) {
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} className="menu" align={props.align}>
      <ul role="menu">
        {props.items.map((item, i) =>
          item.separator ? (
            <li key={i} className="menu-sep" role="separator" />
          ) : item.swatches ? (
            <li key={i} className="menu-swatches" role="none">
              {item.swatches.map((sw) => (
                <button
                  key={sw.label}
                  type="button"
                  role="menuitemradio"
                  aria-checked={!!sw.selected}
                  aria-label={sw.label}
                  title={sw.label}
                  className={`menu-swatch ${sw.className}${sw.selected ? ' is-selected' : ''}`}
                  onClick={() => {
                    props.onClose();
                    sw.onSelect();
                  }}
                />
              ))}
            </li>
          ) : item.heading ? (
            <li key={i} className="menu-heading">
              {item.label}
            </li>
          ) : (
            <li key={i} role="none">
              <button
                type="button"
                role="menuitem"
                className={`menu-item${item.danger ? ' is-danger' : ''}`}
                disabled={item.disabled}
                onClick={() => {
                  props.onClose();
                  item.onSelect?.();
                }}
              >
                <span className="menu-icon">
                  {item.checked ? <Icon name="check" /> : item.icon ? <Icon name={item.icon} /> : null}
                </span>
                <span className="menu-label">{item.label}</span>
                {item.hint && <span className="menu-hint">{item.hint}</span>}
              </button>
            </li>
          ),
        )}
      </ul>
    </Popover>
  );
}

/** A button that opens a menu beneath itself. */
export function MenuButton(props: {
  label?: string;
  icon?: IconName;
  title?: string;
  items: MenuItem[] | (() => MenuItem[]);
  className?: string;
  disabled?: boolean;
  align?: 'left' | 'right';
  active?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        className={`${props.className ?? 'btn'}${props.active ? ' is-active' : ''}`}
        title={props.title ?? props.label}
        aria-label={props.title ?? props.label}
        aria-haspopup="menu"
        disabled={props.disabled}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        {props.icon && <Icon name={props.icon} />}
        {props.label && <span>{props.label}</span>}
        {props.label && <Icon name="chevronDown" size={12} />}
      </button>
      {anchor && (
        <Menu
          anchor={anchor}
          align={props.align}
          items={typeof props.items === 'function' ? props.items() : props.items}
          onClose={() => setAnchor(null)}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Value renderers
// ---------------------------------------------------------------------------

const AVATAR_HUES = [172, 215, 262, 322, 12, 38, 95, 195];

function hueOf(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return AVATAR_HUES[h % AVATAR_HUES.length]!;
}

export function Avatar({ user, size = 20 }: { user: Pick<User, 'id' | 'name'>; size?: number }) {
  const initials = user.name
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, fontSize: size * 0.42, ['--hue' as string]: hueOf(user.id || user.name) }}
      title={user.name}
    >
      {initials}
    </span>
  );
}

export function StatusLozenge({ status }: { status: Pick<Status, 'name' | 'category'> }) {
  return <span className={`lozenge lozenge-${status.category}`}>{status.name}</span>;
}

const TYPE_SHAPES: Record<string, { color: string; d: string }> = {
  /** Three levels above epics and higher: a diamond. */
  theme: { color: 'var(--type-theme)', d: 'M8 3.5 12.5 8 8 12.5 3.5 8z' },
  /** Two levels above stories: a flag. */
  initiative: { color: 'var(--type-initiative)', d: 'M5 13V3.5h6L9.5 6 11 8.5H5' },
  epic: { color: 'var(--type-epic)', d: 'M9 2.5 4.5 8.5H8l-1 5 4.5-6H8z' },
  story: { color: 'var(--type-story)', d: 'M5 3h6v10l-3-2.5L5 13z' },
  task: { color: 'var(--type-task)', d: 'M4.5 8.5 7 11l4.5-5.5' },
  bug: { color: 'var(--type-bug)', d: 'M8 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z' },
  subtask: { color: 'var(--type-task)', d: 'M4 4h4v4H4zM8 8h4v4H8z' },
};

export function TypeIcon({ type }: { type: Pick<IssueType, 'name' | 'subtask' | 'level'> }) {
  const name = type.name.toLowerCase();
  const shape = type.subtask
    ? TYPE_SHAPES.subtask!
    : type.level >= 3
      ? TYPE_SHAPES.theme!
      : type.level === 2
        ? TYPE_SHAPES.initiative!
        : type.level === 1
          ? TYPE_SHAPES.epic!
      : name.includes('bug') || name.includes('defect')
        ? TYPE_SHAPES.bug!
        : name.includes('story')
          ? TYPE_SHAPES.story!
          : TYPE_SHAPES.task!;
  return (
    <svg className="type-icon" width="16" height="16" viewBox="0 0 16 16" role="img" aria-label={type.name}>
      <title>{type.name}</title>
      <rect x="1" y="1" width="14" height="14" rx="3" fill={shape.color} />
      <path d={shape.d} fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function PriorityIcon({ priority }: { priority: Pick<Priority, 'name' | 'rank'> }) {
  // Chevrons pointing up for urgent, down for low; a bar for the middle.
  const r = Math.min(priority.rank, 4);
  const paths = [
    'M4 9l4-4 4 4M4 12.5l4-4 4 4',
    'M4 10.5l4-4 4 4',
    'M4 8h8',
    'M4 6l4 4 4-4',
    'M4 4l4 4 4-4M4 7.5l4 4 4-4',
  ];
  return (
    <svg className={`priority-icon priority-${r}`} width="16" height="16" viewBox="0 0 16 16" role="img" aria-label={priority.name}>
      <title>{priority.name}</title>
      <path d={paths[r]} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ProgressBar({ percent }: { percent: number }) {
  const p = Math.max(0, Math.min(100, percent));
  return (
    <span className="progress" title={`${Math.round(p)}%`}>
      <span className="progress-track">
        <span className={`progress-fill${p >= 100 ? ' is-done' : ''}`} style={{ width: `${p}%` }} />
      </span>
      <span className="progress-text">{Math.round(p)}%</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  if (!toasts.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          <span>{t.text}</span>
          <IconButton icon="x" label="Dismiss" onClick={() => dismiss(t.id)} />
        </div>
      ))}
    </div>
  );
}

/** A text input that reports its value a moment after typing stops. */
export function DebouncedInput(props: {
  value: string;
  onChange: (value: string) => void;
  delay?: number;
  placeholder?: string;
  className?: string;
  ariaLabel?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const [text, setText] = useState(props.value);
  const latest = useRef(props.onChange);
  latest.current = props.onChange;
  useEffect(() => setText(props.value), [props.value]);
  useEffect(() => {
    if (text === props.value) return;
    const t = setTimeout(() => latest.current(text), props.delay ?? 250);
    return () => clearTimeout(t);
  }, [text, props.value, props.delay]);
  return (
    <input
      className={props.className}
      value={text}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel ?? props.placeholder}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={props.onKeyDown}
      spellCheck={false}
    />
  );
}

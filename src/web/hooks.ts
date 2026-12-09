import { useEffect, useRef, useState } from 'react';
import type { Board, Component, Sprint, User, Version } from '../shared/types';
import { api } from './api';

/** Reference lists fetched once per page load and shared by every picker. */
const cache = new Map<string, Promise<unknown>>();

function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load().catch((err) => {
      cache.delete(key);
      throw err;
    });
    cache.set(key, p);
  }
  return p;
}

export const loadUsers = (): Promise<User[]> => cached('users', () => api.users(''));
export const loadSprints = (): Promise<Sprint[]> => cached('sprints', () => api.sprints());
export const loadBoards = (): Promise<Board[]> => cached('boards', () => api.boards());
export const loadVersions = (project: string): Promise<Version[]> => cached(`versions:${project}`, () => api.versions(project));
export const loadComponents = (project: string): Promise<Component[]> => cached(`components:${project}`, () => api.components(project));

/** Runs an async loader and re-runs it when `deps` change; the latest call wins. */
export function useAsync<T>(load: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string | null; loading: boolean; reload: () => void } {
  const [state, setState] = useState<{ data: T | undefined; error: string | null; loading: boolean }>({ data: undefined, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    setState((s) => ({ ...s, loading: true }));
    load().then(
      (data) => mine === seq.current && setState({ data, error: null, loading: false }),
      (err) => mine === seq.current && setState({ data: undefined, error: err instanceof Error ? err.message : String(err), loading: false }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { ...state, reload: () => setTick((t) => t + 1) };
}

export function useUsers(): User[] {
  return useAsync(loadUsers, []).data ?? [];
}

/** Tracks an element's size. */
export function useSize<T extends HTMLElement>(): [React.RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    setSize({ width: el.clientWidth, height: el.clientHeight });
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

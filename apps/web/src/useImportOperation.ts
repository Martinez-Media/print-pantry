import { useLayoutEffect, useRef, useState } from 'react';

// Cancel at commit, before a late continuation can start another request or navigate.
export function useImportOperation(revision: number | undefined, request?: unknown) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    setBusy(false);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [revision, request]);

  async function run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    success: (result: T) => void,
    failure: (reason: unknown, signal: AbortSignal) => void | Promise<void>,
  ) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    try {
      const result = await operation(signal);
      if (!signal.aborted) success(result);
    } catch (reason) {
      if (!signal.aborted) await failure(reason, signal);
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return { busy, run };
}

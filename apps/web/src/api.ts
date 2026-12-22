import { useEffect, useState } from 'react';

export function safeSameOriginUrl(value?: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin === window.location.origin && url.protocol === window.location.protocol && !url.pathname.startsWith('//')) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
  } catch {
    return undefined;
  }
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly currentRevision?: number) { super(message); }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'An unexpected error occurred.';
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init, credentials: 'same-origin',
    headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(body?.error || body?.message || `Request failed (${response.status})`, response.status, body?.currentRevision);
  }
  return response.status === 204 ? undefined as T : response.json();
}

export function useResource<T>(path: string, refresh = 0) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  const [retry, setRetry] = useState(0);
  const key = `${path}:${refresh}:${retry}`;
  useEffect(() => {
    const controller = new AbortController();
    apiRequest<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setResult({ key, error: errorMessage(reason) });
    });
    return () => controller.abort();
  }, [key, path]);
  return { ...(result?.key === key ? result : {}), reload: () => setRetry(n => n + 1) };
}

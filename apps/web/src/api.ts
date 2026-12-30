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
  constructor(message: string, readonly status: number, readonly currentRevision?: number, readonly code?: string) { super(message); }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'An unexpected error occurred.';
}

type SessionGuard = { id: string; prompt: (reason: 'expired' | 'recent' | 'changed') => void };
let session: SessionGuard | undefined;

export function guardSession(guard: SessionGuard) {
  session = guard;
  return () => { if (session === guard) session = undefined; };
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const guard = path === '/api/auth/login' || path === '/api/auth/setup' || path === '/api/auth/signup' ? undefined : session;
  if (guard) headers.set('X-Expected-User', guard.id);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, {
    ...init, credentials: 'same-origin', headers,
  });
  if (response.status === 204) return undefined as T;
  let body: unknown;
  try { body = await response.json(); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ApiError(`Request failed (HTTP ${response.status}): the server returned a non-JSON response. Check the API/proxy logs and upload limits.`, response.status);
  }
  if (!response.ok) {
    const detail = body && typeof body === 'object' ? body : {};
    const code = 'code' in detail && typeof detail.code === 'string' ? detail.code : undefined;
    if (guard && session === guard && !init.signal?.aborted) {
      if (response.status === 401) guard.prompt(code === 'account_changed' ? 'changed' : 'expired');
      if (response.status === 403 && code === 'reauthenticate') guard.prompt('recent');
    }
    const message = guard && (response.status === 401 || code === 'reauthenticate')
      ? 'This action was not completed. Review your work and try again after signing in.'
      : 'message' in detail && typeof detail.message === 'string' ? detail.message
      : 'error' in detail && typeof detail.error === 'string' ? detail.error : `Request failed (${response.status})`;
    throw new ApiError(message, response.status,
      'currentRevision' in detail && typeof detail.currentRevision === 'number' ? detail.currentRevision : undefined,
      code);
  }
  return body as T;
}

export function useResource<T>(path: string | null, refresh = 0) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  const [retry, setRetry] = useState(0);
  const key = `${path}:${refresh}:${retry}`;
  useEffect(() => {
    if (!path) return;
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

import { useRef } from 'react';

// A retry belongs to the same form and payload, not to every future request
// for the same print. Discard the key only after a confirmed submission.
export function useSubmissionKey() {
  const pending = useRef<{ payload: string; key: string } | null>(null);
  return {
    keyFor(body: object) {
      const payload = JSON.stringify(body);
      if (pending.current?.payload !== payload) pending.current = { payload, key: crypto.randomUUID() };
      return pending.current.key;
    },
    clear() { pending.current = null; },
  };
}

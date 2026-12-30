import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PendingFulfillment, PrintRequestDetail, SubmitFulfillment, SubmitPrintRequest } from '@print-pantry/contracts';
import { ApiError, apiRequest, errorMessage } from './api.js';
import { useSubmissionKey } from './useSubmissionKey.js';
import type { usePrintConfiguration } from './usePrintConfiguration.js';

type Receipt = { target: string; reference: string; summary: string; next: string; notes?: string };

export function usePrintSubmission(config: ReturnType<typeof usePrintConfiguration>, refreshFiles: () => Promise<void>) {
  const submission = useSubmissionKey();
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<Receipt>();
  const receiptRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const blocked = busy || config.blocked;
  useEffect(() => {
    if (receipt) receiptRef.current?.focus();
  }, [receipt]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    const { selection, summary, next, body: { quantity } } = config;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      setError('Quantity must be a whole number from 1 to 100.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const body = { ...config.body, ...(notes.trim() ? { notes: notes.trim() } : {}) };
      if (!selection) {
        const payload: SubmitFulfillment = { ...body, submissionKey: submission.keyFor(body) };
        const { submission: saved } = await apiRequest<{ submission: PendingFulfillment }>('/api/fulfillments', {
          method: 'POST', body: JSON.stringify(payload),
        });
        setReceipt({ target: `submission-${saved.id}`, reference: `Submission ${saved.id.slice(0, 8)}`,
          summary, notes: body.notes, next: saved.withdrawnAt ? 'This request was withdrawn.'
          : saved.printRequestId ? 'Files confirmed. Check the latest status below.' : next });
      } else {
        const payload: SubmitPrintRequest = { ...body, ...selection };
        const { request } = await apiRequest<{ request: PrintRequestDetail }>('/api/requests', {
          method: 'POST', body: JSON.stringify({ ...payload, submissionKey: submission.keyFor(payload) }),
        });
        setReceipt({ target: `request-${request.id}`, reference: `Request ${request.id.slice(0, 8)}`,
          summary, notes: body.notes, next: request.status === 'requested' ? next : 'Check the latest status below.' });
      }
      submission.clear();
      config.reset();
      setNotes('');
    } catch (reason) {
      if (reason instanceof ApiError && (reason.status === 409 || reason.status === 410)) {
        const filesChanged = reason.code === 'file_unavailable' || reason.status === 410;
        config.invalidate(filesChanged);
        if (filesChanged) {
          try { await refreshFiles(); }
          catch (refreshError) {
            setError(`Could not refresh this project. Reload before submitting again. ${errorMessage(refreshError)}`);
            return;
          }
        }
      }
      setError(`Could not submit this request: ${errorMessage(reason)}`);
    } finally { setBusy(false); }
  }

  return { notes, setNotes, error, clearError: () => setError(''), receipt, receiptRef, dismissReceipt: () => setReceipt(undefined),
    busy, blocked, submit };
}

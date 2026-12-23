'use client';

import { useState } from 'react';
import { X, Save, ThumbsUp, ThumbsDown, RotateCcw, AlertTriangle, RefreshCw } from 'lucide-react';
import { api } from '../utils/api';

function isStaleVersionError(err) {
  return Boolean(
    err && (err.status === 409 || err.payload?.code === 'VERSION_CONFLICT')
  );
}

export default function EditDraftModal({ draft, open, onClose, onDraftChange, onConflict }) {
  if (!open || !draft) return null;
  // Key by draft id so switching drafts remounts the form; closing the modal
  // unmounts it, so reopening always starts from the latest server draft.
  return (
    <EditDraftModalForm
      key={String(draft._id || draft.id || 'draft')}
      draft={draft}
      onClose={onClose}
      onDraftChange={onDraftChange}
      onConflict={onConflict}
    />
  );
}

function EditDraftModalForm({ draft, onClose, onDraftChange, onConflict }) {
  const [text, setText] = useState(draft.finalText ?? draft.aiText ?? '');
  const [rejectReason, setRejectReason] = useState('');
  const [busyAction, setBusyAction] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const currentText = draft.finalText ?? draft.aiText ?? '';
  const hasEdits = text !== currentText;
  const draftId = draft._id || draft.id;
  const status = draft.status;

  function handleError(err) {
    if (isStaleVersionError(err)) {
      setError(
        'This draft was updated elsewhere (stale version). Loaded the latest draft — please review and try again.'
      );
      if (typeof onConflict === 'function') onConflict();
      return;
    }
    setError(err?.message || 'Draft request failed. Please try again.');
  }

  async function saveEdits() {
    if (!hasEdits) return draft;
    const res = await api.updateDraft(draftId, {
      version: draft.version,
      finalText: text,
    });
    const saved = res?.data || res;
    if (typeof onDraftChange === 'function') onDraftChange(saved);
    return saved;
  }

  async function handleSave() {
    if (busyAction) return;
    setBusyAction('save');
    setError(null);
    setNotice(null);
    try {
      await saveEdits();
      setNotice('Draft saved.');
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleApprove() {
    if (busyAction) return;
    setBusyAction('approve');
    setError(null);
    setNotice(null);
    try {
      // Save any pending edit first, using the returned version for approval.
      const current = await saveEdits();
      const res = await api.approveDraft(draftId, { version: current.version });
      const approved = res?.data || res;
      if (typeof onDraftChange === 'function') onDraftChange(approved);
      if (approved?.status === 'sent') {
        setNotice('Gmail accepted the reply for delivery. This is not a customer delivery or read confirmation.');
      } else if (approved?.status === 'unconfirmed') {
        setError('Delivery could not be confirmed. The reply was not retried automatically.');
      } else if (approved?.status === 'failed') {
        setError(approved.lastError || 'Gmail rejected the reply. You can retry delivery.');
      } else if (approved?.status === 'approved') {
        setNotice('Draft approved and queued for delivery service processing.');
      } else {
        setNotice('Draft approved.');
      }
    } catch (err) {
      const failure = err?.payload?.data;
      if (failure && (failure.status === 'failed' || failure.status === 'unconfirmed')) {
        if (typeof onDraftChange === 'function') onDraftChange(failure);
      }
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReject() {
    if (busyAction) return;
    setBusyAction('reject');
    setError(null);
    setNotice(null);
    try {
      const res = await api.rejectDraft(draftId, {
        version: draft.version,
        reason: rejectReason.trim() || undefined,
      });
      const rejected = res?.data || res;
      if (typeof onDraftChange === 'function') onDraftChange(rejected);
      setNotice('Draft rejected.');
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRetry() {
    if (busyAction) return;
    setBusyAction('retry');
    setError(null);
    setNotice(null);
    try {
      const res = await api.retryDraft(draftId, { version: draft.version });
      const retried = res?.data || res;
      if (typeof onDraftChange === 'function') onDraftChange(retried);
      setNotice('Retry queued.');
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  const editable = ['ready', 'approved', 'generating', 'failed', 'unconfirmed'].includes(status);
  const canApprove = status === 'ready';
  const canReject = ['ready', 'approved', 'failed', 'unconfirmed', 'generating'].includes(status);
  const canRetry = ['failed', 'unconfirmed'].includes(status);

  return (
    <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-card border border-border rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-4">
        <div className="flex items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h3 className="text-lg font-bold">Edit AI Draft</h3>
            <p className="text-xs text-subtle mt-0.5">
              Status: <span className="font-semibold uppercase">{status}</span> • Version {draft.version}
              {draft.analysis?.intent ? ` • Intent: ${draft.analysis.intent}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyAction)}
            className="p-1.5 hover:bg-input rounded-lg transition-colors cursor-pointer disabled:opacity-50"
          >
            <X className="h-5 w-5 text-muted" />
          </button>
        </div>

        {error && (
          <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-xs text-red-500 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-xs text-emerald-600">
            {notice}
          </div>
        )}

        <div>
          <label className="text-xs font-bold text-subtle uppercase block mb-1.5">
            Final Reply Text
          </label>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!editable || Boolean(busyAction)}
            rows={12}
            placeholder="Reply draft text..."
            className="w-full p-3 rounded-xl border border-border bg-background text-sm focus:outline-none focus:border-primary resize-y disabled:opacity-60"
          />
          <p className="text-[11px] text-subtle mt-1">
            Editing updates the draft version. Approval sends through the server delivery service; the browser never sends email directly.
          </p>
        </div>

        {draft.analysis?.needs_attention && (
          <div className="p-3 bg-amber-500/10 border border-amber-500/25 rounded-xl text-xs text-amber-600 dark:text-amber-400">
            <span className="font-bold">Owner attention: </span>
            {draft.analysis.attention_reason || 'Verify details before approving.'}
          </div>
        )}

        {canReject && (
          <div>
            <label className="text-xs font-bold text-subtle uppercase block mb-1.5">
              Rejection Reason (optional)
            </label>
            <input
              type="text"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              disabled={Boolean(busyAction)}
              placeholder="Why is this draft being rejected?"
              className="w-full p-2.5 rounded-xl border border-border bg-background text-sm focus:outline-none focus:border-primary disabled:opacity-60"
            />
          </div>
        )}

        <div className="flex flex-wrap gap-2 pt-2 border-t border-border">
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busyAction)}
            className="px-4 py-2.5 bg-input border border-border rounded-xl text-xs font-semibold hover:bg-input/80 disabled:opacity-50 cursor-pointer"
          >
            Close
          </button>
          {editable && (
            <button
              type="button"
              onClick={handleSave}
              disabled={Boolean(busyAction) || !hasEdits}
              className="px-4 py-2.5 bg-input border border-border rounded-xl text-xs font-semibold flex items-center gap-1.5 hover:bg-input/80 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === 'save' ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              Save Draft
            </button>
          )}
          {canApprove && (
            <button
              type="button"
              onClick={handleApprove}
              disabled={Boolean(busyAction)}
              className="px-4 py-2.5 bg-primary text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 hover:bg-primary/90 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === 'approve' ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <ThumbsUp className="h-3.5 w-3.5" />}
              Approve &amp; Send
            </button>
          )}
          {canRetry && (
            <button
              type="button"
              onClick={handleRetry}
              disabled={Boolean(busyAction)}
              className="px-4 py-2.5 bg-amber-500/10 text-amber-600 border border-amber-500/20 rounded-xl text-xs font-semibold flex items-center gap-1.5 hover:bg-amber-500/20 disabled:opacity-50 cursor-pointer"
            >
              {busyAction === 'retry' ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
              Retry
            </button>
          )}
          {canReject && (
            <button
              type="button"
              onClick={handleReject}
              disabled={Boolean(busyAction)}
              className="px-4 py-2.5 bg-red-500/10 text-red-500 border border-red-500/20 rounded-xl text-xs font-semibold flex items-center gap-1.5 hover:bg-red-500/20 disabled:opacity-50 cursor-pointer ml-auto"
            >
              {busyAction === 'reject' ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <ThumbsDown className="h-3.5 w-3.5" />}
              Reject
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

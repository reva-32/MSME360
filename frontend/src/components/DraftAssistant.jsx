'use client';

import { Sparkles, AlertTriangle, CheckCircle2, Pencil, RefreshCw, ThumbsUp, ThumbsDown, RotateCcw, ShieldCheck } from 'lucide-react';

const STATUS_STYLES = {
  generating: 'bg-blue-500/10 text-blue-500 border-blue-500/20',
  ready: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20',
  approved: 'bg-primary/10 text-primary border-primary/20',
  sending: 'bg-amber-500/10 text-amber-600 border-amber-500/20',
  sent: 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20',
  failed: 'bg-red-500/10 text-red-500 border-red-500/20',
  unconfirmed: 'bg-amber-500/10 text-amber-600 border-amber-500/20',
  rejected: 'bg-input text-muted border-border',
  superseded: 'bg-input text-muted border-border',
};

export function formatConfidence(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

export default function DraftAssistant({
  draft,
  generating,
  busy,
  error,
  onGenerate,
  onRegenerate,
  onEdit,
  onApprove,
  onReject,
  onRetry,
}) {
  const analysis = draft?.analysis || null;
  const status = draft?.status || null;
  const text = draft?.finalText ?? draft?.aiText ?? '';
  const canApprove = status === 'ready';
  const canReject = ['ready', 'approved', 'failed', 'unconfirmed', 'generating'].includes(status);
  const canEdit = ['ready', 'approved', 'generating', 'failed', 'unconfirmed'].includes(status);
  const canRetry = ['failed', 'unconfirmed'].includes(status);

  return (
    <div className="mt-6 border-t border-border pt-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-subtle uppercase flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 text-primary" /> AI Reply Draft
        </span>
        {draft && (
          <span className={`text-[10px] uppercase font-bold px-2 py-0.5 rounded-md border ${STATUS_STYLES[status] || 'bg-input text-muted border-border'}`}>
            {status}
          </span>
        )}
      </div>

      {error && (
        <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-xs text-red-500 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {!draft && !generating && (
        <button
          type="button"
          onClick={onGenerate}
          disabled={busy}
          className="w-full py-2.5 bg-primary text-white font-semibold rounded-xl text-xs flex items-center justify-center gap-2 hover:bg-primary/90 transition-all shadow-md shadow-primary/10 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Sparkles className="h-3.5 w-3.5" /> Generate AI Draft
        </button>
      )}

      {generating && (
        <div className="p-3 bg-primary/5 border border-primary/15 rounded-xl text-xs text-primary flex items-center gap-2">
          <RefreshCw className="h-3.5 w-3.5 animate-spin" /> Analyzing message and business context...
        </div>
      )}

      {draft && (
        <div className="space-y-3">
          {analysis?.needs_attention && (
            <div className="p-3 bg-amber-500/10 border border-amber-500/25 rounded-xl text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Owner attention needed</p>
                <p className="mt-0.5">{analysis.attention_reason || 'Some details need manual verification before sending.'}</p>
              </div>
            </div>
          )}

          {analysis && (
            <div className="p-3 bg-input/40 border border-border rounded-xl space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold uppercase text-[10px] px-2 py-0.5 rounded border border-primary/20 bg-primary/10 text-primary">
                  Intent: {analysis.intent || 'other'}
                </span>
                <span className="font-semibold text-muted">
                  Confidence: {formatConfidence(analysis.confidence)}
                </span>
                <span className={`font-semibold ${analysis.needs_attention ? 'text-amber-600' : 'text-emerald-600'}`}>
                  {analysis.needs_attention ? 'Needs attention' : 'Looks complete'}
                </span>
              </div>
              {analysis.summary && (
                <p className="text-foreground"><span className="font-semibold text-muted">Summary:</span> {analysis.summary}</p>
              )}
              {Array.isArray(analysis.products) && analysis.products.length > 0 && (
                <div>
                  <span className="font-semibold text-muted">Extracted products:</span>
                  <ul className="mt-1 space-y-0.5 text-foreground">
                    {analysis.products.map((p, idx) => (
                      <li key={`${p.name}-${idx}`}>
                        • {p.name}
                        {p.quantity != null ? ` — qty ${p.quantity}${p.unit ? ` ${p.unit}` : ''}` : ''}
                        {p.quoted_price != null ? ` — mentioned price ${p.currency || ''} ${p.quoted_price}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {analysis.requested_delivery_date && (
                <p className="text-foreground">
                  <span className="font-semibold text-muted">Requested delivery date:</span> {analysis.requested_delivery_date}
                </p>
              )}
              {analysis.customer_details?.name && (
                <p className="text-foreground">
                  <span className="font-semibold text-muted">Customer:</span> {analysis.customer_details.name}
                  {analysis.customer_details.company ? ` (${analysis.customer_details.company})` : ''}
                </p>
              )}
            </div>
          )}

          <div className="p-3 bg-background border border-border rounded-xl">
            <span className="text-[10px] font-bold text-subtle uppercase block mb-1">
              Draft v{draft.version} {draft.finalText && draft.aiText && draft.finalText !== draft.aiText ? '(edited)' : ''}
            </span>
            <p className="text-xs text-foreground whitespace-pre-wrap max-h-48 overflow-y-auto">{text || 'No draft text available.'}</p>
          </div>

          {status === 'sent' && (
            <div className="p-2.5 bg-emerald-500/5 border border-emerald-500/15 rounded-xl text-xs text-emerald-600 flex items-start gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              Gmail accepted this reply for delivery. This is not a customer delivery or read confirmation.
            </div>
          )}
          {status === 'approved' && (
            <div className="p-2.5 bg-primary/5 border border-primary/15 rounded-xl text-xs text-primary flex items-start gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              Approved and queued for the delivery service. Check the status for Gmail acceptance.
            </div>
          )}
          {status === 'unconfirmed' && (
            <div className="p-2.5 bg-amber-500/5 border border-amber-500/20 rounded-xl text-xs text-amber-600 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              Delivery is unconfirmed. The service searched Gmail before blocking any automatic retry; manual reconciliation may be required.
            </div>
          )}
          {status === 'superseded' && (
            <p className="text-xs text-muted">A newer customer message replaced this draft with a newer version.</p>
          )}
          {draft.lastError && (
            <p className="text-xs text-red-500"><span className="font-semibold">Last error:</span> {draft.lastError}</p>
          )}

          {draft.deliveryAttemptsLog && draft.deliveryAttemptsLog.length > 0 && (
            <div className="p-3 bg-background/50 border border-border rounded-xl text-xs mb-3">
              <span className="text-[10px] font-bold text-subtle uppercase block mb-1">
                Delivery Attempts ({draft.deliveryAttemptsLog.length})
              </span>
              <div className="space-y-1 max-h-32 overflow-y-auto">
                {draft.deliveryAttemptsLog.map((a, idx) => (
                  <div key={idx} className="p-1 rounded border-border/20 {
                    a.bounce
                      ? 'bg-red-500/20 border-red-500/20'
                      : a.statusAfter === 'sent'
                        ? 'bg-emerald-500/20 border-emerald-500/20'
                        : a.statusAfter === 'failed'
                          ? 'bg-red-500/20 border-red-500/20'
                          : 'bg-input/20 border-border/20'
                  }">
                    <span className="text-[1pt]">Attempt {a.attempt}</span>
                    <span className="text-[1px] mr-1">{a.statusBefore || '—}' → {a.statusAfter || '—'}</span>
                    <span className="text-[1px] text-muted/50">{new Date(a.at).toLocaleTimeString()}</span>
                    {a.bounce && (
                      <span className="text-[1px] text-red-500 text-xs ml-2">Bounce</span>
                    )}
                    {!a.bounce && a.errorCode && (
                      <span className="text-[1px] text-amber-500 text-xs ml-2">{a.errorCode}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            {canEdit && (
              <button type="button" onClick={onEdit} disabled={busy} className="py-2 px-3 bg-input border border-border rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-input/80 disabled:opacity-50 cursor-pointer">
                <Pencil className="h-3 w-3" /> Edit
              </button>
            )}
            <button type="button" onClick={onRegenerate || onGenerate} disabled={busy || generating} className="py-2 px-3 bg-input border border-border rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-input/80 disabled:opacity-50 cursor-pointer">
              <RefreshCw className={`h-3 w-3 ${generating ? 'animate-spin' : ''}`} /> Regenerate
            </button>
            {canApprove && (
              <button type="button" onClick={onApprove} disabled={busy} className="py-2 px-3 bg-primary text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-primary/90 disabled:opacity-50 cursor-pointer">
                <ThumbsUp className="h-3 w-3" /> Approve
              </button>
            )}
            {canReject && (
              <button type="button" onClick={onReject} disabled={busy} className="py-2 px-3 bg-red-500/10 text-red-500 border border-red-500/20 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-red-500/20 disabled:opacity-50 cursor-pointer">
                <ThumbsDown className="h-3 w-3" /> Reject
              </button>
            )}
            {canRetry && (
              <button type="button" onClick={onRetry} disabled={busy} className="py-2 px-3 bg-amber-500/10 text-amber-600 border border-amber-500/20 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-amber-500/20 disabled:opacity-50 cursor-pointer col-span-2">
                <RotateCcw className="h-3 w-3" /> Retry Delivery
              </button>
            )}
          </div>
          {canApprove && (
            <p className="text-[11px] text-subtle flex items-center gap-1">
              <CheckCircle2 className="h-3 w-3" /> Approval uses the delivery service with duplicate protection, Gmail thread preservation and timeout reconciliation.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

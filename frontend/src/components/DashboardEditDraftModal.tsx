import { useEffect, useState } from "react";
import { X, Send, RefreshCw } from "lucide-react";

type Props = {
  open: boolean;
  platform?: string;
  customerName?: string;
  initialDraft?: string;
  onClose: () => void;
  onSend: (text: string, files: File[]) => Promise<unknown> | unknown;
};

export default function DashboardEditDraftModal({
  open,
  platform,
  customerName,
  initialDraft = "",
  onClose,
  onSend,
}: Props) {
  const [text, setText] = useState(initialDraft);
  const [sending, setSending] = useState(false);
  const [files, setFiles] = useState<File[]>([]);

  useEffect(() => {
    if (open) { setText(initialDraft); setFiles([]); }
  }, [open, initialDraft]);

  if (!open) return null;

  async function handleSend() {
    const reply = text.trim();
    if (!reply || sending) return;
    setSending(true);
    try {
      await onSend(reply, files);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dashboard-edit-draft-title"
        className="w-full max-w-2xl space-y-4 rounded-2xl border border-border bg-card p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h2 id="dashboard-edit-draft-title" className="text-lg font-bold">Edit reply draft</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {customerName || "Customer"}{platform ? ` · ${platform}` : ""}
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={sending} aria-label="Close editor" className="rounded-lg p-1.5 hover:bg-muted disabled:opacity-50">
            <X className="h-5 w-5" />
          </button>
        </div>

        <label htmlFor="dashboard-draft-text" className="block text-xs font-semibold uppercase text-muted-foreground">
          Reply message
        </label>
        <textarea
          id="dashboard-draft-text"
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={10}
          autoFocus
          placeholder="Write your reply..."
          className="w-full resize-y rounded-xl border border-border bg-background p-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
        />

        {platform === "Email" ? (
          <div className="space-y-2">
            <label htmlFor="customer-reply-files" className="block text-xs font-semibold uppercase text-muted-foreground">
              Attach invoice or document (up to 5 files, 10 MB each)
            </label>
            <input
              id="customer-reply-files"
              type="file"
              multiple
              accept=".pdf,.png,.jpg,.jpeg,.doc,.docx,.xls,.xlsx,.csv,.txt"
              onChange={(event) => setFiles(Array.from(event.target.files || []).slice(0, 5))}
              disabled={sending}
              className="block w-full text-xs text-muted-foreground file:mr-3 file:rounded-lg file:border-0 file:bg-muted file:px-3 file:py-2 file:text-xs file:font-semibold"
            />
            {files.length > 0 ? (
              <p className="text-xs text-muted-foreground">Selected: {files.map((file) => file.name).join(", ")}</p>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
          <button type="button" onClick={onClose} disabled={sending} className="rounded-xl border border-border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={handleSend} disabled={sending || !text.trim()} className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
            {sending ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            {sending ? "Sending…" : "Send reply"}
          </button>
        </div>
      </div>
    </div>
  );
}

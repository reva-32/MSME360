'use client';

import { useEffect, useState, useCallback } from 'react';
import { api } from '../../../utils/api';
import DraftAssistant from '../../../components/DraftAssistant';
import EditDraftModal from '../../../components/EditDraftModal';
import {
  MessageSquare,
  Mail,
  MessageCircle,
  Sparkles,
  X,
  RefreshCw,
  Inbox as InboxIcon,
} from 'lucide-react';

function timeAgo(dateString) {
  if (!dateString) return '';
  const seconds = Math.floor((Date.now() - new Date(dateString).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export default function InboxPage() {
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedMsg, setSelectedMsg] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [draftError, setDraftError] = useState(null);
  const [generatingDraft, setGeneratingDraft] = useState(false);
  const [draftActionBusy, setDraftActionBusy] = useState(false);
  const [editDraftOpen, setEditDraftOpen] = useState(false);
  const [user, setUser] = useState(null);

  const loadDrafts = useCallback(async (silent = false) => {
    if (!silent) setDraftError(null);
    try {
      const res = await api.getDrafts();
      const list = res?.data || res || [];
      setDrafts(Array.isArray(list) ? list : []);
    } catch (err) {
      console.error('[Inbox] Failed to load drafts:', err.message);
      if (!silent) setDraftError(err?.message || 'Could not load reply drafts.');
    }
  }, []);

  const loadMessages = useCallback(async (showSilentLoader = false) => {
    if (!showSilentLoader) setLoading(true);
    setError(null);
    try {
      const res = await api.getMessages();
      // Safely ensure data array extracts properly from payload envelope shapes
      const extractedData = res?.data || res || [];
      setMessages(Array.isArray(extractedData) ? extractedData : []);
    } catch (err) {
      console.error('[Inbox] Failed to load messages:', err.message);
      setError('Could not load your inbox. Is your Gmail connected and the watch subscription active?');
      setMessages([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const storedUser = localStorage.getItem('msme360_user');
    if (storedUser) {
      try {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setUser(JSON.parse(storedUser));
      } catch (_) {}
      loadMessages();
      loadDrafts();
    } else {
      setError('Session expired. Please log out and sign back in to establish authentication.');
      setLoading(false);
    }
  }, [loadMessages, loadDrafts]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await Promise.all([loadMessages(true), loadDrafts(true)]);
    setRefreshing(false);
  };

  const isStaleVersionError = (err) =>
    Boolean(err && err.status === 409 && err.payload?.code === 'VERSION_CONFLICT');

  const handleDraftError = async (err, fallback) => {
    if (isStaleVersionError(err)) {
      setDraftError(
        'This draft was updated elsewhere (stale version). Loaded the latest version — please review and try again.'
      );
      await loadDrafts(true);
      return;
    }
    setDraftError(err?.message || fallback);
  };

  const replaceDraft = (updated) => {
    if (!updated || (!updated._id && !updated.id)) return;
    const updatedId = String(updated._id || updated.id);
    setDrafts((prev) => {
      const exists = prev.some((d) => String(d._id || d.id) === updatedId);
      if (exists) return prev.map((d) => (String(d._id || d.id) === updatedId ? updated : d));
      return [updated, ...prev];
    });
  };

  const getEventId = (msg) => String(msg?.eventId || msg?._id || msg?.id || '');

  const selectedEventId = selectedMsg ? getEventId(selectedMsg) : null;
  const selectedDraft = selectedMsg
    ? drafts.find((d) => String(d.eventId) === selectedEventId) ||
      (selectedMsg.threadId
        ? drafts.find((d) => String(d.conversationId) === String(selectedMsg.threadId))
        : null) ||
      null
    : null;

  const selectMessage = (item) => {
    setSelectedMsg(item);
    setDraftError(null);
    setEditDraftOpen(false);
  };

  const handleGenerateDraft = async () => {
    if (!selectedMsg || generatingDraft) return;
    const eventId = getEventId(selectedMsg);
    if (!eventId) {
      setDraftError('This message has no event id, so a draft cannot be generated.');
      return;
    }
    setGeneratingDraft(true);
    setDraftError(null);
    try {
      const res = await api.generateDraft(eventId);
      const created = res?.data || res?.draft || res;
      if (created) replaceDraft(created);
      // Refresh from the server so any superseded drafts reflect their new status.
      await loadDrafts(true);
    } catch (err) {
      console.error('[Inbox] Draft generation failed:', err);
      await handleDraftError(err, 'Could not generate a reply draft.');
    } finally {
      setGeneratingDraft(false);
    }
  };

  const handleApproveDraft = async () => {
    if (!selectedDraft || draftActionBusy) return;
    setDraftActionBusy(true);
    setDraftError(null);
    try {
      const res = await api.approveDraft(selectedDraft._id || selectedDraft.id, {
        version: selectedDraft.version,
      });
      replaceDraft(res?.data || res);
    } catch (err) {
      await handleDraftError(err, 'Could not approve the draft.');
    } finally {
      setDraftActionBusy(false);
    }
  };

  const handleRejectDraft = async () => {
    if (!selectedDraft || draftActionBusy) return;
    setDraftActionBusy(true);
    setDraftError(null);
    try {
      const res = await api.rejectDraft(selectedDraft._id || selectedDraft.id, {
        version: selectedDraft.version,
        reason: 'Rejected by owner',
      });
      replaceDraft(res?.data || res);
    } catch (err) {
      await handleDraftError(err, 'Could not reject the draft.');
    } finally {
      setDraftActionBusy(false);
    }
  };

  const handleRetryDraft = async () => {
    if (!selectedDraft || draftActionBusy) return;
    setDraftActionBusy(true);
    setDraftError(null);
    try {
      const res = await api.retryDraft(selectedDraft._id || selectedDraft.id, {
        version: selectedDraft.version,
      });
      replaceDraft(res?.data || res);
    } catch (err) {
      await handleDraftError(err, 'Could not retry the draft.');
    } finally {
      setDraftActionBusy(false);
    }
  };

  const getPlatformIcon = (platform) => {
    switch (platform) {
      case 'whatsapp':
        return <MessageCircle className="h-3.5 w-3.5 text-emerald-500 fill-current" />;
      case 'instagram':
        return (
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-pink-500">
            <rect width="20" height="20" x="2" y="2" rx="5" ry="5" />
            <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z" />
            <line x1="17.5" x2="17.51" y1="6.5" y2="6.5" />
          </svg>
        );
      case 'facebook':
        return (
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-blue-600 fill-current">
            <path d="M18 2h-3a5 5 0 0 0-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 0 1 1-1h3z" />
          </svg>
        );
      default:
        return <Mail className="h-3.5 w-3.5 text-blue-400" />;
    }
  };

  const getCategoryStyles = (category) => {
    switch (category) {
      case 'Lead': return 'bg-blue-50 dark:bg-blue-950/20 text-blue-600 dark:text-blue-400 border-blue-200 dark:border-blue-900/30';
      case 'Inquiry': return 'bg-emerald-50 dark:bg-emerald-950/20 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-900/30';
      case 'Complaint': return 'bg-orange-50 dark:bg-orange-950/20 text-orange-600 dark:text-orange-400 border-orange-200 dark:border-orange-900/30';
      default: return 'bg-input text-muted border-border';
    }
  };

  const getPriorityStyles = (priority) => {
    switch (priority) {
      case 'high': return 'text-red-500 bg-red-50 dark:bg-red-950/20 border-red-200 dark:border-red-900/30';
      case 'medium': return 'text-amber-500 bg-amber-50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-900/30';
      default: return 'text-muted bg-input border-border';
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn relative">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-gradient-to-r from-primary/10 via-background to-background border border-primary/15 p-6 rounded-2xl">
        <div className="flex items-center gap-3">
          <span className="p-2.5 bg-primary/10 text-primary rounded-xl">
            <InboxIcon className="h-6 w-6" />
          </span>
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight">Smart Inbox</h1>
            <p className="text-sm text-muted mt-0.5">
              Live messaging logs channel tracking user workspace: <span className="font-semibold text-primary">{user?.googleEmail || 'Active Tenant'}</span>
            </p>
          </div>
        </div>
        <button
          onClick={handleRefresh}
          disabled={refreshing}
          className="flex items-center gap-2 text-xs font-semibold px-3.5 py-1.5 bg-primary/10 text-primary rounded-xl border border-primary/20 hover:bg-primary/20 transition-all cursor-pointer w-fit"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} /> Refresh Feed
        </button>
      </div>

      {/* Body */}
      <div className="bg-card border border-border rounded-2xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-6 border-b border-border flex items-center justify-between bg-card/50">
          <div>
            <h2 className="text-lg font-bold">All Conversations</h2>
            <p className="text-xs text-subtle">Click any message to view details or reply</p>
          </div>
          <span className="text-xs font-semibold text-subtle">{messages.length} message{messages.length === 1 ? '' : 's'}</span>
        </div>

        <div className="divide-y divide-border">
          {loading ? (
            <p className="p-6 text-sm text-center text-muted">Loading your inbox...</p>
          ) : error ? (
            <div className="p-6 text-sm text-center text-red-500">{error}</div>
          ) : messages.length === 0 ? (
            <div className="p-10 text-center">
              <MessageSquare className="h-8 w-8 text-subtle mx-auto mb-3" />
              <p className="text-sm font-semibold text-foreground">No sync entries found</p>
              <p className="text-xs text-subtle mt-1 max-w-sm mx-auto">
                Your database API connected successfully with a 200 payload response, but no record lines exist yet. Send a test email to your linked address to push data streams.
              </p>
            </div>
          ) : (
            messages.map((item) => {
              const currentId = item._id || item.id;
              return (
                <div
                  key={currentId}
                  onClick={() => selectMessage(item)}
                  className={`p-6 transition-colors flex flex-col sm:flex-row sm:items-start justify-between gap-4 cursor-pointer border-l-4 ${
                    selectedMsg && (selectedMsg._id || selectedMsg.id) === currentId ? 'bg-primary/5 border-l-primary' : 'hover:bg-input/30 border-l-transparent'
                  }`}
                >
                  <div className="space-y-1.5 max-w-xl">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold tracking-tight text-foreground">{item.sender}</span>
                      <span className="text-subtle">•</span>
                      <span className="text-xs text-subtle flex items-center gap-1">
                        {getPlatformIcon(item.platform)}
                        <span className="capitalize">{item.platform}</span>
                      </span>
                      <span className="text-subtle">•</span>
                      <span className="text-xs text-subtle">{timeAgo(item.receivedAt)}</span>
                    </div>
                    {item.subject && (
                      <p className="text-sm font-semibold text-foreground">{item.subject}</p>
                    )}
                    <p className="text-sm font-medium text-foreground">&ldquo;{item.text}&rdquo;</p>
                    {item.summary && (
                      <p className="text-xs text-muted">
                        <span className="font-semibold text-muted">AI Summary:</span> {item.summary}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-2 sm:self-start shrink-0">
                    <span className={`text-[10px] uppercase font-bold px-2 py-1 rounded-md border ${getCategoryStyles(item.category)}`}>
                      {item.category}
                    </span>
                    <span className={`text-[10px] uppercase font-bold px-2 py-1 rounded-md border ${getPriorityStyles(item.priority)}`}>
                      {item.priority} Priority
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Reply Sidebar Panel Overlay */}
      {selectedMsg && (
        <div className="fixed inset-y-0 right-0 w-full sm:w-[450px] bg-card border-l border-border shadow-2xl z-50 p-6 flex flex-col justify-between animate-slideInRight">
          <div>
            <div className="flex items-center justify-between border-b border-border pb-4 mb-6">
              <div className="flex items-center gap-2">
                {getPlatformIcon(selectedMsg.platform)}
                <h3 className="font-bold text-lg capitalize">{selectedMsg.platform} Workspace</h3>
              </div>
              <button onClick={() => setSelectedMsg(null)} className="p-1.5 hover:bg-input rounded-lg transition-colors cursor-pointer">
                <X className="h-5 w-5 text-muted" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <span className="text-xs text-subtle font-medium">Sender Identity</span>
                <p className="text-sm font-bold text-foreground mt-0.5">{selectedMsg.sender}</p>
              </div>

              {selectedMsg.subject && (
                <div>
                  <span className="text-xs text-subtle font-medium">Subject</span>
                  <p className="text-sm font-bold text-foreground mt-0.5">{selectedMsg.subject}</p>
                </div>
              )}

              <div className="p-4 bg-input/40 border border-border rounded-xl">
                <span className="text-xs font-semibold text-subtle block mb-1">Message Body</span>
                <p className="text-sm font-medium text-foreground italic">&ldquo;{selectedMsg.text}&rdquo;</p>
              </div>

              {selectedMsg.summary && (
                <div className="p-4 bg-primary/5 border border-primary/10 rounded-xl">
                  <span className="text-xs font-bold text-primary block mb-1 flex items-center gap-1">
                    <Sparkles className="h-3 w-3" /> AI Intent Summary
                  </span>
                  <p className="text-sm text-foreground">{selectedMsg.summary}</p>
                </div>
              )}
            </div>
          </div>

          <div className="mt-6 border-t border-border pt-4 overflow-y-auto">
            <DraftAssistant
              draft={selectedDraft}
              generating={generatingDraft}
              busy={draftActionBusy}
              error={draftError}
              onGenerate={handleGenerateDraft}
              onRegenerate={handleGenerateDraft}
              onEdit={() => setEditDraftOpen(true)}
              onApprove={handleApproveDraft}
              onReject={handleRejectDraft}
              onRetry={handleRetryDraft}
            />
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setSelectedMsg(null);
                  setEditDraftOpen(false);
                }}
                className="w-full py-2.5 bg-input border border-border rounded-xl text-xs font-semibold hover:bg-input/80 transition-all cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <EditDraftModal
        draft={selectedDraft}
        open={editDraftOpen && Boolean(selectedDraft)}
        onClose={() => setEditDraftOpen(false)}
        onDraftChange={(updated) => replaceDraft(updated)}
        onConflict={() => loadDrafts(true)}
      />
    </div>
  );
}
import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { KeyRound, Copy, Trash2, Plus, Webhook, RefreshCw, Send } from 'lucide-react';
import { apiClient, API_BASE_URL } from '../../services/api.client';
import { confirmAction } from '../ui/ConfirmDialog';

interface ApiKeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

const copyToClipboard = async (value: string) => {
  try {
    await navigator.clipboard.writeText(value);
    toast.success('Copied to clipboard');
  } catch {
    toast.error('Could not copy — select and copy it manually.');
  }
};

const errorMessage = (err: any, fallback: string) => err?.response?.data?.error?.message || fallback;

/** Shown once after it's generated/rotated — like an API key, it can't be read back. */
const SecretReveal: React.FC<{ label: string; value: string; onDismiss: () => void }> = ({ label, value, onDismiss }) => (
  <div className="p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-xl space-y-2">
    <p className="text-xs font-semibold text-emerald-400">{label}</p>
    <div className="flex items-center gap-2">
      <code className="flex-1 min-w-0 break-all bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white font-mono">
        {value}
      </code>
      <button
        onClick={() => copyToClipboard(value)}
        className="shrink-0 p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
        title="Copy"
      >
        <Copy className="w-4 h-4" />
      </button>
    </div>
    <button onClick={onDismiss} className="text-[11px] text-slate-400 hover:text-white cursor-pointer">
      I've saved it — dismiss
    </button>
  </div>
);

const WebhookSettings: React.FC = () => {
  const queryClient = useQueryClient();
  // null = untouched, so the input shows the saved URL until the user edits it
  const [url, setUrl] = useState<string | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);

  const { data: settings } = useQuery<{ url: string | null; hasSecret: boolean }>({
    queryKey: ['api-webhook'],
    queryFn: async () => (await apiClient.get('/api-keys/webhook')).data.data,
  });
  const savedUrl = settings?.url ?? '';
  const currentUrl = url ?? savedUrl;

  const saveMutation = useMutation({
    mutationFn: async () => (await apiClient.put('/api-keys/webhook', { url: currentUrl })).data.data,
    onSuccess: (data) => {
      if (data.secret) setRevealedSecret(data.secret);
      setUrl(null);
      toast.success(data.url ? 'Webhook URL saved' : 'Webhook removed');
      queryClient.invalidateQueries({ queryKey: ['api-webhook'] });
    },
    onError: (err: any) => toast.error(errorMessage(err, 'Failed to save webhook URL.')),
  });

  const rotateMutation = useMutation({
    mutationFn: async () => (await apiClient.post('/api-keys/webhook/rotate-secret')).data.data,
    onSuccess: (data) => setRevealedSecret(data.secret),
    onError: (err: any) => toast.error(errorMessage(err, 'Failed to rotate secret.')),
  });

  const testMutation = useMutation({
    mutationFn: async () => (await apiClient.post('/api-keys/webhook/test')).data.data,
    onSuccess: (data) => toast.success(`Test event delivered (HTTP ${data.statusCode})`),
    onError: (err: any) => toast.error(errorMessage(err, 'Test delivery failed.')),
  });

  const handleRotate = async () => {
    const ok = await confirmAction({
      title: 'Rotate signing secret?',
      message: 'Events will be signed with the new secret immediately. Update your server before the next event arrives.',
      confirmLabel: 'Rotate',
      danger: true,
    });
    if (ok) rotateMutation.mutate();
  };

  return (
    <div className="pt-2 border-t border-slate-800/80 space-y-3">
      <div>
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
          <Webhook className="w-3.5 h-3.5" /> Webhook (delivery status & incoming messages)
        </h4>
        <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
          We POST <code className="text-emerald-400">message.status</code> and{' '}
          <code className="text-emerald-400">message.received</code> events to this https URL, signed with{' '}
          <code className="text-emerald-400">X-Wabtic-Signature</code>. Failed deliveries are retried with backoff.
        </p>
      </div>

      {revealedSecret && (
        <SecretReveal
          label="Copy your webhook signing secret now — it won't be shown again."
          value={revealedSecret}
          onDismiss={() => setRevealedSecret(null)}
        />
      )}

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="url"
          value={currentUrl}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://your-server.com/wabtic/webhook"
          className="flex-1 min-w-0 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500 font-mono"
        />
        <button
          onClick={() => saveMutation.mutate()}
          disabled={saveMutation.isPending || currentUrl.trim() === savedUrl}
          className="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-5 py-2 rounded-xl text-xs shadow-lg shadow-emerald-500/20 transition-all cursor-pointer disabled:opacity-50"
        >
          {saveMutation.isPending ? 'Saving...' : currentUrl.trim() || !savedUrl ? 'Save Webhook' : 'Remove Webhook'}
        </button>
      </div>

      {settings?.url && (
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => testMutation.mutate()}
            disabled={testMutation.isPending}
            className="flex items-center gap-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg text-[11px] cursor-pointer disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" /> {testMutation.isPending ? 'Sending...' : 'Send test event'}
          </button>
          <button
            onClick={handleRotate}
            disabled={rotateMutation.isPending}
            className="flex items-center gap-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg text-[11px] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Rotate signing secret
          </button>
        </div>
      )}
    </div>
  );
};

/**
 * Developer API keys for /api/v1/public. Only the org owner can manage these
 * (the backend enforces it too) — a key can send messages as the whole org.
 */
export const DeveloperApiCard: React.FC = () => {
  const queryClient = useQueryClient();
  const [newKeyName, setNewKeyName] = useState('');
  // The raw key is only ever returned by the create call — once this is
  // dismissed there is no way to see it again.
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  const { data: apiKeys = [] } = useQuery<ApiKeyRow[]>({
    queryKey: ['api-keys'],
    queryFn: async () => {
      const res = await apiClient.get('/api-keys');
      return res.data.data;
    },
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiClient.post('/api-keys', { name: newKeyName });
      return res.data.data;
    },
    onSuccess: (data) => {
      setRevealedKey(data.key);
      setNewKeyName('');
      queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (err: any) => toast.error(errorMessage(err, 'Failed to create API key.')),
  });

  const revokeMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/api-keys/${id}`);
    },
    onSuccess: () => {
      toast.success('API key revoked');
      queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (err: any) => toast.error(errorMessage(err, 'Failed to revoke API key.')),
  });

  const handleRevoke = async (key: ApiKeyRow) => {
    const ok = await confirmAction({
      title: 'Revoke API key?',
      message: `"${key.name}" will stop working immediately. Any integration using it will start getting 401 errors.`,
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (ok) revokeMutation.mutate(key.id);
  };

  const sampleCurl = `curl -X POST ${API_BASE_URL}/public/messages \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-1042-shipped" \\
  -d '{"type":"template","to":"919876543210","template":{"name":"hello_world","language":"en_US"}}'`;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl">
      <div>
        <h3 className="font-semibold text-white flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-emerald-400" />
          Developer API
        </h3>
        <p className="text-xs text-slate-400 mt-1">
          Let your own app or server send WhatsApp messages from your connected number. Messages sent via the API appear
          in your Inbox and are billed from your wallet like any other send.
        </p>
      </div>

      {revealedKey && (
        <SecretReveal
          label="Copy your new API key now — it won't be shown again."
          value={revealedKey}
          onDismiss={() => setRevealedKey(null)}
        />
      )}

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={newKeyName}
          onChange={(e) => setNewKeyName(e.target.value)}
          placeholder="Key name, e.g. Order system"
          maxLength={100}
          className="flex-1 min-w-0 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500"
        />
        <button
          onClick={() => createMutation.mutate()}
          disabled={!newKeyName.trim() || createMutation.isPending}
          className="flex items-center justify-center gap-1.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-5 py-2 rounded-xl text-xs shadow-lg shadow-emerald-500/20 transition-all cursor-pointer disabled:opacity-50"
        >
          <Plus className="w-4 h-4" />
          {createMutation.isPending ? 'Creating...' : 'Generate API Key'}
        </button>
      </div>

      {apiKeys.length > 0 && (
        <div className="divide-y divide-slate-800 border border-slate-800 rounded-xl overflow-hidden">
          {apiKeys.map((key) => (
            <div key={key.id} className="flex items-center justify-between gap-3 px-4 py-3 bg-slate-950/50">
              <div className="min-w-0">
                <p className="text-sm text-white font-medium truncate">
                  {key.name}
                  {key.revokedAt && <span className="ml-2 text-[10px] uppercase text-rose-400 font-bold">Revoked</span>}
                </p>
                <p className="text-[11px] text-slate-500 font-mono truncate">
                  {key.keyPrefix}… · created {new Date(key.createdAt).toLocaleDateString()} ·{' '}
                  {key.lastUsedAt ? `last used ${new Date(key.lastUsedAt).toLocaleString()}` : 'never used'}
                </p>
              </div>
              {!key.revokedAt && (
                <button
                  onClick={() => handleRevoke(key)}
                  disabled={revokeMutation.isPending}
                  className="shrink-0 p-2 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50"
                  title="Revoke"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="pt-2 border-t border-slate-800/80 space-y-2">
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Quick start</h4>
        <pre className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-[11px] text-slate-300 font-mono overflow-x-auto whitespace-pre">
          {sampleCurl}
        </pre>
        <p className="text-[11px] text-slate-500 leading-relaxed">
          Endpoints: <code className="text-emerald-400">POST /public/messages</code> (types: text, template, image,
          video, audio, document) · <code className="text-emerald-400">GET /public/messages/:id</code> (delivery status) ·{' '}
          <code className="text-emerald-400">GET /public/templates</code> ·{' '}
          <code className="text-emerald-400">GET /public/balance</code>. Free-form text/media only works within 24h of
          the customer's last message — use an approved template otherwise. Template sends are blocked (HTTP 402) when
          the wallet can't cover them. Send an <code className="text-emerald-400">Idempotency-Key</code> header to make
          retries safe.{' '}
          <a href="https://wabtic.com/?tab=docs" target="_blank" rel="noreferrer" className="text-emerald-400 underline">
            Full API docs →
          </a>
        </p>
      </div>

      <WebhookSettings />
    </div>
  );
};

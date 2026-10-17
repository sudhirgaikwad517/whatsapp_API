import React, { useState } from 'react';
import {
  API_DOCS_DATA,
  API_ERRORS,
  API_BASE_URL,
  WEBHOOK_VERIFY_SAMPLES,
  WEBHOOK_EVENT_SAMPLES,
} from '@/lib/api-docs-data';
import { ApiEndpoint } from '@/types';
import { ApiPlayground } from '@/components/api-playground';
import { Search, Terminal, KeyRound, Clock, Wallet, Repeat, Webhook, AlertTriangle, Rocket, Copy, Check, Building } from 'lucide-react';

const APP_SETTINGS_URL = 'https://app.wabtic.com/settings';

const GUIDE_SECTIONS = [
  { id: 'quickstart', label: 'Quickstart', icon: Rocket },
  { id: 'authentication', label: 'Authentication', icon: KeyRound },
  { id: 'service-window', label: 'Phone numbers & 24h rule', icon: Clock },
  { id: 'billing', label: 'Billing & balance', icon: Wallet },
  { id: 'idempotency', label: 'Safe retries', icon: Repeat },
  { id: 'endpoints', label: 'API reference', icon: Terminal },
  { id: 'webhooks', label: 'Webhooks', icon: Webhook },
  { id: 'errors', label: 'Errors & limits', icon: AlertTriangle },
];

function scrollToSection(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative group">
      <button
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            // Clipboard blocked — the code is still selectable.
          }
        }}
        className="absolute top-2 right-2 p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-white border border-slate-700 cursor-pointer"
        title="Copy"
      >
        {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
      <pre className="bg-slate-950 p-4 pr-12 rounded-xl border border-slate-800 text-xs font-mono text-slate-300 overflow-x-auto leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Section({ id, title, icon: Icon, children }: { id: string; title: string; icon: any; children: React.ReactNode }) {
  return (
    <section
      id={id}
      className="scroll-mt-24 bg-white dark:bg-slate-900 p-5 sm:p-8 rounded-3xl border border-slate-200 dark:border-slate-800 space-y-4 shadow-xl min-w-0"
    >
      <h2 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
        <Icon className="w-5 h-5 text-emerald-500 shrink-0" />
        {title}
      </h2>
      <div className="space-y-4 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{children}</div>
    </section>
  );
}

const InlineCode = ({ children }: { children: React.ReactNode }) => (
  <code className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-950 text-emerald-600 dark:text-emerald-400 font-mono text-[0.85em] break-words">
    {children}
  </code>
);

export function DocsPage() {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedApi, setSelectedApi] = useState<ApiEndpoint>(API_DOCS_DATA[0]);
  const [verifyLang, setVerifyLang] = useState<'node' | 'python' | 'php'>('node');

  const query = searchQuery.toLowerCase();
  const filteredApis = API_DOCS_DATA.filter(
    (api) =>
      api.title.toLowerCase().includes(query) ||
      api.endpoint.toLowerCase().includes(query) ||
      api.category.toLowerCase().includes(query)
  );

  const selectEndpoint = (api: ApiEndpoint) => {
    setSelectedApi(api);
    scrollToSection('endpoints');
  };

  return (
    <div className="pt-12 pb-20 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
      {/* Header */}
      <div className="text-center max-w-3xl mx-auto space-y-4">
        <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-emerald-500/10 text-emerald-400 text-xs font-bold border border-emerald-500/20">
          <Terminal className="w-4 h-4" /> Wabtic Developer API
        </div>
        <h1 className="text-3xl sm:text-5xl font-extrabold text-slate-900 dark:text-white tracking-tight">
          WhatsApp API <span className="text-[#25D366]">Documentation</span>
        </h1>
        <p className="text-base text-slate-600 dark:text-slate-300">
          Send WhatsApp templates, text and media from your own app through your Wabtic number — with delivery-status
          webhooks, safe retries and wallet-based billing.
        </p>

        <div className="relative max-w-xl mx-auto pt-2">
          <Search className="w-5 h-5 text-slate-400 absolute left-4 top-5" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search endpoints (e.g. 'template', 'status', 'balance')..."
            className="w-full bg-white dark:bg-slate-900 text-slate-900 dark:text-white pl-12 pr-4 py-3.5 rounded-2xl border border-slate-300 dark:border-slate-800 shadow-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 text-sm"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Sidebar */}
        <aside className="lg:col-span-3 min-w-0">
          <div className="bg-white dark:bg-slate-900 p-4 rounded-3xl border border-slate-200 dark:border-slate-800 space-y-4 lg:sticky lg:top-24 shadow-xl">
            <div className="space-y-1">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-400 px-2 pb-1">Guides</div>
              {GUIDE_SECTIONS.map((s) => (
                <button
                  key={s.id}
                  onClick={() => scrollToSection(s.id)}
                  className="w-full text-left px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <s.icon className="w-3.5 h-3.5 text-emerald-500" />
                  {s.label}
                </button>
              ))}
            </div>

            <div className="space-y-1.5 pt-3 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-400 px-2 flex justify-between">
                <span>Endpoints</span>
                <span>{filteredApis.length}</span>
              </div>
              {filteredApis.map((api) => {
                const isSelected = selectedApi.id === api.id;
                return (
                  <button
                    key={api.id}
                    onClick={() => selectEndpoint(api)}
                    className={`w-full text-left p-2.5 rounded-xl transition-all flex items-start gap-2.5 cursor-pointer ${
                      isSelected
                        ? 'bg-[#25D366] text-slate-950 shadow-md font-bold'
                        : 'hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 ${
                        isSelected
                          ? 'bg-slate-950 text-emerald-400'
                          : api.method === 'POST'
                          ? 'bg-emerald-500/20 text-emerald-400'
                          : 'bg-blue-500/20 text-blue-400'
                      }`}
                    >
                      {api.method}
                    </span>
                    <span className="text-xs font-bold min-w-0 truncate">{api.title}</span>
                  </button>
                );
              })}
              {filteredApis.length === 0 && <p className="text-xs text-slate-400 px-2">No endpoints match.</p>}
            </div>
          </div>
        </aside>

        {/* Content */}
        <div className="lg:col-span-9 space-y-8 min-w-0">
          <Section id="quickstart" title="Quickstart" icon={Rocket}>
            <ol className="list-decimal pl-5 space-y-2">
              <li>
                Sign in to the Wabtic dashboard and connect your WhatsApp Business number (Settings → Meta Setup).
              </li>
              <li>
                Go to{' '}
                <a href={APP_SETTINGS_URL} className="text-emerald-500 underline" target="_blank" rel="noreferrer">
                  Settings → Developer API
                </a>{' '}
                and click <strong>Generate API Key</strong>. Copy it right away — it's shown only once. Only the
                organization owner can create keys.
              </li>
              <li>Make sure your wallet has balance (template messages are charged per message).</li>
              <li>Send your first message:</li>
            </ol>
            <CodeBlock
              code={`curl -X POST "${API_BASE_URL}/messages" \\
  -H "Authorization: Bearer $WABTIC_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"type":"template","to":"919876543210","template":{"name":"hello_world","language":"en_US"}}'`}
            />
            <p>
              A <InlineCode>201</InlineCode> response contains the message <InlineCode>id</InlineCode>. Track delivery
              with <InlineCode>GET /messages/{'{id}'}</InlineCode> or, better, a webhook. Every message sent through the
              API also appears in your Wabtic Inbox, so your team sees the full conversation.
            </p>
          </Section>

          <Section id="authentication" title="Authentication" icon={KeyRound}>
            <p>
              All requests go to <InlineCode>{API_BASE_URL}</InlineCode> and authenticate with your API key in the{' '}
              <InlineCode>Authorization</InlineCode> header (<InlineCode>X-API-Key</InlineCode> also works):
            </p>
            <CodeBlock code={`Authorization: Bearer wbt_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`} />
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Keys start with <InlineCode>wbt_live_</InlineCode> and act as your whole organization. Keep them on your
                server — never in a website, mobile app or public repository.
              </li>
              <li>
                Revoke a leaked or unused key in Settings → Developer API. Revocation takes effect immediately (requests
                get <InlineCode>401 INVALID_API_KEY</InlineCode>).
              </li>
              <li>
                Requests are rejected with <InlineCode>403</InlineCode> while your organization is suspended or your
                plan has expired.
              </li>
            </ul>
          </Section>

          <Section id="service-window" title="Phone numbers & the 24-hour rule" icon={Clock}>
            <p>
              Send <InlineCode>to</InlineCode> as the full number with country code — <InlineCode>919876543210</InlineCode>
              , <InlineCode>+91 98765 43210</InlineCode> and <InlineCode>+91-98765-43210</InlineCode> are all accepted.
              A bare 10-digit number is treated as an Indian number. If the number isn't a contact yet, it's created
              automatically.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-4 rounded-2xl bg-emerald-500/5 border border-emerald-500/20">
                <div className="font-bold text-slate-900 dark:text-white text-sm mb-1">Template messages</div>
                <p className="text-xs">
                  Allowed any time. The only way to start a conversation, or to reach someone whose last message to you
                  is more than 24 hours old.
                </p>
              </div>
              <div className="p-4 rounded-2xl bg-blue-500/5 border border-blue-500/20">
                <div className="font-bold text-slate-900 dark:text-white text-sm mb-1">Text & media messages</div>
                <p className="text-xs">
                  Only within 24 hours of the customer's <strong>last message to you</strong>. Sending a template does
                  not open this window — only a customer reply does. Outside it you get{' '}
                  <InlineCode>400 SERVICE_WINDOW_EXPIRED</InlineCode>.
                </p>
              </div>
            </div>
            <p>
              Contacts who reply <strong>STOP</strong> are opted out: marketing templates to them are blocked with{' '}
              <InlineCode>403 CONTACT_OPTED_OUT</InlineCode>. Utility and authentication (OTP) templates still go through.
            </p>
          </Section>

          <Section id="billing" title="Billing & balance" icon={Wallet}>
            <p>
              API messages are billed from the same prepaid wallet as the rest of Wabtic, at your plan's per-message
              rates (see the Billing page in the dashboard for your current rates).
            </p>
            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-100 dark:bg-slate-950 text-slate-400 font-bold">
                  <tr>
                    <th className="p-3">Message</th>
                    <th className="p-3">Charged?</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  <tr>
                    <td className="p-3 font-semibold">Marketing template</td>
                    <td className="p-3">Always, per message</td>
                  </tr>
                  <tr>
                    <td className="p-3 font-semibold">Authentication (OTP) template</td>
                    <td className="p-3">Always, per message</td>
                  </tr>
                  <tr>
                    <td className="p-3 font-semibold">Utility template</td>
                    <td className="p-3">Per message — free if the customer messaged you within the last 24 hours</td>
                  </tr>
                  <tr>
                    <td className="p-3 font-semibold">Text / media reply (inside 24h window)</td>
                    <td className="p-3">Free</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                The charge is checked and held <strong>before</strong> the message is sent. If your wallet can't cover it
                the message is not sent and you get <InlineCode>402 INSUFFICIENT_BALANCE</InlineCode> — your balance
                never goes negative from API sends, even with many requests in parallel.
              </li>
              <li>
                Messages that WhatsApp rejects (status <InlineCode>FAILED</InlineCode>) are not charged.
              </li>
              <li>
                Check what's left any time with <InlineCode>GET /balance</InlineCode>.
              </li>
            </ul>
          </Section>

          <Section id="idempotency" title="Safe retries (Idempotency-Key)" icon={Repeat}>
            <p>
              Network timeouts happen. If you retry a send without protection, the customer may get the message twice —
              and you pay twice. Send a unique <InlineCode>Idempotency-Key</InlineCode> header with each logical message
              (for example your order id + event):
            </p>
            <CodeBlock code={`Idempotency-Key: order-1042-shipped`} />
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Retrying with the same key and same body within 24 hours returns the <strong>original</strong> message
                (HTTP <InlineCode>200</InlineCode> with header <InlineCode>Idempotent-Replayed: true</InlineCode>)
                instead of sending again.
              </li>
              <li>
                If the first attempt is still running you get <InlineCode>409 IDEMPOTENCY_REQUEST_IN_PROGRESS</InlineCode>{' '}
                — wait a moment and retry.
              </li>
              <li>
                If the first attempt failed (e.g. insufficient balance), nothing is stored and you can retry with the
                same key.
              </li>
              <li>
                Reusing a key with a different body is rejected with <InlineCode>422 IDEMPOTENCY_KEY_REUSED</InlineCode>.
              </li>
            </ul>
          </Section>

          <div id="endpoints" className="scroll-mt-24 space-y-6 min-w-0">
            <div className="bg-white dark:bg-slate-900 p-5 sm:p-8 rounded-3xl border border-slate-200 dark:border-slate-800 space-y-5 shadow-xl">
              <div className="flex flex-wrap items-center gap-3">
                <span className="px-3 py-1 bg-emerald-500/20 text-emerald-400 font-bold rounded-lg text-xs">
                  {selectedApi.method}
                </span>
                <h2 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white">{selectedApi.title}</h2>
              </div>
              <code className="block font-mono text-xs sm:text-sm text-slate-500 dark:text-slate-400 break-all">
                {selectedApi.method} https://api.wabtic.com{selectedApi.endpoint}
              </code>
              <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{selectedApi.description}</p>

              {selectedApi.bodyParams && selectedApi.bodyParams.length > 0 && (
                <div className="space-y-3 pt-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Request Body Parameters</h4>
                  <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-100 dark:bg-slate-950 text-slate-400 font-bold">
                        <tr>
                          <th className="p-3">Field</th>
                          <th className="p-3">Type</th>
                          <th className="p-3">Required</th>
                          <th className="p-3">Description</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                        {selectedApi.bodyParams.map((param, idx) => (
                          <tr key={idx}>
                            <td className="p-3 font-mono font-bold text-emerald-500 whitespace-nowrap">{param.name}</td>
                            <td className="p-3 font-mono text-slate-400">{param.type}</td>
                            <td className="p-3">
                              {param.required ? (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-rose-500/20 text-rose-400">Required</span>
                              ) : (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-400">Optional</span>
                              )}
                            </td>
                            <td className="p-3 min-w-[200px]">{param.description}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <ApiPlayground selectedApi={selectedApi} />
          </div>

          <Section id="webhooks" title="Webhooks" icon={Webhook}>
            <p>
              Instead of polling, set a webhook URL in Settings → Developer API. Wabtic sends a signed{' '}
              <InlineCode>POST</InlineCode> to it for every event:
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <InlineCode>message.status</InlineCode> — a message you sent changed to <InlineCode>SENT</InlineCode>,{' '}
                <InlineCode>DELIVERED</InlineCode>, <InlineCode>READ</InlineCode> or <InlineCode>FAILED</InlineCode>.
                Statuses only move forward, never back.
              </li>
              <li>
                <InlineCode>message.received</InlineCode> — a customer messaged your number (text, button tap, list
                choice, media…).
              </li>
            </ul>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              <div className="space-y-2 min-w-0">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">message.status</h4>
                <CodeBlock code={JSON.stringify(WEBHOOK_EVENT_SAMPLES.status, null, 2)} />
              </div>
              <div className="space-y-2 min-w-0">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">message.received</h4>
                <CodeBlock code={JSON.stringify(WEBHOOK_EVENT_SAMPLES.received, null, 2)} />
              </div>
            </div>

            <h3 className="text-base font-bold text-slate-900 dark:text-white pt-2">Verify the signature</h3>
            <p>
              When you save the URL you get a signing secret (<InlineCode>whsec_…</InlineCode>), shown once. Each
              request carries <InlineCode>X-Wabtic-Timestamp</InlineCode> and{' '}
              <InlineCode>X-Wabtic-Signature: sha256=&lt;hex&gt;</InlineCode>, an HMAC-SHA256 of{' '}
              <InlineCode>{'`${timestamp}.${rawBody}`'}</InlineCode> with your secret. Reject requests whose signature
              doesn't match or whose timestamp is more than 5 minutes old.
            </p>
            <div className="flex gap-1 bg-slate-100 dark:bg-slate-950 p-1 rounded-xl border border-slate-200 dark:border-slate-800 w-fit">
              {(['node', 'python', 'php'] as const).map((lang) => (
                <button
                  key={lang}
                  onClick={() => setVerifyLang(lang)}
                  className={`px-3 py-1 rounded-lg text-xs font-semibold uppercase cursor-pointer ${
                    verifyLang === lang ? 'bg-emerald-500 text-slate-950' : 'text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {lang}
                </button>
              ))}
            </div>
            <CodeBlock code={WEBHOOK_VERIFY_SAMPLES[verifyLang]} />

            <h3 className="text-base font-bold text-slate-900 dark:text-white pt-2">Delivery & retries</h3>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>Respond with any <InlineCode>2xx</InlineCode> within 10 seconds. Do slow work after responding.</li>
              <li>
                Timeouts, network errors, <InlineCode>5xx</InlineCode>, <InlineCode>408</InlineCode> and{' '}
                <InlineCode>429</InlineCode> are retried up to 6 times with exponential backoff (5s, 10s, 20s…). Other{' '}
                <InlineCode>4xx</InlineCode> responses are not retried.
              </li>
              <li>
                A retry has the same <InlineCode>id</InlineCode> (also in <InlineCode>X-Wabtic-Event-Id</InlineCode>) —
                use it to ignore duplicates. Events can arrive out of order.
              </li>
              <li>
                The URL must be public <InlineCode>https://</InlineCode>. Redirects are not followed.
              </li>
              <li>Use <strong>Send test event</strong> in the dashboard to check your endpoint.</li>
            </ul>
          </Section>

          <Section id="errors" title="Errors & limits" icon={AlertTriangle}>
            <p>Errors always have the same shape:</p>
            <CodeBlock
              code={JSON.stringify(
                {
                  success: false,
                  error: {
                    code: 'TEMPLATE_NOT_FOUND',
                    message: 'Template "order_updte" was not found. Sync templates in the dashboard or check the name.',
                    timestamp: '2026-10-17T10:00:00.000Z',
                    requestId: '0d5b1c3e-9a2f-4b6e-8c1d-3e5f7a9b1c2d',
                  },
                },
                null,
                2
              )}
            />
            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-100 dark:bg-slate-950 text-slate-400 font-bold">
                  <tr>
                    <th className="p-3">HTTP</th>
                    <th className="p-3">code</th>
                    <th className="p-3">Meaning</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {API_ERRORS.map((e) => (
                    <tr key={e.code}>
                      <td className="p-3 font-mono font-bold whitespace-nowrap">{e.status}</td>
                      <td className="p-3 font-mono text-emerald-600 dark:text-emerald-400 break-all min-w-[160px]">{e.code}</td>
                      <td className="p-3 min-w-[200px]">{e.meaning}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>Rate limit:</strong> 120 requests per minute per API key. Standard{' '}
                <InlineCode>RateLimit-*</InlineCode> headers tell you how much is left.
              </li>
              <li>
                Include the <InlineCode>requestId</InlineCode> when contacting support about a failed request.
              </li>
            </ul>
          </Section>

          <div className="bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xl text-xs text-slate-600 dark:text-slate-400 space-y-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Building className="w-4 h-4 text-emerald-500" /> Merchant information
            </h3>
            <p>
              Wabtic is operated by <strong>PROWEXA TECHNOLOGIES PRIVATE LIMITED</strong> (CIN U62090PN2025PTC249889).
              Brand: Wabtic. MCC: 5734, 7372. Data localization: GCP Mumbai (asia-south1), RBI data-localization
              compliant. Messaging and AI credits are for business use only and are non-refundable — see the Refund
              Policy. Grievance officer: Mr. Rahul Sharma (grievance@prowexa.com).
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

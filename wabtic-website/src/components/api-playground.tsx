import React, { useEffect, useState } from 'react';
import { ApiEndpoint } from '@/types';
import { API_DOCS_DATA } from '@/lib/api-docs-data';
import { Copy, Check, CheckCircle, AlertCircle, Terminal } from 'lucide-react';

/**
 * Request builder + example responses for one endpoint. Deliberately does
 * not fire requests from the browser: a real call sends a real (billed)
 * WhatsApp message and would need the developer's secret key on this page.
 */
export function ApiPlayground({ selectedApi }: { selectedApi?: ApiEndpoint }) {
  const [activeEndpoint, setActiveEndpoint] = useState<ApiEndpoint>(selectedApi || API_DOCS_DATA[0]);
  const [activeTab, setActiveTab] = useState<'curl' | 'node' | 'python' | 'php'>('curl');
  const [responseIndex, setResponseIndex] = useState(0);
  const [copied, setCopied] = useState(false);

  // Follow the endpoint picked in the docs sidebar.
  useEffect(() => {
    if (selectedApi) {
      setActiveEndpoint(selectedApi);
      setResponseIndex(0);
    }
  }, [selectedApi]);

  const response = activeEndpoint.sampleResponses[responseIndex] || activeEndpoint.sampleResponses[0];
  const isSuccess = response && response.status >= 200 && response.status < 300;

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(activeEndpoint.codeSamples[activeTab]);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked — the code is still selectable.
    }
  };

  return (
    <div className="bg-slate-900 text-slate-100 rounded-3xl border border-slate-800 shadow-2xl overflow-hidden">
      <div className="bg-slate-950/80 px-4 sm:px-6 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 shrink-0">
            <Terminal className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="font-bold text-white text-base">Request & Response</h3>
            <p className="text-xs text-slate-400">Copy-ready code for every language, with real response shapes</p>
          </div>
        </div>

        <select
          value={activeEndpoint.id}
          onChange={(e) => {
            const found = API_DOCS_DATA.find((item) => item.id === e.target.value);
            if (found) {
              setActiveEndpoint(found);
              setResponseIndex(0);
            }
          }}
          className="w-full sm:w-auto bg-slate-800 text-white text-sm px-4 py-2 rounded-xl border border-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer"
        >
          {API_DOCS_DATA.map((api) => (
            <option key={api.id} value={api.id}>
              {api.method} — {api.title}
            </option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-800">
        <div className="p-4 sm:p-6 space-y-6 min-w-0">
          <div>
            <div className="flex items-center gap-2 mb-2 min-w-0">
              <span
                className={`px-2.5 py-1 rounded-lg text-xs font-bold shrink-0 ${
                  activeEndpoint.method === 'POST'
                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                    : 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                }`}
              >
                {activeEndpoint.method}
              </span>
              <span className="font-mono text-xs sm:text-sm font-semibold text-white break-all">
                https://api.wabtic.com{activeEndpoint.endpoint}
              </span>
            </div>
          </div>

          <div>
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-2">Request Headers</h4>
            <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 text-xs font-mono space-y-1">
              {Object.entries(activeEndpoint.headers).map(([key, value]) => (
                <div key={key} className="flex flex-wrap gap-x-2">
                  <span className="text-emerald-400">{key}:</span>
                  <span className="text-slate-300 break-all">{value}</span>
                </div>
              ))}
            </div>
          </div>

          {activeEndpoint.samplePayload && (
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-2">Request Body</h4>
              <pre className="bg-slate-950 text-emerald-300 font-mono text-xs p-3.5 rounded-xl border border-slate-800 overflow-x-auto leading-relaxed">
                <code>{JSON.stringify(activeEndpoint.samplePayload, null, 2)}</code>
              </pre>
            </div>
          )}

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <div className="flex gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
                {(['curl', 'node', 'python', 'php'] as const).map((tab) => (
                  <button
                    key={tab}
                    onClick={() => setActiveTab(tab)}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold uppercase transition-colors cursor-pointer ${
                      activeTab === tab ? 'bg-emerald-500 text-slate-950' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
              <button
                onClick={handleCopyCode}
                className="flex items-center gap-1 text-xs text-slate-400 hover:text-white bg-slate-800 px-2.5 py-1 rounded-lg border border-slate-700 cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy Code'}
              </button>
            </div>

            <pre className="bg-slate-950 p-4 rounded-xl border border-slate-800 text-xs font-mono text-slate-300 overflow-x-auto max-h-96 leading-relaxed">
              <code>{activeEndpoint.codeSamples[activeTab]}</code>
            </pre>
          </div>
        </div>

        <div className="p-4 sm:p-6 space-y-4 bg-slate-950/40 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-800">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Example Response</h4>
            <div className="flex flex-wrap gap-1.5">
              {activeEndpoint.sampleResponses.map((r, idx) => {
                const ok = r.status >= 200 && r.status < 300;
                return (
                  <button
                    key={idx}
                    onClick={() => setResponseIndex(idx)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-bold border cursor-pointer ${
                      idx === responseIndex
                        ? ok
                          ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                          : 'bg-rose-500/20 text-rose-400 border-rose-500/40'
                        : 'text-slate-400 border-slate-800 hover:text-white'
                    }`}
                  >
                    {r.status}
                  </button>
                );
              })}
            </div>
          </div>

          {response && (
            <div className={`flex items-center gap-1.5 text-xs font-semibold ${isSuccess ? 'text-emerald-400' : 'text-rose-400'}`}>
              {isSuccess ? <CheckCircle className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
              {response.title}
            </div>
          )}

          <pre className="bg-slate-950 p-4 rounded-xl border border-slate-800 text-xs font-mono text-emerald-300 overflow-x-auto min-h-[200px] max-h-[500px] leading-relaxed">
            <code>{JSON.stringify(response?.body, null, 2)}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}

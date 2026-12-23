import React, { useState } from 'react';
import { Code2, Copy, Check, KeyRound, Shield, Terminal, X } from 'lucide-react';
import { AppConfig } from '../types';
import { useLanguage } from '../contexts/LanguageContext';

interface ApiDocsModalProps {
  config: AppConfig;
  isOpen: boolean;
  onClose: () => void;
}

type AuthTab = 'token' | 'key';
type LangTab = 'curl' | 'python' | 'node';

const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
};

export const ApiDocsModal: React.FC<ApiDocsModalProps> = ({ config, isOpen, onClose }) => {
  const { t } = useLanguage();
  const [authTab, setAuthTab] = useState<AuthTab>('token');
  const [langTab, setLangTab] = useState<LangTab>('curl');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (!isOpen) return null;

  const baseUrl = typeof window !== 'undefined' && window.location.origin
    ? window.location.origin
    : 'https://mtroxy.com';

  const authHeaderName = authTab === 'token' ? 'Authorization' : 'X-Proxy6-Key';
  const authHeaderValue = authTab === 'token' ? 'Bearer YOUR_MTROXY_TOKEN' : 'YOUR_PROXY6_API_KEY';

  const payload = {
    count: config.count || 1,
    period: config.period || 7,
    country: config.country || 'br',
    version: config.version || '4',
    type: config.type || 'auto',
    description: config.description || '',
    maxReuse: 3,
  };

  const payloadJson = JSON.stringify(payload, null, 2);
  const compactJson = JSON.stringify(payload);

  const snippets: Record<LangTab, string> = {
    curl: `curl -X POST "${baseUrl}/api/acquire" \\
  -H "Content-Type: application/json" \\
  -H "${authHeaderName}: ${authHeaderValue}" \\
  -d '${compactJson}'`,
    python: `import requests

res = requests.post(
    "${baseUrl}/api/acquire",
    headers={
        "${authHeaderName}": "${authHeaderValue}",
    },
    json=${JSON.stringify(payload, null, 4).replace(/: true/g, ': True').replace(/: false/g, ': False')},
    timeout=30,
)
res.raise_for_status()
data = res.json()
print(data["formatted"])`,
    node: `const res = await fetch("${baseUrl}/api/acquire", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "${authHeaderName}": "${authHeaderValue}",
  },
  body: JSON.stringify(${payloadJson}),
});
const data = await res.json();
console.log(data.formatted);`,
  };

  const textSnippet = `curl -s -X POST "${baseUrl}/api/acquire?format=text" \\
  -H "Content-Type: application/json" \\
  -H "${authHeaderName}: ${authHeaderValue}" \\
  -d '${compactJson}'`;

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex justify-end">
      <div className="w-full max-w-xl bg-slate-900 h-full shadow-2xl border-l border-slate-700 p-6 overflow-y-auto space-y-6">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <Code2 className="text-blue-500" />
            {t('apiTitle')}
          </h2>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition-colors"
            aria-label={t('close')}
          >
            <X size={20} />
          </button>
        </div>

        <p className="text-sm text-slate-400 leading-relaxed">
          {t('apiSubtitle')}
        </p>

        {/* Auth mode tabs */}
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => setAuthTab('token')}
            className={`p-3 rounded-xl border text-left transition-colors ${
              authTab === 'token'
                ? 'bg-blue-600/20 border-blue-500 text-white'
                : 'bg-slate-800/60 border-slate-700 text-slate-400 hover:bg-slate-800'
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Shield size={15} className={authTab === 'token' ? 'text-blue-400' : 'text-slate-500'} />
              {t('apiInternalTeam')}
            </div>
            <div className="text-xs text-slate-400 mt-1">{t('apiInternalDesc')}</div>
          </button>
          <button
            onClick={() => setAuthTab('key')}
            className={`p-3 rounded-xl border text-left transition-colors ${
              authTab === 'key'
                ? 'bg-emerald-600/20 border-emerald-500 text-white'
                : 'bg-slate-800/60 border-slate-700 text-slate-400 hover:bg-slate-800'
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <KeyRound size={15} className={authTab === 'key' ? 'text-emerald-400' : 'text-slate-500'} />
              {t('apiPartnerTeam')}
            </div>
            <div className="text-xs text-slate-400 mt-1">{t('apiPartnerDesc')}</div>
          </button>
        </div>

        {/* Endpoints */}
        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">{t('apiEndpoints')}</h3>
          <div className="bg-slate-950/70 border border-slate-800 rounded-xl divide-y divide-slate-800 text-xs font-mono">
            <div className="p-3 flex items-center justify-between gap-2">
              <div>
                <span className="text-emerald-400 font-bold mr-2">GET</span>
                <span className="text-slate-200">/api/health</span>
              </div>
              <span className="text-slate-500 font-sans">Public</span>
            </div>
            <div className="p-3 flex items-center justify-between gap-2">
              <div>
                <span className="text-emerald-400 font-bold mr-2">GET</span>
                <span className="text-slate-200">/api/balance</span>
              </div>
              <span className="text-slate-500 font-sans">Auth</span>
            </div>
            <div className="p-3 flex items-center justify-between gap-2">
              <div>
                <span className="text-emerald-400 font-bold mr-2">GET</span>
                <span className="text-slate-200">/api/proxies?state=active</span>
              </div>
              <span className="text-slate-500 font-sans">Auth</span>
            </div>
            <div className="p-3 flex items-center justify-between gap-2">
              <div>
                <span className="text-blue-400 font-bold mr-2">POST</span>
                <span className="text-slate-200">/api/acquire</span>
              </div>
              <span className="text-slate-500 font-sans">Auth · ?format=text</span>
            </div>
          </div>
        </div>

        {/* Code Example */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
              <Terminal size={13} /> {t('apiQuickExample')}
            </h3>
            <div className="flex gap-1 bg-slate-800 p-0.5 rounded-lg">
              {(['curl', 'python', 'node'] as LangTab[]).map((lang) => (
                <button
                  key={lang}
                  onClick={() => setLangTab(lang)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                    langTab === lang ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {lang === 'curl' ? 'cURL' : lang === 'python' ? 'Python' : 'Node.js'}
                </button>
              ))}
            </div>
          </div>

          <div className="relative bg-slate-950 border border-slate-800 rounded-xl p-4">
            <button
              onClick={() => handleCopy('main', snippets[langTab])}
              className="absolute top-2.5 right-2.5 p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
              title={t('copy')}
            >
              {copiedId === 'main' ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
            </button>
            <pre className="text-xs text-slate-300 font-mono overflow-x-auto pr-8 leading-relaxed">
              <code>{snippets[langTab]}</code>
            </pre>
          </div>
        </div>

        {/* Plain-text one-liner */}
        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">{t('apiPlainText')}</h3>
          <div className="relative bg-slate-950 border border-slate-800 rounded-xl p-4">
            <button
              onClick={() => handleCopy('text', textSnippet)}
              className="absolute top-2.5 right-2.5 p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
              title={t('copy')}
            >
              {copiedId === 'text' ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
            </button>
            <pre className="text-xs text-emerald-300 font-mono overflow-x-auto pr-8 leading-relaxed">
              <code>{textSnippet}</code>
            </pre>
          </div>
        </div>

        {/* Server env setup note */}
        <div className="bg-slate-800/60 border border-slate-700 rounded-xl p-4 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">{t('apiEnvSetup')}</h3>
          <p className="text-xs text-slate-400 leading-relaxed">
            {authTab === 'token' ? t('apiEnvInternal') : t('apiEnvPartner')}
          </p>
          {authTab === 'token' && (
            <pre className="text-xs font-mono bg-slate-950 border border-slate-800 rounded-lg p-3 text-slate-300 overflow-x-auto">
{`PROXY6_API_KEY=...
MTROXY_API_TOKENS=team1_token,team2_token`}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};

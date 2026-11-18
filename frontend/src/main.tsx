import './lib/hardening';
import { initSentry } from './lib/sentry';
import './i18n';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import './index.css';
import './styles/futuristic.css';
import { ToastProvider } from './components/ToastProvider';
import { AuthProvider } from './contexts/AuthContext';
import { TenantProvider } from './contexts/TenantContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { registerSW } from 'virtual:pwa-register';
import { initObservatory } from './lib/observatory';
import { initIntegrityTripwire } from './lib/integrity';
import ObservatoryErrorBoundary from './components/ObservatoryErrorBoundary';

function showUpdatePromptBanner(onConfirmReload: () => void) {
  if (typeof document === 'undefined' || document.getElementById('flowops-sw-update')) return;
  const banner = document.createElement('div');
  banner.id = 'flowops-sw-update';
  banner.setAttribute('role', 'status');
  banner.style.cssText =
    'position:fixed;bottom:16px;right:16px;z-index:99999;max-width:360px;background:#0b1628;color:#fff;border:1px solid rgba(56,189,248,0.4);border-radius:16px;padding:14px 16px;box-shadow:0 20px 50px rgba(0,0,0,0.45);font-family:system-ui,sans-serif;font-size:13px;';
  const msg = document.createElement('p');
  msg.textContent = 'A FlowOps system update is ready. Reload when convenient to sync.';
  msg.style.cssText = 'margin:0 0 10px 0;line-height:1.4;color:#e2e8f0;';
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
  const later = document.createElement('button');
  later.type = 'button';
  later.textContent = 'Later';
  later.style.cssText = 'background:rgba(255,255,255,0.08);color:#cbd5e1;border:none;border-radius:10px;padding:6px 12px;font-weight:700;cursor:pointer;';
  later.onclick = () => banner.remove();
  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.textContent = 'Reload now';
  reloadBtn.style.cssText = 'background:#0ea5e9;color:#fff;border:none;border-radius:10px;padding:6px 12px;font-weight:700;cursor:pointer;';
  reloadBtn.onclick = () => {
    banner.remove();
    onConfirmReload();
  };
  row.append(later, reloadBtn);
  banner.append(msg, row);
  document.body.appendChild(banner);
}

const updateSW = registerSW({
  onNeedRefresh() {
    showUpdatePromptBanner(() => { void updateSW(true); });
  },
  onOfflineReady() {
    // PWA is ready for offline use — no console output needed in production.
  },
});

// One-time self-heal: older builds shipped a hand-rolled `/service-worker.js`
// that cached a stale app shell (and a non-existent /manifest.json), which left
// installed desktop apps showing a blank icon. Unregister that legacy worker and
// drop its caches so the vite-plugin-pwa worker (with correct icons) takes over.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations?.().then((regs) => {
    regs.forEach((r) => {
      if ((r.active?.scriptURL || '').endsWith('/service-worker.js')) {
        r.unregister();
      }
    });
  }).catch(() => undefined);
  if ('caches' in window) {
    caches.keys().then((keys) =>
      keys.filter((k) => k.startsWith('flowops-v')).forEach((k) => caches.delete(k)),
    ).catch(() => undefined);
  }
}

initSentry();
initObservatory();
initIntegrityTripwire();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <ObservatoryErrorBoundary>
        <ThemeProvider>
          <AuthProvider>
            <TenantProvider>
              <ToastProvider>
                <App />
              </ToastProvider>
            </TenantProvider>
          </AuthProvider>
        </ThemeProvider>
      </ObservatoryErrorBoundary>
    </BrowserRouter>
  </React.StrictMode>
);

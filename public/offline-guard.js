// offline-guard.js — Gestion unifiée du mode hors ligne à l'image de Nzembo (app, admin, landing)
(function () {
  if (typeof window === 'undefined' || window.__nzemboOfflineGuardInit) return;
  window.__nzemboOfflineGuardInit = true;

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {});
    });
  }

  var OVERLAY_ID = 'nzembo-offline-overlay';

  function createOverlay() {
    var existing = document.getElementById(OVERLAY_ID);
    if (existing) return existing;

    var el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'Vous êtes hors ligne — Nzembo');
    el.style.cssText = 'position:fixed;inset:0;z-index:99999;display:none;align-items:center;justify-content:center;padding:24px;background:rgba(14,27,23,0.92);backdrop-filter:blur(10px);font-family:Figtree,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';

    el.innerHTML = ''
      + '<div style="width:100%;max-width:440px;background:var(--nz-surface,#16271F);color:var(--nz-text,#F3EFE4);border:1px solid var(--nz-border,#243A30);border-radius:24px;padding:36px 28px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,0.45);">'
      + '  <div style="display:inline-flex;align-items:center;gap:10px;margin-bottom:20px;">'
      + '    <span style="width:38px;height:38px;border-radius:11px;background:#0E1B17;border:1px solid rgba(245,184,61,0.4);display:inline-flex;align-items:center;justify-content:center;">'
      + '      <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><rect x="4" y="8" width="3" height="8" rx="1.5" fill="#F5B83D"/><rect x="10.5" y="4" width="3" height="16" rx="1.5" fill="#F5B83D"/><rect x="17" y="7" width="3" height="10" rx="1.5" fill="#F5B83D"/></svg>'
      + '    </span>'
      + '    <span style="font-size:19px;font-weight:800;letter-spacing:-0.02em;">Nzembo</span>'
      + '  </div>'
      + '  <div style="width:68px;height:68px;border-radius:20px;background:rgba(245,184,61,0.14);color:#F5B83D;display:flex;align-items:center;justify-content:center;margin:0 auto 18px;">'
      + '    <svg width="32" height="32" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M8.111 16.404a5.5 5.5 0 017.778 0M12 20h.01M3 3l18 18M4.93 10.93a10 10 0 0114.14 0M1.5 7.5a15 15 0 0121 0"/></svg>'
      + '  </div>'
      + '  <h2 style="font-size:21px;font-weight:800;margin:0 0 8px 0;">Vous êtes hors ligne</h2>'
      + '  <p style="font-size:13.5px;line-height:1.55;color:var(--nz-muted,#9DB0A6);margin:0 0 22px 0;">Connexion internet interrompue. Vérifie ton réseau Wi-Fi ou tes données mobiles pour retrouver Nzembo.</p>'
      + '  <button type="button" id="nzembo-offline-retry-btn" style="display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 22px;border-radius:12px;border:none;background:#E8A317;color:#1B1405;font-size:13.5px;font-weight:800;cursor:pointer;">Réessayer la connexion</button>'
      + '  <p id="nzembo-offline-status" style="margin:12px 0 0 0;font-size:12px;font-weight:600;color:#F5B83D;min-height:16px;"></p>'
      + '</div>';

    document.body.appendChild(el);
    var retryBtn = document.getElementById('nzembo-offline-retry-btn');
    if (retryBtn) {
      retryBtn.addEventListener('click', function () {
        var st = document.getElementById('nzembo-offline-status');
        if (navigator.onLine) {
          el.style.display = 'none';
          return;
        }
        if (st) st.textContent = 'Vérification en cours...';
        fetch('/favicon.svg?t=' + Date.now(), { method: 'HEAD', cache: 'no-store' })
          .then(function () {
            el.style.display = 'none';
          })
          .catch(function () {
            if (st) st.textContent = 'Toujours hors ligne. Vérifie ta connexion.';
          });
      });
    }
    return el;
  }

  function updateOfflineState() {
    if (!document.body) return;
    if (navigator.onLine === false) {
      var overlay = createOverlay();
      var st = document.getElementById('nzembo-offline-status');
      if (st) st.textContent = '';
      overlay.style.display = 'flex';
    } else {
      var existing = document.getElementById(OVERLAY_ID);
      if (existing) existing.style.display = 'none';
    }
  }

  window.addEventListener('offline', updateOfflineState);
  window.addEventListener('online', updateOfflineState);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', updateOfflineState);
  } else {
    updateOfflineState();
  }
})();

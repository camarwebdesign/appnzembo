// Nzembo App — Verrouillage strict anti-zoom (pinch, double-tap, Ctrl/Cmd + molette/trackpad/clavier, Safari gestures)
(function () {
  'use strict';
  if (window.__nzemboZoomLocked) return;
  window.__nzemboZoomLocked = true;

  var VIEWPORT_CONTENT = 'width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover';

  function enforceViewportMeta() {
    try {
      var meta = document.querySelector('meta[name="viewport"]');
      if (!meta && document.head) {
        meta = document.createElement('meta');
        meta.setAttribute('name', 'viewport');
        document.head.appendChild(meta);
      }
      if (meta && meta.getAttribute('content') !== VIEWPORT_CONTENT) {
        meta.setAttribute('content', VIEWPORT_CONTENT);
      }
    } catch (e) {}
  }

  enforceViewportMeta();

  function preventZoomEvent(e) {
    if (e && e.cancelable !== false) {
      e.preventDefault();
    }
  }

  // 1. Blocage pinch-to-zoom multi-doigts (Android / iOS / écrans tactiles)
  document.addEventListener('touchstart', function (e) {
    if (e.touches && e.touches.length > 1) {
      preventZoomEvent(e);
    }
  }, { passive: false });

  document.addEventListener('touchmove', function (e) {
    if ((e.touches && e.touches.length > 1) || (typeof e.scale === 'number' && e.scale !== 1)) {
      preventZoomEvent(e);
    }
  }, { passive: false });

  // 2. Blocage des gestes de zoom Safari (iOS / iPadOS / macOS)
  document.addEventListener('gesturestart', preventZoomEvent, { passive: false });
  document.addEventListener('gesturechange', preventZoomEvent, { passive: false });
  document.addEventListener('gestureend', preventZoomEvent, { passive: false });

  // 3. Blocage du zoom par double-tap (hors contrôles interactifs pour préserver les clics rapides)
  var lastTouchEnd = 0;
  var INTERACTIVE_SELECTOR = 'input, textarea, select, option, button, a, label, audio, video, [role="button"], [contenteditable="true"]';
  document.addEventListener('touchend', function (e) {
    var now = Date.now();
    if (now - lastTouchEnd <= 300) {
      var target = e.target;
      var isInteractive = target && typeof target.closest === 'function' && target.closest(INTERACTIVE_SELECTOR);
      if (!isInteractive) {
        preventZoomEvent(e);
      }
    }
    lastTouchEnd = now;
  }, { passive: false });

  // 4. Blocage zoom molette / trackpad (Ctrl + wheel / Cmd + wheel / pinch trackpad)
  window.addEventListener('wheel', function (e) {
    if (e.ctrlKey || e.metaKey) {
      preventZoomEvent(e);
    }
  }, { passive: false });

  // 5. Blocage raccourcis clavier de zoom (Ctrl/Cmd + '+', '-', '=', '_', '0', Pavé numérique)
  window.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey)) return;
    var key = e.key;
    var code = e.code;
    var kc = e.keyCode || e.which;
    if (
      key === '+' || key === '-' || key === '=' || key === '_' || key === '0' ||
      key === 'Add' || key === 'Subtract' ||
      code === 'Equal' || code === 'Minus' || code === 'Digit0' ||
      code === 'NumpadAdd' || code === 'NumpadSubtract' || code === 'Numpad0' ||
      kc === 61 || kc === 107 || kc === 109 || kc === 173 || kc === 187 || kc === 189 || kc === 48 || kc === 96
    ) {
      preventZoomEvent(e);
    }
  }, { passive: false });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', enforceViewportMeta, { once: true });
  }
})();

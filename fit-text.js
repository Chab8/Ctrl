// Achica la letra de los números grandes (saldos, totales, métricas) cuando no
// entran en su tarjeta, en lugar de cortarlos o dejar que se salgan. Vuelve a
// medir cuando cambia el texto (incluida la animación de conteo) o el tamaño.
(() => {
  'use strict';
  const SELECTOR = '.stat-value, .flow-metric-value';
  const MIN_SCALE = 0.5;
  const MIN_PX = 11;
  const pending = new Set();
  let frame = 0;

  function fit(el) {
    if (!el.isConnected) return;
    el.style.fontSize = '';
    if (!el.clientWidth || el.scrollWidth <= el.clientWidth + 0.5) return;
    const base = parseFloat(getComputedStyle(el).fontSize);
    const min = Math.max(MIN_PX, base * MIN_SCALE);
    // Primera aproximación proporcional y luego ajuste fino de a medio píxel.
    let size = Math.max(min, Math.floor(base * el.clientWidth / el.scrollWidth * 2) / 2);
    el.style.fontSize = size + 'px';
    while (el.scrollWidth > el.clientWidth + 0.5 && size > min) {
      size = Math.max(min, size - 0.5);
      el.style.fontSize = size + 'px';
    }
  }

  function flush() {
    frame = 0;
    const items = [...pending];
    pending.clear();
    items.forEach(fit);
  }

  function queue(el) {
    pending.add(el);
    if (!frame) frame = requestAnimationFrame(flush);
  }

  function queueAll() {
    document.querySelectorAll(SELECTOR).forEach(queue);
  }

  function targetOf(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return el && el.closest ? el.closest(SELECTOR) : null;
  }

  function start() {
    queueAll();
    new MutationObserver(records => {
      for (const r of records) {
        const own = targetOf(r.target);
        if (own) { queue(own); continue; }
        r.addedNodes.forEach(n => {
          if (n.nodeType !== 1) return;
          if (n.matches(SELECTOR)) queue(n);
          n.querySelectorAll(SELECTOR).forEach(queue);
        });
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    // Una tarjeta puede pasar de oculta a visible (cambio de sección) o cambiar
    // de ancho (rotación, barra lateral): en ambos casos se vuelve a medir.
    new MutationObserver(queueAll).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
    window.addEventListener('resize', queueAll);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueAll);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();

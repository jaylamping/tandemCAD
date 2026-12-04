// Zero-lag Studio Tooltip engine: replaces sluggish OS native title="" tooltips
// with instant-glide frosted hints, automatic keyboard shortcut badges, and edge-safe auto-flip.

let tipEl: HTMLDivElement | null = null;
let currentTarget: HTMLElement | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let lastHideAt = 0;

const FIRST_DELAY_MS = 85;
const WARM_WINDOW_MS = 350;

function ensureEl(): HTMLDivElement {
  if (tipEl) return tipEl;
  tipEl = document.createElement('div');
  tipEl.className = 'studio-tip';
  tipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(tipEl);
  return tipEl;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function renderTipContent(raw: string): string {
  // Parse trailing "(K)" or "(J or ↑)" shortcut hints into crisp <kbd> badges
  const m = raw.match(/^(.*?)\s*\(([^()]{1,14})\)$/);
  if (m) {
    const label = m[1].trim();
    const kbdRaw = m[2].trim();
    const isShortcut =
      kbdRaw.length <= 2 ||
      /^(Esc|Tab|Enter|Space|Del|⌘↵|Ctrl|Shift|[A-Z0-9\[\]?/]|.+\s+or\s+.+)$/i.test(kbdRaw);
    if (isShortcut && label) {
      const parts = kbdRaw.split(/\s+or\s+/i).map((k) => `<kbd>${escapeHtml(k.trim())}</kbd>`).join('');
      return `<span class="st-lbl">${escapeHtml(label)}</span><span class="st-keys">${parts}</span>`;
    }
  }
  return `<span class="st-lbl">${escapeHtml(raw)}</span>`;
}

function positionTip(target: HTMLElement, el: HTMLDivElement) {
  const r = target.getBoundingClientRect();
  const tw = el.offsetWidth;
  const th = el.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 8;

  // Prefer above for bottom HUD controls (avoids OS dock), below for topbar controls
  const preferAbove = r.top > vh * 0.55 || r.bottom + gap + th > vh - 10;
  let top = preferAbove ? r.top - th - gap : r.bottom + gap;
  if (top < 8) top = r.bottom + gap;
  if (top + th > vh - 8) top = Math.max(8, r.top - th - gap);

  let left = r.left + r.width / 2 - tw / 2;
  left = Math.max(10, Math.min(vw - tw - 10, left));

  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  el.dataset.side = top < r.top ? 'top' : 'bottom';
}

function showNow(target: HTMLElement) {
  const raw = target.dataset.tip || '';
  if (!raw) return;
  const el = ensureEl();
  el.innerHTML = renderTipContent(raw);
  el.classList.remove('open');
  el.style.visibility = 'hidden';
  el.style.display = 'inline-flex';
  positionTip(target, el);
  el.style.visibility = '';
  // Force one layout flush only when appearing cold; warm switches stay crisp
  void el.offsetWidth;
  el.classList.add('open');
}

function hide(markWarm = true) {
  if (showTimer) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  currentTarget = null;
  if (tipEl && tipEl.classList.contains('open')) {
    tipEl.classList.remove('open');
    if (markWarm) lastHideAt = performance.now();
  }
}

function resolveTipTarget(start: EventTarget | null): HTMLElement | null {
  if (!(start instanceof Element)) return null;
  const el = start.closest<HTMLElement>('[data-tip], button[title], label[title], a[title], [role="button"][title]');
  if (!el) return null;
  const native = el.getAttribute('title');
  if (native) {
    el.dataset.tip = native;
    el.removeAttribute('title');
  }
  return el.dataset.tip ? el : null;
}

export function initStudioTooltips() {
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const t = resolveTipTarget(e.target);
    if (!t) {
      if (currentTarget) hide(true);
      return;
    }
    if (t === currentTarget) return;
    const warm = !!currentTarget || performance.now() - lastHideAt < WARM_WINDOW_MS;
    if (showTimer) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    currentTarget = t;
    if (warm) {
      showNow(t);
    } else {
      showTimer = setTimeout(() => {
        showTimer = null;
        if (currentTarget === t && t.isConnected) showNow(t);
      }, FIRST_DELAY_MS);
    }
  });

  document.addEventListener('pointerout', (e) => {
    if (!currentTarget) return;
    const next = resolveTipTarget(e.relatedTarget);
    if (next === currentTarget) return;
    if (!next) hide(true);
  });

  document.addEventListener('pointerdown', () => hide(false), true);
  document.addEventListener('scroll', () => hide(false), true);
  window.addEventListener('blur', () => hide(false));
}

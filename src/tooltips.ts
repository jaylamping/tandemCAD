// Zero-lag Studio Tooltip engine: replaces sluggish OS native title="" tooltips
// with instant-glide frosted hints, accessible aria-label preservation, keyboard focus support,
// and edge-safe auto-flip.

let tipEl: HTMLDivElement | null = null;
let currentTarget: HTMLElement | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let lastHideAt = 0;
let initialized = false;

const FIRST_DELAY_MS = 260;
const WARM_WINDOW_MS = 380;
const TIP_ID = 'studio-tooltip';

function ensureEl(): HTMLDivElement {
  if (tipEl) return tipEl;
  tipEl = document.createElement('div');
  tipEl.id = TIP_ID;
  tipEl.className = 'studio-tip';
  tipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(tipEl);
  return tipEl;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c]!);
}

function renderTipContent(raw: string): string {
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

function showNow(target: HTMLElement, warm: boolean) {
  const raw = target.dataset.tip || '';
  if (!raw) return;
  const el = ensureEl();
  el.innerHTML = renderTipContent(raw);
  el.style.display = 'inline-flex';
  if (!warm || !el.classList.contains('open')) {
    el.style.visibility = 'hidden';
    positionTip(target, el);
    el.style.visibility = '';
    void el.offsetWidth;
    el.classList.add('open');
  } else {
    // Update in place on warm glide — zero re-fade flash!
    positionTip(target, el);
  }
  target.setAttribute('aria-describedby', TIP_ID);
}

function hide(markWarm = true) {
  if (showTimer) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  if (currentTarget) {
    if (currentTarget.getAttribute('aria-describedby') === TIP_ID) {
      currentTarget.removeAttribute('aria-describedby');
    }
    currentTarget = null;
  }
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
    // Preserve accessible name for icon-only controls before removing native title
    if (!el.getAttribute('aria-label') && !el.textContent?.trim()) {
      el.setAttribute('aria-label', native);
    }
    el.dataset.tip = native;
    el.removeAttribute('title');
  }
  return el.dataset.tip ? el : null;
}

export function initStudioTooltips() {
  if (initialized) return;
  initialized = true;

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
    if (currentTarget?.getAttribute('aria-describedby') === TIP_ID) {
      currentTarget.removeAttribute('aria-describedby');
    }
    currentTarget = t;
    if (warm) {
      showNow(t, true);
    } else {
      showTimer = setTimeout(() => {
        showTimer = null;
        if (currentTarget === t && t.isConnected) showNow(t, false);
      }, FIRST_DELAY_MS);
    }
  });

  document.addEventListener('pointerout', (e) => {
    if (!currentTarget) return;
    const next = resolveTipTarget(e.relatedTarget);
    if (next === currentTarget) return;
    if (!next) hide(true);
  });

  // Keyboard focus accessibility
  document.addEventListener('focusin', (e) => {
    const t = resolveTipTarget(e.target);
    if (!t || !t.matches(':focus-visible')) return;
    currentTarget = t;
    showNow(t, false);
  });
  document.addEventListener('focusout', () => hide(false));

  document.addEventListener('pointerdown', () => hide(false), true);
  document.addEventListener(
    'scroll',
    (e) => {
      // Ignore streaming autoscroll inside the agent chat feed
      if (e.target instanceof Element && e.target.id === 'agent-feed') return;
      hide(false);
    },
    true,
  );
  window.addEventListener('blur', () => hide(false));
}

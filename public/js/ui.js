'use strict';
import { el } from './dom.js?v=1.14.0';

export function stored(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : JSON.parse(v);
  } catch { return fallback; }
}

export function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

// A Set that survives reloads.
export function persistedSet(key) {
  const saved = stored(key, []);
  const set = new Set(Array.isArray(saved) ? saved : []);
  const add = set.add.bind(set), del = set.delete.bind(set);
  set.add = v => { if (!set.has(v)) { add(v); store(key, [...set]); } return set; };
  set.delete = v => { const had = del(v); if (had) store(key, [...set]); return had; };
  return set;
}

// ---- Toasts ----------------------------------------------------------------
const TOAST_MS = 5000;
const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function toast(text, { bad = false, sticky = false } = {}) {
  const host = document.getElementById('toasts');
  const body = el('span', 'toast-text');
  const close = el('button', 'small', '✕');
  close.type = 'button';
  close.setAttribute('aria-label', 'Dismiss message');
  const bar = el('span', 'toast-bar');
  bar.setAttribute('aria-hidden', 'true');
  const node = el('div', 'toast', body, close, bar);
  let timer = null;
  let remaining = TOAST_MS;
  let startedAt = 0;
  let autoDismiss = false;
  let removing = false;

  const finalizeRemove = () => {
    node.remove();
    if (!host.childElementCount && host.matches(':popover-open')) host.hidePopover();
  };
  const remove = () => {
    if (removing) return;
    removing = true;
    clearTimeout(timer);
    if (!node.isConnected || prefersReducedMotion()) {
      finalizeRemove();
      return;
    }
    node.classList.add('toast-leaving');
    let done = false;
    const finish = () => { if (!done) { done = true; finalizeRemove(); } };
    node.addEventListener('animationend', finish, { once: true });
    setTimeout(finish, 220);
  };
  const startTimer = ms => {
    clearTimeout(timer);
    if (!autoDismiss || removing) return;
    remaining = Math.max(0, ms);
    startedAt = Date.now();
    timer = setTimeout(remove, remaining);
  };
  const pauseTimer = () => {
    if (!autoDismiss || !timer || removing) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - startedAt));
    node.classList.add('toast-paused');
  };
  const resumeTimer = () => {
    if (!autoDismiss || removing) return;
    node.classList.remove('toast-paused');
    startTimer(remaining);
  };

  node.addEventListener('pointerenter', pauseTimer);
  node.addEventListener('pointerleave', resumeTimer);
  node.addEventListener('focusin', pauseTimer);
  node.addEventListener('focusout', e => { if (!node.contains(e.relatedTarget)) resumeTimer(); });

  const update = (msg, isBad = false, keep = false) => {
    clearTimeout(timer);
    timer = null;
    removing = false;
    node.classList.remove('toast-leaving', 'toast-paused');
    body.textContent = `${isBad ? '✖ ' : ''}${msg}`;
    autoDismiss = !isBad && !keep;
    node.className = `${isBad ? 'toast bad' : 'toast'}${autoDismiss ? ' toast-timed' : ''}`;
    node.setAttribute('role', isBad ? 'alert' : 'status');
    // Restart countdown progress bar cleanly if this toast was previously sticky.
    bar.style.animation = 'none';
    void bar.offsetWidth;
    bar.style.animation = '';
    if (!node.isConnected) host.append(node);
    // Re-open so the stack sits above any dialog opened since the last message.
    if (host.matches(':popover-open')) host.hidePopover();
    host.showPopover();
    // Failures stay until dismissed.
    if (autoDismiss) startTimer(TOAST_MS);
  };
  close.addEventListener('click', remove);
  update(text, bad, sticky);
  while (host.childElementCount > 5) host.firstElementChild.remove();
  return { update, close: remove };
}

// ---- Popup menus ------------------------------------------------------------
let menuSeq = 0;

export function wirePopup(trigger, panel) {
  trigger.popoverTargetElement = panel;
  trigger.setAttribute('aria-haspopup', 'true');
  panel.addEventListener('toggle', e => {
    if (e.newState !== 'open') return;
    const r = trigger.getBoundingClientRect();
    const w = panel.offsetWidth, h = panel.offsetHeight;
    const below = r.bottom + 4 + h <= window.innerHeight || r.top - h - 4 < 0;
    panel.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
    panel.style.top = `${below ? r.bottom + 4 : r.top - h - 4}px`;
  });
  panel.addEventListener('click', e => {
    const b = e.target.closest('button, a');
    if (b && !b.dataset.keepOpen && panel.matches(':popover-open')) panel.hidePopover();
  });
}

// "⋯" button holding the less common actions of a table row.
export function rowMenu(label, items, onClose, text = '⋯') {
  const trigger = el('button', 'small menu-trigger', text);
  trigger.type = 'button';
  trigger.setAttribute('aria-label', label);
  trigger.title = label;
  const panel = el('div', 'popup rowmenu', ...items);
  panel.id = `rowmenu-${++menuSeq}`;
  panel.popover = 'auto';
  wirePopup(trigger, panel);
  panel.addEventListener('toggle', e => { if (e.newState === 'closed') onClose?.(); });
  return el('span', 'menu-wrap', trigger, panel);
}

export const rowMenuOpen = () => Boolean(document.querySelector('.rowmenu:popover-open'));

window.addEventListener('scroll', e => {
  for (const p of document.querySelectorAll('.popup:popover-open')) {
    if (!p.contains(e.target)) p.hidePopover();
  }
}, true);

// ---- Surviving re-renders ----------------------------------------------------
const FOCUSABLE = 'button, input, select, a[href], summary';

// Identity of a control that stays the same when its card is rebuilt.
export function focusKey(node) {
  if (!node) return '';
  const label = node.dataset.fk || node.getAttribute('aria-label') || node.getAttribute('placeholder')
    || node.dataset.filter || node.dataset.cat || node.textContent || node.closest('label')?.textContent || '';
  return [
    node.closest('[data-server]')?.dataset.server || '',
    node.closest('details[data-key]')?.dataset.key || '',
    node.closest('[data-row]')?.dataset.row || '',
    node.tagName, node.type || '', label,
  ].join('|');
}

const scrollKey = n => `${n.closest('[data-server]')?.dataset.server || ''}|${n.closest('details[data-key]')?.dataset.key || ''}`;

// Run a render function without losing keyboard focus, caret position or scroll offsets.
export function keepUiState(containers, render) {
  const focused = document.activeElement;
  const inside = containers.some(c => c.contains(focused));
  const key = inside ? focusKey(focused) : '';
  let caret = null;
  if (inside && typeof focused.selectionStart === 'number') caret = [focused.selectionStart, focused.selectionEnd];
  const lefts = new Map();
  for (const c of containers) for (const n of c.querySelectorAll('.scroll')) if (n.scrollLeft) lefts.set(scrollKey(n), n.scrollLeft);
  const y = window.scrollY;

  render();

  for (const c of containers) for (const n of c.querySelectorAll('.scroll')) if (lefts.has(scrollKey(n))) n.scrollLeft = lefts.get(scrollKey(n));
  if (key) {
    for (const c of containers) {
      const match = [...c.querySelectorAll(FOCUSABLE)].find(n => focusKey(n) === key);
      if (!match) continue;
      match.focus({ preventScroll: true });
      if (caret) { try { match.setSelectionRange(...caret); } catch { /* not a text field */ } }
      break;
    }
  }
  if (window.scrollY !== y) window.scrollTo(window.scrollX, y);
}

// ---- Busy buttons ------------------------------------------------------------
const busy = new Map(); // focus key -> pending action count
let origin = null;

// Remember which control started an action; the confirm dialog sits between click and request.
document.addEventListener('click', e => {
  const b = e.target.closest?.('button');
  if (!b || b.closest('#confirm')) return;
  const menu = b.closest('.rowmenu');
  const target = menu ? menu.previousElementSibling : b;
  origin = { node: target, key: focusKey(target) };
}, true);

export function applyBusy() {
  for (const b of document.querySelectorAll('button')) {
    const on = busy.has(focusKey(b));
    if (on) { b.setAttribute('aria-busy', 'true'); b.dataset.busyManaged = '1'; b.disabled = true; }
    else if (b.dataset.busyManaged) { b.removeAttribute('aria-busy'); delete b.dataset.busyManaged; b.disabled = false; }
  }
}

// Mark the originating button busy; returns a function that releases it.
export function markBusy() {
  const from = origin;
  if (!from) return () => {};
  busy.set(from.key, (busy.get(from.key) || 0) + 1);
  if (from.node?.isConnected) { from.node.setAttribute('aria-busy', 'true'); from.node.dataset.busyManaged = '1'; from.node.disabled = true; }
  applyBusy();
  return () => {
    const n = (busy.get(from.key) || 1) - 1;
    if (n) busy.set(from.key, n); else busy.delete(from.key);
    if (!n && from.node?.dataset.busyManaged) { from.node.removeAttribute('aria-busy'); delete from.node.dataset.busyManaged; from.node.disabled = false; }
    applyBusy();
  };
}

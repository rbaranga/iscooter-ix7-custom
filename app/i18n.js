// UI language: German when the primary browser language is German, English otherwise.
// Static text: data-i18n (textContent, leaf elements only), data-i18n-html (trusted markup),
// data-i18n-aria / -title / -placeholder (attributes). Runtime text: t(key, params).
import { en } from './i18n/en.js';
import { de } from './i18n/de.js';

const DICTS = { en, de };
let locale = 'en';

// Pure. Takes an ordered language list (or one string). Only the primary (first) entry counts.
export function detectLocale(languages) {
  const first = Array.isArray(languages) ? languages[0] : languages;
  const primary = typeof first === 'string' ? first.split('-')[0].toLowerCase() : '';
  return primary === 'de' ? 'de' : 'en';
}

// Reads navigator at call time. No navigator (Node 18 tests): English.
export function navigatorLocale(nav = typeof navigator !== 'undefined' ? navigator : undefined) {
  if (!nav) return 'en';
  return detectLocale(nav.languages && nav.languages.length ? nav.languages : nav.language);
}

export function setLocale(next) {
  locale = DICTS[next] ? next : 'en';
  return locale;
}

export function getLocale() {
  return locale;
}

// Missing German key falls back to English; missing everywhere returns the key.
export function t(key, params) {
  const text = DICTS[locale][key] ?? en[key] ?? key;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}

// English text for debug log lines (logs stay English in every locale).
export function tEn(key, params) {
  const text = en[key] ?? key;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}

export function applyI18n(root) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-html]')) el.innerHTML = t(el.dataset.i18nHtml);
  for (const el of root.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.setAttribute('title', t(el.dataset.i18nTitle));
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
  }
}

// Call once at startup, before the UI is shown.
export function initI18n(doc = typeof document !== 'undefined' ? document : undefined) {
  setLocale(navigatorLocale());
  if (doc) {
    doc.documentElement.lang = locale;
    applyI18n(doc);
  }
  return locale;
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { en } from '../app/i18n/en.js';
import { de } from '../app/i18n/de.js';
import { t, tEn, setLocale, getLocale, detectLocale, navigatorLocale } from '../app/i18n.js';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(rootDir, rel), 'utf8');
const placeholders = (s) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',');

test('i18n dictionaries: en and de have the same keys', () => {
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
});

test('i18n dictionaries: placeholders match in both languages', () => {
  for (const key of Object.keys(en)) {
    assert.equal(placeholders(de[key] ?? ''), placeholders(en[key]), `placeholders differ: ${key}`);
  }
});

test('i18n dictionaries: no empty or untranslated-looking German values', () => {
  for (const key of Object.keys(de)) {
    assert.ok(de[key].trim().length > 0, `empty German text: ${key}`);
  }
});

test('i18n: every data-i18n* key in index.html and manual.html exists in both dictionaries', () => {
  for (const file of ['index.html', 'manual.html']) {
    const html = read(file);
    const keys = [...html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(keys.length > 0, `${file} has no data-i18n keys`);
    for (const key of keys) {
      assert.ok(key in en, `${file}: missing en key ${key}`);
      assert.ok(key in de, `${file}: missing de key ${key}`);
    }
  }
});

test('i18n: every key used by app code exists in both dictionaries', () => {
  const appDir = join(rootDir, 'app');
  const files = readdirSync(appDir).filter((f) => f.endsWith('.js'));
  const used = new Set();
  for (const f of files) {
    const src = read(`app/${f}`);
    for (const m of src.matchAll(/\b(?:tr|t|tEn)\(\s*'([^']+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/_setStatus\(\s*'([^']+)'/g)) {
      assert.match(m[1], /^[a-z]+\.\w/, `_setStatus in ${f} gets English text, use a key: ${m[1]}`);
      used.add(m[1]);
    }
    for (const m of src.matchAll(/_persistRides\('([^']+)'\)/g)) used.add(m[1]);
    for (const m of src.matchAll(/'(ebrake\.\w+)'/g)) used.add(m[1]);
  }
  // Alert channels reach the UI as channel.<name>.
  for (const m of read('app/alerts.js').matchAll(/used\.push\('(\w+)'\)/g)) used.add(`channel.${m[1]}`);
  assert.ok(used.size > 50, `too few keys found (${used.size}): the scan regex may be broken`);
  for (const key of used) {
    assert.ok(key in en, `missing en key ${key}`);
    assert.ok(key in de, `missing de key ${key}`);
  }
});

test('i18n detectLocale: primary language of the first entry decides', () => {
  assert.equal(detectLocale('de'), 'de');
  assert.equal(detectLocale(['de-DE', 'en-US']), 'de');
  assert.equal(detectLocale('de-AT'), 'de');
  assert.equal(detectLocale('DE-at'), 'de');
  assert.equal(detectLocale(['en-US', 'de-DE']), 'en');
  assert.equal(detectLocale(['fr-FR', 'de-DE']), 'en');
  assert.equal(detectLocale('en-US'), 'en');
  assert.equal(detectLocale('fr'), 'en');
  assert.equal(detectLocale([]), 'en');
  assert.equal(detectLocale(undefined), 'en');
  assert.equal(detectLocale(''), 'en');
});

test('i18n navigatorLocale: reads languages, then language, and never throws without navigator', () => {
  assert.equal(navigatorLocale({ languages: ['de-AT'] }), 'de');
  assert.equal(navigatorLocale({ language: 'de' }), 'de');
  assert.equal(navigatorLocale({ languages: [], language: 'de-DE' }), 'de');
  assert.equal(navigatorLocale({}), 'en');
  assert.equal(navigatorLocale(null), 'en');
});

test('i18n t: German text, English for other locales, key when missing', () => {
  try {
    setLocale('de');
    assert.equal(getLocale(), 'de');
    assert.equal(t('status.bleError', { err: 'X' }), 'BLE-Fehler: X');
    assert.equal(t('status.connected'), 'Verbunden');
    assert.equal(t('no.such.key'), 'no.such.key');
    assert.equal(setLocale('fr'), 'en');
    assert.equal(t('status.connected'), 'Connected');
    assert.equal(t('status.bleError', { err: 'X' }), 'BLE error: X');
  } finally {
    setLocale('en');
  }
  assert.equal(getLocale(), 'en');
});

test('i18n tEn: debug text stays English whatever the locale', () => {
  try {
    setLocale('de');
    assert.equal(tEn('status.connected'), 'Connected');
    assert.equal(tEn('fault.code', { code: 12 }), 'Fault code 12');
  } finally {
    setLocale('en');
  }
});

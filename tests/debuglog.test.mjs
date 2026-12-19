import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DebugLog } from '../app/debuglog.js';

test('DebugLog is silent until enabled, then records timestamped lines', () => {
  const d = new DebugLog({ now: () => 0 });
  d.log('ble', 'ignored while off');
  assert.equal(d.lines.length, 0);
  d.enabled = true;
  d.log('ble', 'link lost', { wasConnected: true });
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /^1970-01-01T00:00:00\.000Z \[ble\] link lost \{"wasConnected":true\}$/);
  assert.ok(d.toText().includes('link lost'));
  d.clear();
  assert.equal(d.lines.length, 0);
});

test('DebugLog keeps only the newest 20000 lines', () => {
  const d = new DebugLog();
  d.enabled = true;
  for (let i = 0; i < 20100; i++) d.log('t', `n${i}`);
  assert.equal(d.lines.length, 20000);
  assert.ok(d.lines[0].endsWith('n100'));
  d.flush();
});

test('Settings has debug log controls and landscape layout exists', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const id of ['debugToggleBtn', 'debugDownloadBtn', 'debugClearBtn', 'debugInfo']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(orientation: landscape\) and \(max-height: 700px\)/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');

test('R1 PWA: manifest.json, sw.js, and index.html use ./ relative URLs and all assets exist', () => {
  const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8'));
  assert.ok(manifest.start_url.startsWith('./'));
  assert.ok(manifest.scope.startsWith('./'));
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith('./'), `icon src must start with ./: ${icon.src}`);
    const filePath = join(rootDir, icon.src.slice(2));
    assert.equal(existsSync(filePath), true, `missing icon file ${icon.src}`);
    const bytes = readFileSync(filePath);
    assert.deepStrictEqual(Array.from(bytes.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }

  const swSrc = readFileSync(join(rootDir, 'sw.js'), 'utf8');
  const assetsMatch = swSrc.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(assetsMatch);
  const assets = [...assetsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const asset of assets) {
    assert.ok(asset.startsWith('./'), `sw.js asset must start with ./: ${asset}`);
    if (asset !== './') {
      assert.equal(existsSync(join(rootDir, asset.slice(2))), true, `missing sw.js asset ${asset}`);
    }
  }
  assert.ok(assets.includes('./app/icon-192.png'));
  assert.ok(assets.includes('./app/icon-512.png'));

  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.ok(m[1].startsWith('./'), `index.html URL must start with ./: ${m[1]}`);
  }
});

test('R2 Zero build: package.json has no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
});

test('R14 Design: flat dark CSS with tabular numerals, >= 44px targets, no gradients or glows', () => {
  const css = readFileSync(join(rootDir, 'styles.css'), 'utf8');
  assert.equal(/gradient\(/i.test(css), false, 'no CSS gradients');
  assert.equal(/box-shadow|text-shadow/i.test(css), false, 'no glow shadows');
  assert.ok(css.includes('tabular-nums'));
  assert.ok(css.includes('44px') || css.includes('48px'));
});

test('R15 README: credits Niz0m/iscooter-ix4-custom, HTTPS/GitHub Pages, DE ABE P668*00 20 km/h cap', () => {
  const readme = readFileSync(join(rootDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('Niz0m/iscooter-ix4-custom'));
  assert.ok(readme.includes('HTTPS'));
  assert.ok(readme.includes('GitHub Pages'));
  assert.ok(readme.includes('P668*00'));
  assert.ok(readme.includes('20 km/h'));
});

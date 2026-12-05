import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'vitest';
import viteConfig from '../vite.config.ts';

const read = (path) => readFileSync(resolve(path), 'utf8');
const html = read('index.html').replace(/\r\n?/g, '\n');
const [routes, ...headerLines] = read('public/_headers').trimEnd().split(/\r?\n/);
const headers = headerLines.map((line) => {
  const colon = line.indexOf(':');
  return { key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() };
});
const csp = headers.find(({ key }) => key === 'Content-Security-Policy').value;

test('uses the same response security headers on all four header-capable mirrors', () => {
  assert.equal(routes, '/*');
  assert.match(read('netlify.toml'), /^\s*publish = "dist"/m);
  assert.doesNotMatch(read('netlify.toml'), /\[\[headers\]\]/);
  assert.deepEqual(JSON.parse(read('vercel.json')).headers[0], { source: '/(.*)', headers });
  assert.deepEqual(JSON.parse(read('firebase.json')).hosting.headers[0], { source: '**', headers });
});

test('retains only the matching JSON-LD hash and loads registration as a module', () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  const inline = scripts.filter(([, , body]) => body.trim());
  assert.equal(inline.length, 1);
  assert.match(inline[0][1], /type="application\/ld\+json"/);
  const hash = createHash('sha256').update(inline[0][2]).digest('base64');
  const scriptSrc = csp.split('; ').find((directive) => directive.startsWith('script-src '));
  assert.equal(scriptSrc, `script-src 'self' 'wasm-unsafe-eval' 'sha256-${hash}'`);
  assert.ok(scripts.some(([, attributes]) => attributes.includes('type="module"') &&
    attributes.includes('src="/src/register-service-worker.ts"')));
});

test('adds the compatible CSP as an early production-only meta element', () => {
  assert.doesNotMatch(html, /http-equiv="Content-Security-Policy"/i);
  const plugin = viteConfig.plugins.find(({ name }) => name === 'static-hosting-csp');
  assert.equal(plugin.apply, 'build');

  const built = plugin.transformIndexHtml(html);
  const match = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/.exec(built);
  assert.ok(match);
  assert.equal(match[1], csp.replace("frame-ancestors 'none'; ", ''));
  assert.ok(match.index < built.indexOf('<link') && match.index < built.indexOf('<script'));
});

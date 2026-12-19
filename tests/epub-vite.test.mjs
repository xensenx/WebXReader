// @vitest-environment node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const description = 'a cold Vite server serves a linkable EPUB.js ESM graph with privacy diagnostics intact';

async function checkEpubGraph() {
  const { createContext, SourceTextModule } = await import('node:vm');
  const { createServer } = await import('vite');
  const server = await createServer({
    cacheDir: 'node_modules/.vite-epub-regression',
    logLevel: 'error',
    optimizeDeps: { force: true },
    server: { host: '127.0.0.1', port: 0, watch: null },
  });
  try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    async function readModule(url) {
      const response = await fetch(url);
      assert.equal(response.status, 200, url);
      return response.text();
    }

    const adapter = await readModule(origin + '/src/core/parsing/epub-archive.ts');
    const entry = adapter.match(/import ePub from "(\/node_modules\/epubjs\/src\/index\.js[^"]*)"/)?.[1];
    assert.ok(entry, 'EPUB.js source should remain available to the Vite transform');
    const context = createContext({});
    const modules = new Map();
    const load = (url) => {
      if (!modules.has(url)) {
        modules.set(url, readModule(url).then((source) => new SourceTextModule(source, { context, identifier: url })));
      }
      return modules.get(url);
    };
    const root = await load(origin + entry);
    // ESM linking checks the served dependency exports, including named imports.
    // Evaluation would require a browser document, which this test does not create.
    await root.link((name, importer) => load(new URL(name, importer.identifier).href));
    const book = [...modules.keys()].find((url) => url.includes('/epubjs/src/book.js'));
    assert.ok(book);
    const servedBook = await readModule(book);
    assert.ok(servedBook.includes('const console = { log() {}, warn() {}, error() {} };'), 'the EPUB.js diagnostic shim should run on versioned requests');
  } finally {
    await server.close();
  }
}

if (process.env.VITEST) {
  const { test } = await import('vitest');
  test(description, async () => {
    // Node exposes the ESM linker behind a flag. Keep that flag local to this check.
    const { VITEST: _vitest, ...env } = process.env;
    await promisify(execFile)(process.execPath, ['--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)], {
      env,
      timeout: 14_000,
    });
  }, 15_000);
} else {
  const { test } = await import('node:test');
  test(description, checkEpubGraph);
}

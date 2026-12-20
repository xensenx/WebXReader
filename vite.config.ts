/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { readFileSync } from 'node:fs'
import { resolve } from 'path'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), {
    name: 'epub-diagnostic-privacy',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0].replaceAll('\\', '/');
      if (!/\/node_modules\/epubjs\/(?:src|lib)\/.*\.js$/.test(file) || !code.includes('console.')) return;
      // EPUB.js logs publication URLs, CFIs and raw errors internally. Keep those diagnostics local to this module.
      return { code: `const console = { log() {}, warn() {}, error() {} };\n${code}`, map: null };
    },
  }, {
    name: 'static-hosting-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const headers = readFileSync(resolve(import.meta.dirname, 'public/_headers'), 'utf8')
      const policy = /^\s*Content-Security-Policy:[ \t]*(.+)$/im.exec(headers)?.[1]
      if (!policy) throw new Error('Missing Content-Security-Policy in public/_headers')

      // Meta policies supplement response headers and cannot control embedding.
      const metaPolicy = policy.split(';').map((directive) => directive.trim())
        .filter((directive) => !/^(?:frame-ancestors|report-uri|sandbox)\b/i.test(directive))
        .join('; ')
        .replaceAll('&', '&amp;').replaceAll('"', '&quot;')
      return html.replace('<!-- production-csp -->', () =>
        `<meta http-equiv="Content-Security-Policy" content="${metaPolicy}" />`)
    },
  }],
  preview: {
    port: 4173,
    strictPort: true,
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
    },
  },
  css: {
    modules: {
      localsConvention: 'camelCase',
    },
  },
  optimizeDeps: {
    exclude: ['djvu-rs', '7z-wasm', 'epubjs'],
    // Keep EPUB.js source available to the diagnostic privacy transform.
    // Its CommonJS dependencies still need browser-compatible prebundles.
    include: [
      'epubjs > @xmldom/xmldom',
      'epubjs > event-emitter',
      'epubjs > jszip/dist/jszip',
      'epubjs > localforage',
      'epubjs > lodash/debounce',
      'epubjs > lodash/throttle',
      'epubjs > marks-pane',
      'epubjs > path-webpack',
    ],
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    manifest: 'shell-manifest.json',
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('epubjs')) return 'vendor-epub';
          if (id.includes('pdfjs-dist')) return 'vendor-pdf';
          if (id.includes('djvu-rs')) return 'vendor-djvu';
          if (id.includes('jszip')) return 'vendor-zip';
          // DOMPurify is needed by startup cover validation; Markdown is only
          // used by its deferred format parser and must not share that chunk.
          if (id.includes('node_modules/marked/')) return 'vendor-markdown';
          if (id.includes('dompurify')) return 'vendor-parser';
          if (id.includes('lucide-react')) return 'vendor-icons';
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom') || id.includes('node_modules/react-router-dom')) {
            return 'vendor-react';
          }
        },
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: {
      modules: {
        classNameStrategy: 'non-scoped',
      },
    },
  },
})

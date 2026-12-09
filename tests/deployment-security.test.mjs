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
const firebaseWorkflow = read('.github/workflows/firebase-hosting-production.yml').replaceAll('\r\n', '\n');
const hfWorkflow = read('.github/workflows/deploy-huggingface.yml').replaceAll('\r\n', '\n');

test('uses the same response security headers on all four header-capable mirrors', () => {
  assert.equal(routes, '/*');
  assert.match(read('netlify.toml'), /^\s*publish = "dist"/m);
  assert.doesNotMatch(read('netlify.toml'), /\[\[headers\]\]/);
  assert.deepEqual(JSON.parse(read('vercel.json')).headers[0], { source: '/(.*)', headers });
  assert.deepEqual(JSON.parse(read('firebase.json')).hosting.headers[0], { source: '**', headers });
});

test('retains only the matching JSON-LD hash and loads registration as a module', () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script(?:\s+[^>]*)?>/gi)];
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

test('pins CI actions to full commit SHAs, restricts workflow permissions, and locks Firebase CLI', () => {
  const dependabot = read('.github/dependabot.yml');

  for (const [name, workflow] of [
    ['firebase-hosting-production.yml', firebaseWorkflow],
    ['deploy-huggingface.yml', hfWorkflow],
  ]) {
    assert.match(workflow, /^permissions:\s*\{\s*\}\s*$/m, `${name} must declare empty top-level permissions`);
    assert.doesNotMatch(workflow, /^\s*(?:pull_request_target|workflow_run)\s*:/m, `${name} must not enable privileged triggers`);
    assert.match(workflow, /persist-credentials:\s*false/, `${name} must disable persisted git credentials on checkout`);
    assert.match(workflow, /if:\s*github\.repository == 'xensenx\/WebXReader' && github\.ref == 'refs\/heads\/main'/);

    const usesMatches = [...workflow.matchAll(/^\s*uses:\s*(.+)$/gm)];
    assert.ok(usesMatches.length >= 3, `${name} should declare pinned actions`);
    for (const [, target] of usesMatches) {
      assert.match(
        target.trim(),
        /^[a-z0-9_.-]+\/[a-z0-9_.-]+@[0-9a-f]{40}\s+#\s*v\d+(?:\.\d+)*$/i,
        `${name} contains unpinned or undocumented action reference: ${target}`,
      );
    }
  }

  assert.doesNotMatch(firebaseWorkflow, /npm install\s+--global\s+firebase-tools/);
  assert.match(firebaseWorkflow, /npm ci --prefix \.github\/tools\/firebase-cli --ignore-scripts/);
  assert.match(firebaseWorkflow, /node \.github\/tools\/firebase-cli\/node_modules\/firebase-tools\/lib\/bin\/firebase\.js deploy --only hosting:/);
  assert.equal((firebaseWorkflow.match(/^\s+id-token:\s*write$/gm) ?? []).length, 1);
  const [firebaseBuild, firebaseDeploy] = firebaseWorkflow.split(/^  deploy:$/m);
  assert.doesNotMatch(firebaseBuild, /id-token:|google-github-actions\/auth|secrets\./);
  assert.match(firebaseDeploy, /^    permissions:\n      contents: read\n      id-token: write$/m);
  assert.doesNotMatch(firebaseDeploy, /^\s+run: npm ci$|npm run build|cache: npm/m);
  assert.match(firebaseDeploy, /if: steps\.freshness\.outputs\.current == 'true'\n\s+uses: google-github-actions\/auth@/);
  assert.match(firebaseDeploy, /if: steps\.freshness\.outputs\.current == 'true'\n\s+run: node .*firebase\.js deploy/);
  const firebaseHosting = JSON.parse(read('firebase.json')).hosting;
  assert.equal(firebaseHosting.public, 'dist');
  assert.equal(firebaseHosting.predeploy, undefined);
  assert.equal(firebaseHosting.postdeploy, undefined);
  assert.doesNotMatch(hfWorkflow, /id-token:\s*write/);

  const fbToolPkg = JSON.parse(read('.github/tools/firebase-cli/package.json'));
  const pinnedVersion = fbToolPkg.devDependencies['firebase-tools'];
  assert.match(pinnedVersion, /^\d+\.\d+\.\d+$/);

  const fbToolLock = JSON.parse(read('.github/tools/firebase-cli/package-lock.json'));
  const lockEntry = fbToolLock.packages['node_modules/firebase-tools'];
  assert.equal(lockEntry.version, pinnedVersion);
  assert.match(lockEntry.integrity, /^sha512-/);

  assert.match(dependabot, /package-ecosystem:\s*"github-actions"/);
  assert.match(dependabot, /directory:\s*"\/\.github\/tools\/firebase-cli"/);
});

test('passes the verified build artifact of the triggering main commit to the deployment job', () => {
  for (const workflow of [firebaseWorkflow, hfWorkflow]) {
    const [build, deploy] = workflow.split(/^  deploy:$/m);
    assert.ok(deploy);
    assert.match(workflow, /^on:\n  push:\n    branches:\n      - main$/m);
    assert.doesNotMatch(workflow, /^\s+(?:paths(?:-ignore)?|pull_request(?:_target)?):/m);
    assert.doesNotMatch(workflow, /ref:\s*refs\/heads\/main/);
    for (const job of [build, deploy]) {
      assert.ok(job.includes("if: github.repository == 'xensenx/WebXReader' && github.ref == 'refs/heads/main'"));
      assert.ok(job.includes("github.event_name == 'push' && github.event.deleted == false"));
      assert.match(job, /^\s+ref: \$\{\{ github\.sha \}\}\n\s+persist-credentials: false$/m);
      assert.ok(job.includes('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'));
    }
    assert.ok(build.includes('artifact-id: ${{ steps.upload.outputs.artifact-id }}'));
    assert.match(build, /uses: actions\/upload-artifact@[\da-f]{40}/);
    assert.ok(build.includes('-${{ github.sha }}-${{ github.run_attempt }}'));
    assert.match(build, /^\s+path: dist\/\n\s+if-no-files-found: error$/m);
    assert.match(build, /^\s+retention-days: 1$/m);

    assert.match(deploy, /^    needs: build$/m);
    assert.match(deploy, /^\s+cancel-in-progress: false\n\s+queue: max$/m);
    assert.ok(deploy.includes('[[ "$BUILD_ARTIFACT_ID" =~ ^[0-9]+$ ]]'));
    const download = deploy.match(/uses: actions\/download-artifact@[\da-f]{40}[^\n]*\n([\s\S]*?)(?=\n      - name:)/)?.[1];
    assert.ok(download);
    assert.ok(download.includes('artifact-ids: ${{ needs.build.outputs.artifact-id }}'));
    assert.match(download, /path: dist\n\s+digest-mismatch: error/);
    assert.doesNotMatch(download, /(?:github-token|repository|run-id|pattern):/);
    assert.ok(deploy.includes('gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha'));
    assert.ok(deploy.includes('[[ "$main_sha" == "$GITHUB_SHA" ]]'));
    assert.match(deploy, /if: steps\.freshness\.outputs\.current == 'true'/);
  }
  assert.doesNotMatch(firebaseWorkflow, /workflow_dispatch/);
  assert.equal((hfWorkflow.match(/github\.event_name == 'workflow_dispatch'/g) ?? []).length, 2);
  assert.doesNotMatch(hfWorkflow.split(/^  deploy:$/m)[0], /secrets\./);
  assert.match(hfWorkflow, /if: steps\.freshness\.outputs\.current == 'true'\n\s+env:\n\s+HF_TOKEN: \$\{\{ secrets\.HF_TOKEN \}\}\n\s+run: python \.github\/scripts\/deploy-huggingface\.py dist "\$GITHUB_SHA"/);
});

test('installs a hash-checked, wheel-only Python dependency lock for the Space publisher', () => {
  const requirement = read('.github/tools/huggingface/requirements.in').trim();
  const lock = read('.github/tools/huggingface/requirements.txt').trim().replaceAll(/\\\r?\n\s*/g, '');
  const lockedRequirements = lock.split(/\r?\n/);

  assert.match(hfWorkflow, /runs-on: ubuntu-24\.04/);
  assert.match(hfWorkflow, /python-version: '3\.12'/);
  assert.match(hfWorkflow, /pip install --require-hashes --only-binary=:all: -r \.github\/tools\/huggingface\/requirements\.txt/);
  assert.ok(lockedRequirements.some((line) => line.startsWith(requirement + ' ')));
  assert.ok(lockedRequirements.length > 1);
  for (const line of lockedRequirements) {
    assert.match(line, /^[\w.-]+==[\w.+-]+(?:\s+--hash=sha256:[a-f0-9]{64})+$/);
  }
});

test('keeps the deferred Markdown library out of the startup sanitizer chunk', () => {
  const { manualChunks } = viteConfig.build.rollupOptions.output;
  const sanitizer = manualChunks('/repo/node_modules/dompurify/dist/purify.es.mjs');
  const markdown = manualChunks('/repo/node_modules/marked/lib/marked.esm.js');
  assert.equal(sanitizer, 'vendor-parser');
  assert.ok(markdown);
  assert.notEqual(markdown, sanitizer);
  assert.equal(manualChunks('/repo/src/components/reader/BookmarkedList.tsx'), undefined);
});

# Hugging Face Static Spaces

## Public endpoint and Space

- URL: https://webxreader-app.static.hf.space/
- Space repository: https://huggingface.co/spaces/WebXReader/app
- Space identifier: `WebXReader/app`
- SDK: Static HTML (`static`).
- Role: independent mirror; no primary host is designated.

The actual static hostname includes `.static.hf.space`. Do not substitute `webxreader-app.hf.space` without verifying that URL separately.

## GitHub Actions workflow

[.github/workflows/deploy-huggingface.yml](../.github/workflows/deploy-huggingface.yml) is named `Deploy Hugging Face Spaces mirror`.

- Every push to `main` schedules a deployment, including documentation-only pushes. A manual `workflow_dispatch` is also accepted on `main` and uses the commit selected at dispatch time.
- The Node.js 22 build checks out and verifies the triggering commit, then uses `npm ci` and `npm run build` with `contents: read` only.
- The deployment job checks out the publisher and its Python lock from the same commit. It downloads `dist/` by the build job's artifact ID from the same workflow run, checks the archive digest, and passes the source SHA to the publisher. The artifact expires after one day. The publisher treats it as static files.
- Both jobs have `contents: read`. Only the publishing step receives `HF_TOKEN`. Python and its locked packages execute with that token during publication.
- Deployment jobs queue one at a time for this mirror and check `main` immediately before publishing. A push after the check can still allow an older upload to finish. The next successful current-head run publishes its replacement. The Space's expected-parent check also rejects intervening writes to the Space itself. Queue capacity, artifact expiry, failed runs, and publications outside the queue can affect convergence.

The `HF_TOKEN` secret must grant write access to `WebXReader/app`. Do not place its value in Markdown, workflow logs or source files.

## Updating the Python dependency lock

The publisher uses CPython 3.12 on the Ubuntu 24.04 x64 runner. [requirements.in](../.github/tools/huggingface/requirements.in) pins the direct Hub client. [requirements.txt](../.github/tools/huggingface/requirements.txt) additionally pins its transitive dependencies and records SHA-256 package hashes. CI installs only wheels and requires a matching hash for each one.

After editing the input, regenerate the lock from the repository root. Use uv 0.13.13 to reproduce the resolver used for this lock. Add `--upgrade-package <name>` to refresh a specific transitive dependency or `--upgrade` for an intentional full refresh.

```sh
uv --no-config pip compile --python-version 3.12 --python-platform x86_64-manylinux_2_39 \
  --only-binary :all: --generate-hashes --no-header --no-annotate \
  --default-index https://pypi.org/simple \
  --output-file .github/tools/huggingface/requirements.txt .github/tools/huggingface/requirements.in
```

Review the resulting version and hash changes. In a clean matching Linux environment, run the same pip install as CI, run `python -m pip check`, and import the publisher without invoking it. Package hashes constrain the accepted distributions. The runner image, operating system libraries, and Python patch version remain outside the lock.

## Publishing and file ownership

[.github/scripts/deploy-huggingface.py](../.github/scripts/deploy-huggingface.py) checks that `dist/` exists, contains a nonempty `index.html`, has no symlinks, and does not use reserved paths. It reads the Space's current repository state and metadata, ensures the Space uses the static SDK, and sets the app entry point to `index.html`.

The script uploads the build files and updates the Space README and `.webxreader-build.json` inventory in a single `create_commit` call. The inventory records paths managed by the deployment. Files that were managed previously but no longer appear in the new build are deleted. Paths outside the inventory are treated as unmanaged, and collisions with them block publishing.

On first deployment, the script recognizes known starter-template files by their blob hashes. It uses the current Space commit as the expected parent, so concurrent changes can cause the deployment to fail instead of silently overwriting another update.

Do not manually edit build-managed files in the Space repository. Keep manual content at non-conflicting paths and inspect the inventory before changing the script's cleanup behavior.

## Routing, favicon and origin behavior

Use hash routes such as `/#/settings`. Static Spaces can return 404 for unknown server paths such as `/settings`.

Hugging Face may serve its own logo at the conventional `/favicon.ico` path even when the Space contains WebXReader's ICO. The application previously referenced this legacy path; the favicon fix removed that reference so browsers can select the existing SVG/PNG favicon declarations. If the Hugging Face icon returns, inspect the live HTML `<head>`, requested icon URL, browser cache and response content rather than assuming custom icons are prohibited.

The Space is a distinct browser origin with its own library data, service-worker scope and cache. It does not need Firebase authentication or Google Cloud credentials. Response headers are controlled by the hosting environment; do not assume that Netlify/Vercel/Firebase header configuration applies here.

## Failure and recovery

- Build failure: check `npm ci`, TypeScript/Vite output and GitHub Actions logs.
- Missing token or HTTP 401/403/404: verify `HF_TOKEN`, its Space write scope and the Space identifier.
- Concurrent update rejection: inspect the current Space state, then rerun the workflow.
- Inventory error or unmanaged-file collision: inspect the Space repository and resolve the discrepancy deliberately; do not delete files blindly.
- Missing assets: inspect the deployed `index.html`, asset paths, inventory and Space commit.
- Incorrect favicon: inspect `/favicon.ico` versus the SVG/PNG links and verify in a fresh browser session.

After an authorized upload, verify the source SHA in the Space commit, then open the static hostname and the embedded Space. Test a document import, reader assets, navigation and offline behavior.

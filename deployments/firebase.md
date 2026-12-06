# Firebase Hosting

## Public endpoint and project

- URL: https://webxreader.web.app/
- Firebase project: `xensenx`.
- Hosting target and site: `webxreader`.
- Role: independent mirror; no primary host is designated.

The repository maps this target in [.firebaserc](../.firebaserc). [firebase.json](../firebase.json) publishes `dist/`, excludes Firebase configuration, hidden files and `node_modules`, and configures security response headers.

## Production workflow

[.github/workflows/firebase-hosting-production.yml](../.github/workflows/firebase-hosting-production.yml) is named `Deploy Firebase Hosting mirror`.

- Every push to `main` schedules a deployment, including documentation-only pushes. This gives each new branch head its own run. Firebase deploys through pushes only.
- The build job checks out and verifies the triggering commit, installs application dependencies with `npm ci`, and runs the Node.js 22 build with `contents: read` only.
- The deployment job checks out only the Firebase configuration and CLI lock from that same commit. It downloads `dist/` by the build job's artifact ID from the same workflow run and requires the archive digest to match. The artifact expires after one day. Deployment treats the artifact as static files and uses the checked-in Firebase configuration.
- The deployment job installs the exact `firebase-tools` version and dependency graph in [the isolated npm lock](../.github/tools/firebase-cli/package-lock.json) with `npm ci --ignore-scripts`. It invokes the installed CLI directly to deploy the existing Hosting target. Updating the CLI requires reviewing both the manifest and the lockfile and repeating the install and `--version` smoke test on Node.js 22.
- Deployment jobs queue one at a time per mirror. The job checks the current `main` SHA before authentication and publishing, and skips superseded revisions. A push after the check can still let an older deployment finish before its replacement. A failed or canceled replacement can leave the older deployment live. The queue is bounded, artifacts expire, and other deployment paths can write outside the queue.

## Authentication

The workflow uses [google-github-actions/auth](https://github.com/google-github-actions/auth) with Workload Identity Federation rather than a stored service-account JSON key.

Only the deployment job requests `id-token: write`. OIDC is job-scoped, so the runner steps and pinned actions in that job can request OIDC tokens before the authentication step. The Firebase CLI and its dependencies still execute with deployment privileges. The application build runs in a separate job, and the privileged job disables automatic npm caching and dependency lifecycle scripts.

The maintainer must verify the provider's issuer and audience, its attribute mapping and condition for the intended repository and owner, `refs/heads/main`, the Firebase workflow and the `push` event, and the scope of the `roles/iam.workloadIdentityUser` binding. Prefer immutable repository and owner IDs when matching those identities. Check that the service account can deploy the intended Hosting target and that its roles grant only the required access. These controls live outside this repository. The auth action supplies short-lived credentials to the Firebase CLI. Keep long-lived service-account keys out of this workflow. [Google Cloud WIF guidance](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)

## Routing, validation and recovery

WebXReader uses `HashRouter`, so a route such as `/#/settings` works without a catch-all Hosting rewrite. On an authorized production run, verify the triggering SHA, same-run artifact download, federation and Hosting release. Validate the deployed root page, a hash route, file import, reader assets and live response headers.

For deployment failures, inspect the GitHub Actions run. Authentication errors should be investigated through the WIF provider, service-account permissions, OIDC policy and Firebase project/target mapping. Build failures should be reproduced with `npm ci` and `npm run build`.

To restore a known-good release, review Firebase Hosting release history in the Firebase console. Reverting the source change on `main` can also publish a previous code state through the normal workflow when its trigger conditions are met.

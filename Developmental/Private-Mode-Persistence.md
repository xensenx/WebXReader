# Private Mode persistence and session contracts

## Storage

PM02 opens `webxreader-private-vault` at schema version 1. Callers own the IndexedDB connection and may close it when their workspace is disposed. The ordinary database and its storage, settings and backup APIs remain separate.

| Store | Key and content |
| --- | --- |
| `control` | A single header with the vault ID, revision, KDF parameters, selected question IDs, wrapped master keys and authentication tag |
| `documents` | An opaque document ID mapped to its generation ID and encrypted manifest, with a unique generation index |
| `staging` | An opaque generation ID mapped to the corresponding document ID while creation is incomplete |
| `chunks` | Generation ID and byte offset mapped to the unchanged PM01 Tink header or ciphertext segment |

The encrypted manifest contains the document and generation IDs, manifest version, stream profile, exact lengths, the stream header and JSON metadata. The vault and document context are bound by PM01's Tink key derivation. Manifests use a purpose label distinct from document bytes. Opaque identifiers, the database's existence, object counts, ciphertext sizes, and generation/chunk relationships are visible to storage inspection. Store-specific validation of metadata and any renderer safety checks belong at the caller boundary when those features are integrated.

Each import holds the origin's staging Web Lock. It writes one ciphertext part per transaction and reads the generation back through authenticated decryption before publication. The publish transaction checks the staging owner and chunk count, adds one committed catalogue entry and removes the staging marker. Cleanup removes unpublished chunks under the same Web Lock, either explicitly after unlock or before the next import. An interrupted writer releases the browser lock when its context is destroyed. Deletion authenticates the manifest's ownership before atomically removing the matching generation and catalogue entry. Write transactions request strict IndexedDB durability. Storage failure, eviction and the browser's durability implementation still affect persistence.

## Revocation and readers

Vault initialization and replacement use the credentials Web Lock plus transactional header checks. Each operation checks the complete expected header, including its authenticated revision. Distinct tabs can hold independently unlocked sessions. Credential replacement fences stale sessions on their subsequent storage operations. Cross-tab UI concealment and automatic locking remain workspace lifecycle decisions.

The session owns its crypto capabilities and an abort signal. Lock drops the session's capability reference, aborts pending IndexedDB work where possible, and invalidates pending results. Browser work that already committed can remain committed. Native Web Crypto and a caller's source can continue briefly after cancellation. A queued writer whose lock request is aborted has no staging generation.

Read callbacks borrow each authenticated chunk until they complete. The vault wipes the borrowed buffer on callback completion or cancellation. A damaged later chunk can invalidate the overall read after earlier verified chunks were delivered. Consumers must discard partial work on a rejected read and listen to the session signal to clear their own copies, DOM, viewers, Blob URLs and workers. A successful read authenticates the whole stream and confirms the generation is still committed. A metadata result is an authenticated manifest snapshot.

Typed-array wipes remove reachable bytes from buffers the vault owns. JavaScript strings, copies held by callers, GC-managed references, browser-native crypto memory, and browser or OS memory snapshots cannot be reliably erased by the session. An unlocked vault also depends on the integrity of the browser and same-origin application code.

## Header freshness and offline operation

Header replacements are placed by compare-and-swap. This detects conflicting writes and rollback relative to an already open session. The header MAC detects field tampering and mixed credential wrappers. On a fresh unlock, a complete older authenticated snapshot can still be accepted with its original credentials. Local IndexedDB provides no independent trusted freshness record. Credential replacement changes wrappers around the same master key, so previously copied wrappers and ciphertext remain relevant to the threat model.

Cryptography uses secure-context Web Crypto and the locally bundled Argon2id worker. The worker contains its WASM and can derive keys with networking disabled once loaded. The staging and credential mutations require Web Locks. The service worker precaches the lazy authentication and Settings entries, the Argon2id worker, and the Private Mode logo after the application has been installed online. Browser testing should cover first offline unlock, IndexedDB quota and durability behavior, lock release after tab closure, simultaneous credential changes, worker startup under the deployed CSP, and mobile KDF memory.

## Credential presentation and encoding

PM03 keeps authentication and questionnaire forms local to their route or Settings dialog. Leaving the route disposes its session. A credential change uses a temporary authenticated session and revokes it when the dialog or recovery flow ends. The PM02 replacement API rechecks its authorization before committing. Until then, the temporary flow retains that authorization only in a disposable closure. Browser and password-manager behavior remains subject to the user's browser settings.

Setup holds its password and questionnaire drafts in the route until the user acknowledges the data-loss risks and submits. Cancelling discards the draft and aborts any pending creation. The entry presentation starts after authentication. It reads the cached SVG into a fresh object URL per entry, preserves the image's 3-second timeline, and rechecks vault access at handoff. It checks the credential header only. The service worker precaches the animation, and the static lock is used for reduced motion or an unavailable image. Cancelling the presentation disposes the session immediately.

The six prompt identifiers keep the same numerical values independently of wording. A recovery wrapper without an encoding field retains the original PM01 behavior of case-sensitive NFC with outer whitespace trimming. New and replaced recovery wrappers identify `unicode-17-casefold-nfc-v2`. The new encoding trims outer whitespace, applies Unicode 17 default full case folding with canonical normalization, and emits NFC. Internal whitespace and punctuation are retained. The encoding marker is part of both derivation and authentication. Password encoding is unchanged. Replacing a password preserves the recovery wrapper as it was, and replacing recovery questions creates a new wrapper with the current encoding. The document encryption format and key derivation remain unchanged.

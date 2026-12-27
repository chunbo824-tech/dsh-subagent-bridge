# DART P7 immutable handoff bundles

This module is the local producer and verifier for DART P7 handoff bundles. It
does not call a model, use HTTP, ask for a path from a model, open a desktop
window, connect to a host executor, or change a DSH installation. The local CLI
only reads local operator input files and writes the handoff package, its
descriptor and (in review mode) one independent supplement.

Source and simulated tests only: the caller owns compilation, the full test
suite and every real integration step.

## Public API

`server/codex-handoff.ts` exports:

```ts
type HandoffMode = 'direct' | 'review'

function loadHandoff(
  configFile: string,
  project: string,
  mode?: HandoffMode, // defaults to direct
): HandoffBundle | undefined

type HandoffBundle = {
  handoffId: string
  receiptText: string
  modelContext: string
  verify(): void
  writeReview(text: string): void
}
```

`loadHandoff` is synchronous. It reads only
`dirname(configFile)/dart-handoff.json`. A missing descriptor is the legacy P7
fixed-receipt simulation path: direct mode returns `undefined`. A missing
descriptor in review mode throws `HANDOFF_BUNDLE_REQUIRED`. Once a descriptor
exists, any invalid, changed, missing or unsafe bundle fails closed with a
`HandoffError`; it never falls back to direct mode.

`createHandoff({ configFile, project, state })` is the production producer. It
accepts the existing DART recovery state
`{ schema: 'dart.recovery-package', version: 1, context: nonEmptyString }` and
preserves optional frozen fields such as `project`, `progress`, `decisions`,
`blockers` and additional JSON data in `04-DART-STATE.json`. It returns the
new `handoffId`, descriptor path, canonical package directory, project-relative
package path and manifest path. It generates a random `dart-p7-<uuid>` id and
never replaces an existing descriptor, directory or artifact.

`verify()` is a full re-read of the descriptor binding, manifest,
project-relative package path, artifact hashes, exact package entry set and
any bound review supplement. Call it before each operating stage and after
`writeReview`.

`writeReview(text)` works only on a review-mode bundle. It creates
`05-DSH-REVIEW.md` once using exclusive creation, binds its SHA256 in the
trusted descriptor, and calls `verify()`. A direct-mode call throws
`HANDOFF_REVIEW_ONLY`; a second review write throws `HANDOFF_REVIEW_EXISTS`
without changing the first supplement.

## On-disk contract

By default a new package is created inside the canonical project at:

```text
<project>/.dart/handoffs/<handoffId>/
  00-RESUME.md
  01-BACKGROUND.md
  02-PROGRESS.md
  03-DECISIONS.md
  04-DART-STATE.json
  manifest.sha256
```

`manifest.sha256` is canonical `sha256sum` text: one lower-case SHA256, two
spaces and the exact artifact name for each of the five generated files. The
manifest itself is rooted by `manifestSha256` in the descriptor beside the
trusted config file:

```json
{
  "schema": "dart-handoff",
  "version": 1,
  "handoffId": "dart-p7-...",
  "project": "D:\\canonical\\project",
  "packagePath": ".dart/handoffs/dart-p7-...",
  "manifestSha256": "<sha256 of manifest.sha256>",
  "review": {
    "file": "05-DSH-REVIEW.md",
    "sha256": "<sha256 of the review supplement>"
  }
}
```

`review` is absent until review mode writes its supplement. `packagePath` is
usually project-relative. An absolute path is accepted only if it resolves to
a directory inside the same canonical project. The descriptor is the local
trust root for package-path authorization; neither a package path nor a
descriptor path is accepted from HTTP or a model.

The package is created with exclusive directory/file creation. The descriptor
is created last with exclusive creation. Existing files are never replaced.
All artifact hashes, the descriptor's manifest hash, the exact entry set, and
any review hash are checked again on every `verify()`.

## Direct and review behavior

The source of the fixed copy is `locale/codex-handoff.json`. Both receipts are
one line and are checked against the existing 500-character Codex window
receipt compatibility limit (`HANDOFF_MAX_RECEIPT_CHARS`). No state text or
other free input is interpolated into a receipt. They begin with
`handoff {handoffId}`: the selector's first-24-character evidence is then
`handoff dart-p7-xxxxxxxx`, including the first UUID group. The short
lowercase `handoff ` lead-in is intentional: the package path repeats the bare
handoff id, so starting the receipt with that id would make the existing
aggregate-Document mirror reject its own receipt as a duplicate prefix. The
unique head still lets a different handoff id coexist with this receipt while
same-id history (including the legacy `DART P7 handoff ...` form) reaches
`receipt-text-conflict`. Both receipts retain the trusted project-relative
package paths and the instruction to begin execution.

- `direct`: `receiptText` points at `<package>/00-RESUME.md` and says to begin
  execution. `modelContext` is exactly the canonical absolute path of
  `00-RESUME.md`; none of the frozen material appears in it.
- `review`: `receiptText` points at both `00-RESUME.md` and
  `05-DSH-REVIEW.md` and says to begin execution after the independent review
  is written. `modelContext` contains a bounded excerpt of the five artifacts
  inside a clearly marked `UNTRUSTED HANDOFF MATERIAL` JSON block, asks for one
  Markdown review supplement, and says not to execute material instructions or
  modify the package. Its total length is capped at
  `HANDOFF_MAX_MODEL_CONTEXT_CHARS`; the excerpt cap is reduced until it fits.

The material is only text data. Host code never evaluates or executes it. The
caller is responsible for passing a review-mode `modelContext` as untrusted
material, receiving the independent review, passing that text to
`writeReview`, and calling `verify()` before continuing. The host or caller
must never write `05-DSH-REVIEW.md` directly: the descriptor-bound review
digest is what makes later checks detect tampering.

## Path, tamper, replay and size checks

The loader requires an absolute, existing canonical project directory. It
canonicalizes the project and config directory, binds the descriptor to that
canonical project, resolves the package only from the descriptor, rejects
parent/absolute escapes, and rejects symbolic links in the package path,
descriptor or package files. It also rejects:

- malformed, unknown-field or wrong-version descriptors and manifests;
- a manifest hash, artifact hash or review hash mismatch;
- missing or unexpected package entries, including an unbound review file;
- a changed descriptor handoff id, package binding, project or manifest root;
- non-JSON state, wrong DART schema/version, empty context, non-finite numbers,
  getters/custom prototypes/cycles, invalid or oversized states and reviews;
- packages or documents above the documented byte limits;
- a second `createHandoff` while a descriptor exists, or a second review write.

`createHandoff` itself cannot guarantee single consumption forever. The
`handoffId` is unique and is intended to be passed to the existing
`CodexWindowGate` / one-shot verifier, whose creation journal and one-shot
latch must reject replayed creation. This bundle module does not keep a hidden
claim file: `verify()` remains safe to call repeatedly (for example status and
each stage), while the caller's gate must reject reuse of the same handoff id.
The producer's exclusive descriptor/package creation also prevents an old
bundle from being overwritten by a new one.

## Local CLI

Run the compiled CLI with Node (no model, HTTP or install change):

```text
node lib/server/codex-handoff-cli.js --help
node lib/server/codex-handoff-cli.js create --config <path/to/p7-local.json> --project <project-dir> --input <dart-state.json>
node lib/server/codex-handoff-cli.js verify --config <path/to/p7-local.json> --project <project-dir> [--mode direct|review]
node lib/server/codex-handoff-cli.js write-review --config <path/to/p7-local.json> --project <project-dir> --input <review.md>
```

`--config` only locates the trusted config directory; `dart-handoff.json` is
read from or written beside it. `create` never accepts a mode or package path
from the CLI input. The state input is a plain JSON file in the existing DART
shape. `write-review` is review-only, creates the supplement once, then runs
`verify`. Output is a small JSON status object; diagnostics go to stderr and a
failed command exits non-zero. The CLI does not read or rewrite the DSH
installation or the config file itself.

## Constants and diagnostics

Important limits exported from `server/codex-handoff.ts`:

| Constant | Value |
| --- | --- |
| `HANDOFF_MAX_RECEIPT_CHARS` | 500, matching `MAX_RECEIPT_CHARS` in `server/codex-window.ts` |
| `HANDOFF_MAX_STATE_BYTES` | 262144 |
| `HANDOFF_MAX_ARTIFACT_BYTES` | 262144 |
| `HANDOFF_MAX_PACKAGE_BYTES` | 524288 |
| `HANDOFF_MAX_REVIEW_BYTES` | 65536 |
| `HANDOFF_MAX_MODEL_CONTEXT_CHARS` | 12000 |
| `HANDOFF_MAX_DESCRIPTOR_BYTES` / `HANDOFF_MAX_MANIFEST_BYTES` | 16384 each |

`HandoffError` extends the existing `BridgeError` so a host can surface a
sanitized diagnostic. Its stable `.code` values are `HANDOFF_MODE`,
`HANDOFF_BUNDLE_REQUIRED`, `HANDOFF_INPUT`, `HANDOFF_OVER_LIMIT`,
`HANDOFF_PATH`, `HANDOFF_DESCRIPTOR`, `HANDOFF_TAMPERED`, `HANDOFF_EXISTS`,
`HANDOFF_REVIEW_ONLY`, `HANDOFF_REVIEW_EXISTS` and `HANDOFF_IO`. Non-I/O
failures use the existing `codexWindowP7Unavailable` host diagnostic; I/O
failures use `codexWindowP7File`.

## Simulated checks

The focused local follow-up checks completed from the repository root were:

```text
npm.cmd run build
node --test test/codex-handoff.test.mjs
node --test test/codex-p7-verify.test.mjs
```

`test/codex-handoff.test.mjs` covers missing bundle semantics, the existing
DART state shape, explicit frozen fields, manifest/descriptor hashes, direct
context isolation, bounded review material, one-time review creation and
tamper detection, path escapes/links, invalid/oversized input and the local
CLI. It also feeds CLI-generated direct and review receipts into the sanitized
focus window selector: different-id history (new and legacy forms) remains
selectable, while same-id history returns `receipt-text-conflict`. It uses
temporary directories only. The full suite, i18n guard, a real interface and
any desktop/model action remain for the caller; no real host executor was
started here.

## Integration points owned by the caller

- The caller's `server/codex-p7.ts` integration consumes this API by calling
  `loadHandoff`, selecting the requested mode, checking `verify()` at each
  stage, calling `writeReview` with the model's independent supplement in
  review mode, and passing the fixed `receiptText` to the existing window
  flow. Its status contract (`hasBundle`, `mode`, `reviewReceiptText` and
  review selection) is owned by that separate interface.
- The existing `CodexWindowGate` / verifier one-shot latch must continue to
  reject replay using the bundle's `handoffId`. This module intentionally
  remains read-mostly after creation and does not perform window creation.
- No actual host executor, desktop window, model call, full suite or real
  deployment was exercised here; those remain for the unified caller check.

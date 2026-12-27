# Read-only Codex window observation (isolated P7 experiment; not for runtime)

> **Retired experiment. Do not deploy, enable or run this workflow, and do not
> open or create a real Codex window.** The standalone observation path was
> disabled after its real `cua_run_code` call could run outside a DSH turn. The
> user's current workflow is an ordinary DSH conversation with native computer
> operations, supervised by the user; it is not unattended and no unattended
> claim is made.

## Status and ordinary-install boundary

This is a historical design note, not an operator procedure. The normal plugin
entry point `server/index.ts` does not create or provide `codexWindowObserver`
or `codexP7Verifier`, and no P7-specific model tools are registered by ordinary
installation. The dashboard's standalone observation action is disabled and
there is no working button for it in a normal installation. `p7-local.json` is
not a feature switch or backdoor for ordinary installations; it remains only as
an isolated parser/test fixture in the retired P7 source. Failed paths are not
re-enabled.

The user's directed workflow is ordinary DSH conversation with native computer
operations. It requires user direction and host authorization where applicable;
this repository does not claim unattended operation.

## Fictional example configuration (not runnable)

The strict parser's shape can be shown with clearly fictional example data.
The path intentionally does not exist and the identifiers are placeholders; do
not use this as a deployment configuration. No real project path, project id or
session data belongs in release documentation or code.

```json
{
  "version": 1,
  "enabled": true,
  "project": "C:\\example\\dart-project",
  "projectLabel": "DART",
  "appId": "Example.Codex_000000000000!App",
  "codexProjectId": "00000000-0000-4000-8000-000000000001",
  "timeoutMs": 120000
}
```

Rules enforced by `readCodexObservationConfig` in the isolated module:

- only the known keys are accepted: `version`, `enabled`, `project`,
  `projectLabel`, `appId`, optional `codexProjectId`, optional `timeoutMs` and
  optional boolean `singleVerify`; unknown keys make the whole file invalid;
- `version` must be `1`, `enabled` must be the literal boolean `true` to become
  ready, and missing, unreadable, invalid or disabled files leave observation
  off;
- `project` must be an absolute existing canonical directory; `projectLabel`
  and `appId` must be non-empty trimmed strings;
- `codexProjectId`, when present, must be UUID-shaped; `timeoutMs`, when
  present, must be an integer from 1000 to 180000 (default 120000).

Those parser rules are retained for isolated simulation tests only. They do not
make observation available in an ordinary installation.

## Historical read-only design

The isolated observer was intended to read the Codex window used by a prior P7
attempt without creating a thread, opening a deep link or sending input. Its
driver used only:

- `cua.getCapabilities()`
- `cua.listApps()`
- `cua.getApp(appId)` (native application consent, in the historical design)
- `app.getWindows()`, `app.getWindow(windowId)`
- `window.getAccessibilityTree({ details: true, maxElements: 6000 })`

It did not call an input, focus, launch, deep-link or screenshot method. The
sanitized result had only structural facts: window/control counts, focus and
editable-control flags, value length/blank/exact-receipt booleans, ancestor
types and pattern names, project match classifications, read-only Codex project
state and an overall selector result. Window titles, node names, chat text,
field values, placeholders, help text, automation ids, selected text and tokens
were omitted. A local report could be written as `p7-observation.json` beside
the config; that file is ignored and must never be committed.

Limits in the isolated design were four visible windows, 6000 accessibility
elements per read, one observation in flight and a bounded timeout. The module
still rejects mismatched sessions/projects, subagent sessions, concurrent
observations and unavailable configs. The dashboard no longer exposes a
standalone observation call, and the normal entry point no longer provides the
observer service.

## Files

| Path | Historical role |
| --- | --- |
| `server/codex-observation.ts` | Isolated strict config parser and read-only observer |
| `server/codex-desktop-tree.ts` | Sanitized accessibility tree parser/selector |
| `server/codex-cua.ts` | Turn-bound CUA stage guard and output parsing |
| `test/codex-observation.test.mjs` | Isolated fake-host/parser simulation tests |
| `docs/dart-integration.md` | Current integration boundary and bilingual status notice |

## Verification boundary

Local verification covers only the build and simulated tests (temporary
directories, fake hosts and fake CUA inputs). No real desktop, real window,
real model, real host approval or real observation was run for this cleanup.
Passing simulations does not make the failed standalone path operational.

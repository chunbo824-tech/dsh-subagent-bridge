# P7 single-verification experiment (isolated; not for runtime)

> **Retired experiment.** The model ended its own turn after a successful
> `start`, before calling `observe_codex_desktop`. The subsequent supervised
> native UI test used the blank draft created by this experiment.
> See [the integration report](dart-integration.md) for the verified scope.

## Status and ordinary-install boundary

This document is a historical design note, not an operator procedure. The
normal plugin entry point `server/index.ts` does not create or provide the
`codexWindowObserver` or `codexP7Verifier` services and does not register the
four P7-specific model tools (`start_codex_desktop`, `observe_codex_desktop`,
`prepare_codex_handoff`, `submit_codex_handoff`). An ordinary installation has
no usable P7 preflight path. `p7-local.json` is not a supported feature switch
or backdoor for ordinary installations; it is retained only as an isolated
parser/test fixture. The failed standalone observation path is not re-enabled.

The source and simulated tests in this repository may be reviewed for the
retired design, but no real model/provider call, real host approval, real
Computer Use call, desktop action or window creation is part of this cleanup.

## Fictional example pins (not runnable)

The following represents the strict local config shape with clearly fictional
example data. The project path intentionally does not exist and the identifiers
are placeholders; do not copy this as a deployment or test-run configuration.

```json
{
  "version": 1,
  "enabled": true,
  "singleVerify": true,
  "project": "C:\\example\\dart-project",
  "projectLabel": "DART",
  "appId": "Example.Codex_000000000000!App",
  "codexProjectId": "00000000-0000-4000-8000-000000000001",
  "timeoutMs": 120000
}
```

`locale/codex-p7.json` contains the same sanitized example pins and four prompt
templates (`startPrompt`, `observePrompt`, `preparePrompt`, `submitPrompt`).
It contains no real local path, project/session identifier or receipt.
`locale/codex-receipt.json` contains the matching fictional example receipt for
the legacy simulation path. The strict reader rejects unknown keys, non-boolean
switches, invalid bounds and (when `singleVerify` is true) any mismatch with the
example pins; missing, invalid or not-enabled files leave the experiment off.
The historical `singleVerify` gate does not make the experiment available in a
normal installation.

## Retained design notes

The following summarizes the isolated implementation for review only.

- Handoff loading (`server/codex-handoff.ts`) binds direct/review mode to a
  local descriptor and package. A present but invalid or tampered descriptor
  fails closed without falling back to direct mode. Review mode may write one
  independent `05-DSH-REVIEW.md` supplement; generated receipts and contexts
  are bounded and never become arbitrary model instructions.
- The verifier uses host-fixed project/app/pin data. HTTP accepts only the
  current conversation id and a strict literal `direct`/`review` mode; no
  project, path, handoff id, receipt or arbitrary action can be supplied by a
  caller. Two separate native host approvals remain part of the historical
  design.
- The four-stage flow assumes a real model tool call proves an ordered stage
  (`start` → `observe` → `prepare` → `submit`) in the Session log before any
  CUA stage runs. `start` returns text only, records `startedAt`, and must
  succeed before `observe` is registered. Observe/prepare results require a
  native image; invalid, merged, duplicated, late or replayed evidence is
  rejected before CUA.
- Every stage rechecks bundle integrity, host authorization/preflight, project
  mapping and the bound first-message condition. Reports keep structural facts
  only: no image attachments, raw trees, prompts, conclusions, evaluations,
  owner ids or receipts. The temporary grant is revoked on the paths the
  verifier controls.
- The standalone observation code (`server/codex-observation.ts`) remains an
  isolated parser/observer module. It has no input API and no creation path,
  and the normal plugin entry point does not provide it.

## Files

| Path | Historical role |
| --- | --- |
| `server/codex-p7.ts` | Isolated four-stage verifier, stage tools, report and cleanup |
| `server/codex-p7-tool.ts` | Four explicit tool definitions and Session-log proof |
| `server/codex-p7-pins.ts` | Strict loader for the fictional example pins/templates |
| `locale/codex-p7.json` | Sanitized example pins and prompt templates |
| `locale/codex-receipt.json` | Sanitized fictional receipt text |
| `server/codex-handoff.ts` | Local handoff bundle producer/verifier |
| `server/codex-desktop.ts` | Existing explicitly configured desktop executor |
| `server/codex-observation.ts` | Isolated local observation parser/observer |
| `test/codex-p7-verify.test.mjs` | Isolated simulated stage, proof, cleanup and default-off tests |
| `docs/dart-integration.md` | Current integration boundary and bilingual status notice |

## Verification boundary

Focused simulations use temporary directories, fake hosts and fake stage
drivers. They do not start a real model, request real desktop permission or
operate Codex. Passing such simulations is not evidence of a working real
desktop integration. The actual local build and focused check results belong
to the change report, not to this historical design note.

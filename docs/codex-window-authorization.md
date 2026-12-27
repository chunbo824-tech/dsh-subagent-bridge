# Codex desktop new-session authorization

This is a local gate for DART's P7 scheme A follow-up. It lets a user grant
one DSH window permission to ask for new Codex desktop sessions in one
project, without turning that permission into a reusable one-shot approval
credential. The gate does not create a Codex session by itself. A trusted
host integration must still provide a transport and the real app-server work.
No model-facing tool or HTTP action exposes that transport.

## What the installed DSH host actually supports

Checked against the local DeepSeek Harness 0.3.0-rc.5 package
(`@deepseek-ai/dsh` in the installed app.asar):

Conclusion on the premise: the installed DSH does not require one reusable
per-OS-window grant. CUA application consent is conversation + application
scoped and may be saved as an always-allow application decision; generic
approval is one-shot; the `windowAccessQuestion` copy has no caller. A
host plugin therefore cannot use a per-window reusable authorization API.
The implemented scope is an owner Peer plus one DSH conversation and project.

| Area | Evidence | Consequence here |
| --- | --- | --- |
| CUA consent | `@deepseek-ai/dsh-cua/README.md`, “Application consent… stored by conversation and application identity”; `src/application-access.ts` asks with `userQuestions.ask`, then stores the answer in its own permission store | CUA grants are for CUA application access, not for DART's new-session action. They are not borrowed or widened here. The effective CUA scope is conversation + application, not a host-wide per-window grant. |
| Native approval service | `@deepseek-ai/dsh-user-approval/README.md` — `allowed-once` is the only grant, with no allow-always, grant store or revocation | Never call `ctx.approval.request` and cache an `allowed-once` result. |
| Interactive user questions | `@deepseek-ai/dsh-user-questions/README.md` — `ask()` accepts an `approval` intent; “The caller continues to own authorization and persistence” | Use this host UI as the explicit consent step. Keep the resulting window-scoped permission in this plugin, as CUA does for its own permission store. |
| Connection identity | `@deepseek-ai/dsh-client-connection/README.md` and `src/rpc.ts`: exact Fetch routes require an owner Peer; `PeerScope.id` is connection-layer identity; `connection.admit` returns `{ peer, principal }` | Bind a grant to the admitted owner `peer.id`, never to a window id supplied by the browser or model. The host exposes no OS-window identifier. |
| CUA window copy | `@deepseek-ai/dsh-cua/src/locales.ts` contains `windowAccessQuestion`, but no package source references it in this build | Treat it as unused copy, not an available window-level authorization API. |
| CUA skill | `@deepseek-ai/dsh-cua/assets/computer-use.md` is 149 lines; `@deepseek-ai/dsh-cua-windows/src/guidance.ts` builds Windows guidance from that file and local input notes | The current package does not contain the `Windows guidance.md` line 241 cited by the earlier host-audit note. No permission inference is made from that audit citation. |
| `server/policy.ts` | `withAssumptionPolicy()` and `workflowInstructions()` only add policy text | It is not an authorization check. |
| `server/management.ts` | `cancel`, `status`, `logs`, `result`, `worktree`, `usage`, `listWorkers` | It has no authority-issuance path. |
| `server/codex-hook.ts` `manualGrant` | Per-directory, 10 minute, single-use, revoked by the next prompt, consumed by bridge tools | Not reused: it is narrower and is a one-shot hook credential, not an interactive user-consent grant. |
| Session binding | `server/context.ts` `scopeTools()` restricts one worker turn; `state.owned`/`claimDispatch` bind bridge workers | Neither is used as the new permission. The gate re-checks the exact live `Agent` instance returned by `ctx.agents.get(sessionId)`. |
| Owner panel route | `server/dashboard.ts` registers an exact Fetch route; `codexHooks` additionally checks the local owner request | The new `codexWindow` action calls `connection.admit` itself for every request. Missing identity or a non-owner principal fails closed. |

The installed `windowAccessQuestion` copy and the audit's `Windows guidance.md`
are version-sensitive observations, not contracts. If a later DSH build adds
a reusable window consent API, this gate should be migrated to it rather
than inventing another token.

## Scope and lifetime

The permission action is fixed to `codex-desktop/new-session`.

A grant contains:

- the host-admitted owner Peer (`window`, server-only; not accepted from the
  GUI request or from the model);
- one live DSH conversation (`sessionId`);
- one canonical, existing project directory (`project`, via
  `realpathSync.native`);
- the fixed new-session action;
- the exact live `Agent` object observed while asking.

The permission is in process memory only. It is default off. It is not saved
to the workers registry, a plugin profile, or any other settings. Reopening
DSH, reloading the plugin or losing the Agent requires a new host consent.
The gate keeps at most one grant per admitted Peer. Starting a new
authorization immediately removes the previous grant and increments a
revision, so an old approval prompt cannot install a grant after the switch.
Revocation aborts a waiting prompt and bumps the same revision. A response
bound to a different window, conversation, project or action is refused.

The host exposes no OS-window identity to a plugin. “This DSH window” in the
UI means the admitted owner Peer. On Desktop all requests share the Desktop
owner Peer for its lifetime; a Web deployment may also share one Peer across
tabs. The DSH conversation id still narrows an authorization to one
conversation. A deployment that needs separate OS-window grants would need
a new host capability (not supplied by the current `PeerScope`).

## Separate fixed receipt scope and trusted executor

DSH 0.3.0-rc.5's Codex desktop new-thread deep link only opens a prefilled
composer. A real thread is not created until that first message is submitted,
so sending one fixed text is a **separate** host consent:
`codex-desktop/new-session-receipt` (`CodexWindowGate.authorizeReceipt`). The
approval card contains the exact message, asks only for that one action, and
is cleared when the new-session grant is replaced or revoked. A create without
this receipt grant is refused before Computer Use is called.

`server/codex-desktop.ts` is the trusted, host-only DSH executor. Its
`codexWindowExecutor` Cordis service is provided only when trusted profile
configuration enables `codexDesktop` with an allowlisted canonical project,
project label, and Codex application id. It is not registered as a model tool
and no HTTP/MCP create action is added. The default-on requirement is unchanged:
the service still goes through `gate.preflightForAuthorized` and
`gate.createForAuthorized`, which resolve one live owner grant for the exact
conversation + canonical project and then call `gate.create` with that owner
Peer id. The executor also requires the live conversation cwd to be that project.

The default driver uses DSH's own Computer Use (`cua_run_code` through
`ctx.tools.execute`, with the same live Agent). It opens the registered
`codex://threads/new?path=<project>&prompt=<fixed text>` link. Before any input
it inspects every visible Codex window and requires:

- one candidate window containing the exact, complete receipt text in its
  unique focused, writable Edit/Document; any other exact or same-prefix text
  (including conversation history) rejects;
- exactly one unambiguous send control named Send/发送 with `Invoke`, enabled
  in the same window; no first-button, size-based window, or Enter fallback;
- a DART project label in the UI and the app's selected-project state set to
  the configured DART project entry.

`server/codex-desktop-tree.ts` implements the parser/selector. The submit
program re-reads and re-validates that same window and its exact editor/send
ids immediately before the **single** `invoke`. An invoke exception or
`dispatched:false` is never retried (there is no Enter/keyboard fallback); the
gate's persisted `creating`/`unknown` record blocks that handoff forever.
After a confirmed dispatch, a read-only local Codex thread-catalog query must
show exactly one new thread in the DART project whose first user message is
that exact text. Its id is returned through `gate.create` and can be re-read and
proved with `executor.lookup`. No independent app-server is used as a desktop
visibility proof.

## Explicit consent, not cached one-shot credentials

`CodexWindowGate.authorize()` asks only through
`ctx.userQuestions.ask({ agent, signal, questions: [...] })` with
`intent.kind = 'approval'`. The prompt is localized by
`locale/codex-window.json`, includes the exact conversation, canonical
project and action, and offers only “Allow for this DSH window” or “Deny”.
It deliberately does not offer a remember setting or a persistent grant.
Only one answer selecting the exact allow label and no free text is
accepted. Denial, cancellation, timeout, `NO_PROVIDER`, a dead agent or a
malformed answer all leave the gate off. A repeated authorization for the
same already-active scope returns the existing grant without asking again.
The owner GUI passes its display language as a presentation-only hint;
`zh*` selects the Chinese copy, otherwise English. The hint cannot change
the scope, action or authorization rule.

`userQuestions.ask` can be unavailable in a host composition. In that case
the UI shows an unavailable state and the server returns
`codexWindowApprovalUnavailable`; no grant is installed. The `dashboard`
action also returns `codexWindowAdmission` when `connection.admit` does not
identify an owner Peer. There is no model-text fallback and no pseudo-consent
button that writes a grant directly.

## Duplicate and unknown creation

The creation journal is stored beside the bridge registry:
`workersFile + '.codex-window.json'` (no path comes from a model or HTTP
input). Only the journal survives a plugin restart. Grants do not.

`CodexWindowGate.create(window, request, transport)`:

1. verifies the live grant for the exact Peer, conversation, project and
   action;
2. refuses any existing handoff ID before calling a transport;
3. persists a reservation (`reserved`), then persists `creating` before the
   transport is invoked;
4. validates a returned `threadId`, records `created` and returns the
   receipt;
5. on a transport exception or malformed receipt records `unknown` and
   throws `codexWindowUnknown` / `codexWindowReceipt`.

There is no automatic retry. A later `create` with the same handoff is
refused (`codexWindowDuplicate` for a recorded success, `codexWindowUnknown`
for creating/unknown) even after revocation or a fresh authorization. The
journal is reloaded by a new gate; a corrupt journal fails closed.
`lookup(handoffId)` is read-only and returns the recorded phase and any
`threadId`.

The gate does not perform authoritative lookup through Codex and has no
reconcile method yet. If no `threadId` came back, the caller must leave the
record unknown and arrange an independent check; it must not call the
transport again.

## Where it lives

| Path | Role |
| --- | --- |
| `server/codex-window.ts` | `CodexWindowGate`: consent, grants, revocation, journal, duplicate/unknown checks |
| `server/codex-desktop.ts` | trusted host-only DSH Computer Use executor, catalog proof, `codexWindowExecutor` service |
| `server/codex-desktop-tree.ts` | strict Windows accessibility tree parser, unique project/editor/send selector |
| `server/codex-desktop-tree.ts` `observeCodexAccessibilityTree()` | sanitized read-only tree evidence (types, hierarchy, match flags, send-control structure) |
| `server/codex-cua.ts` | bounded cua_run_code deadline, output marker parser and stage-error mapping |
| `server/codex-observation.ts` | removable `p7-local.json` bypass, owner/session-bound read-only observer, sanitized `p7-observation.json` report |
| `ui/features/topology/components/CodexWindowObservation.tsx` | Team topology read-only observation button inside the Codex desktop access modal |
| `server/dashboard.ts` | owner-admitted `codexWindow` status/authorize/revoke actions |
| `server/api.ts` | exposes the gate on the created bridge API for the trusted host integration |
| `server/host.d.ts` | structural contracts for `userQuestions.ask`, approval intent, connection admission and session truth |
| `ui/features/topology/components/CodexDesktopGrant.tsx` | Team topology GUI: scope, project, conversation, state, consent request, revoke, open-conversation guidance |
| `ui/features/topology/Topology.tsx` | mounts the control |
| `ui/services/runtime.ts` | reads the host session catalog for the conversation picker |
| `locale/codex-window.json` | localized host approval-card copy; not a DSH locale override |
| `shared/diagnostics.ts`, `ui/i18n/index.ts` | stable error codes and both-language interface copy |
| `test/codex-window.test.mjs` | host-consent, reuse, revocation, cross-scope, missing permission, duplicate and lost-response tests |
| `test/codex-desktop.test.mjs`, `test/codex-desktop-tree.test.mjs` | preflight rejection, receipt scope, strict target selection, no-fallback and unknown-freeze tests |

The GUI has no direct creation action. It also has no association with the
existing `manualGrant`, workflow dispatch or DSH CUA app grants.

## Read-only observation stage

The P7 candidate after the previous `codexWindowDesktop` failure adds one
owner-only, fixed-purpose read-only observation. It is documented separately
in [codex-window-observation.md](codex-window-observation.md): the removable
plugin-directory `p7-local.json` bypass, strict schema, enablement steps,
the Team topology button, the exact read-only cua_run_code calls, the
sanitized evidence fields and the `p7-observation.json` report path.

The observation path never opens a deep link and never calls an input API.
It needs neither the new-session grant nor the separate receipt approval; it
does require the admitted owner Peer, the configured DART project, a live
non-subagent conversation whose cwd equals that project, and the user's own
DSH Computer Use application consent. It exposes no general code or creation
action through the model or HTTP. The original create authorizations,
single invoke, full-text recheck and unknown-creation journal are unchanged.

## Verification boundary

`test/codex-window.test.mjs` simulates the host answerer, live agents,
owner admission, the transport and a lost response. It verifies:

- default off and first explicit host approval;
- reuse in the same window without another prompt;
- revocation, Agent close and switching to another conversation/project/action;
- owner admission and host-channel refusal;
- duplicate and lost-response blocking, including a journal reload;
- a corrupt journal fails closed.

It does not operate a desktop, start a real model, call Codex app-server or
prove that a thread is visible in Codex Desktop. The earlier isolated setup
below is historical; the current stage is the real desktop read-only
observation documented above (the isolated workflow was stopped by the user).

Local checks on 2026-12-27:

- `npm.cmd run build` passed.
- `node --test test/codex-window.test.mjs` passed 9/9.
- The focused authorization / i18n / architecture / panel / HTTP-lifecycle
  selection passed 33/33.
- `npm.cmd run check:ui` passed for 62 files (the Windows relative-path bug
  in the CLI-only portion of `integration/ui-architecture.mjs` was fixed).
- `npm.cmd run check:i18n` passed 3/3.
- `npm.cmd test` ran 292 tests: 289 passed, 3 skipped and 0 failed. The skips
  are the existing Windows symlink privilege case, the pre-Windows
  `commandWindows` hook case, and the POSIX mode-bit assertion on Windows.

Local checks after the strict-target update on 2026-12-27:

- `npm.cmd run build` passed.
- `node --test test/codex-window.test.mjs` passed 9/9.
- `node --test test/codex-desktop.test.mjs` passed 8/8.
- `node --test test/codex-desktop-tree.test.mjs` passed 8/8.
- Fresh `isolated-p7/verify-02` loaded DSH 0.3.0-rc.5, the current candidate
  build, `cua_run_code`, and `codexWindowExecutor`; capability preflight found
  the running ChatGPT/Codex app with a Windows accessibility method set.

The real approval, real desktop create, authoritative thread-id readback,
replay and revocation checks still require a real host approval. Any pending
approval leaves creation unexecuted:

1. In the isolated `verify-02` DSH profile, select the DART conversation, then
   approve the new-session and separate fixed-receipt host cards.
2. The DSH Computer Use application consent for ChatGPT/Codex must also be
   approved by the user in that host; it is separate from the Bridge grants.
3. In a disposable DSH profile, select the disposable project in Team
   topology, open “Codex desktop access”, choose the DSH conversation, then
   ask DSH to authorize. Confirm the host approval card shows the same
   conversation, canonical project and new-session action and that only that
   card can turn the status on.
4. Use a fresh handoff ID once. Check whether a new session is visible in the
   target Codex Desktop project and read it back by the authoritative ID.
5. Reuse the grant for a second distinct handoff in the same window, then
   revoke and verify the next create is refused. Switch window/conversation/
   project and verify refusal. Repeat an already-created or unknown handoff
   and verify the transport is not called again.
6. Only after those checks pass should any push or packaging be considered.

Until that real check, desktop visibility and the DART-to-Codex transport
remain open P7 blockers.

Local checks after the read-only observation stage (2026-12-27):

- `npm.cmd run build` passed.
- Focused tests passed 35/35: the original 27 Codex window / desktop / tree
  tests, 5 observation tests, and 3 stage-error tests.
- `node --test test/i18n-guard.test.mjs test/ui-architecture.test.mjs`
  passed 7/7 and `npm.cmd run check:ui` passed for 63 files.
- `npm.cmd test` ran 318 tests: 315 passed, 3 skipped, 0 failed.
- The real desktop observation was not run here (candidate-only work). The
  user performs temporary deployment, the native host permission, and the
  real read-only observation afterwards.

## P7 single verification stage

After the real read-only observation succeeded in the daily ordinary
conversation, a temporary second stage adds one owner-only **P7 单次核验**
button to the same Team topology modal. It is enabled only by the explicit
`singleVerify: true` switch in the removable `p7-local.json` and strictly pins
the one P7 project, Codex project id, app id, handoff id and one-line receipt
text. The button only asks for the two existing host approvals; a host-only
background verifier uses the DSH CUA executor once after both approvals, then
cleans the temporary grant and records a sanitized result. It accepts no HTTP
create parameter and adds no model/MCP tool. See
[codex-p7-single-verify.md](codex-p7-single-verify.md) for the exact switch
format, fixed values, operator steps, report path and the CUA-internal parse
rules that keep raw trees and conversation content inside CUA.

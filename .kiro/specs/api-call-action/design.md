# Design Document

## Overview

`ApiCall` adds a fluent DSL step that performs one HTTP request from the extension. It is built from the same three layers every existing action uses:

- **`packages/dsl`** — a fluent builder (`AssertRequest`-style) that returns a plain `{ __step: true, action: 'apiCall', ... }` descriptor.
- **`packages/compiler`** — an AST walker (`extractApiCallStep`, mirroring `extractAssertRequestStep`) that reconstructs the same descriptor from source, a `validator.js` addition to the known-actions set, and a new **printer** capability (`packages/compiler/src/printer.js`) that turns a compiled `apiCall` step back into DSL source — a capability the compiler does not have today for any action, built here because Requirement 8 explicitly asks for a print round trip.
- **`packages/extension/src/background.js`** — the `Background_Worker`, which resolves tokens, sends the request (directly via `fetch`, or via dispatch to `packages/extension/src/runtime.js`, the `Content_Script`, when `.inPage()` is set), evaluates success/failure, saves results, masks secrets, and emits `LOG`/`STEP_STARTING` messages the panel (`packages/extension/panel-vue`) renders.

The design reuses existing machinery wherever the shape matches an existing action:

- Token resolution (`{{data.*}}`, `{{ctx.*}}`, `{{paramName}}`) reuses `resolveValue` in `background.js`, extended to recurse into nested JSON body values.
- Pause/stop/retry/skip, speed delay, tab-locking, and network-capture attribution are the shared `runStepLoop` machinery every action already goes through — `ApiCall` does not special-case these outside what's required to branch on `Execution_Context`.
- The `.status(s)` matcher forms (int / `Nxx` / range / list) reuse the exact parsing style already built for `AssertRequest.status()`, extended with "list of 1–20" support.
- Masking is new (no action masks today), but its shape (header map + nested JSON body transform) mirrors the existing nested-token-resolution recursion already used for `{{ctx.*}}`/`{{data.*}}` substitution.

**Non-goals** (explicitly out of scope for this design):
- Teardown/cleanup on step failure beyond the existing shared failed-step handling (retry/skip/halt) — no new compensating actions, rollbacks, or automatic resource cleanup are introduced for `ApiCall` failures.
- Manually implementing/limiting HTTP redirects (Req 4.11/4.12) — redirect following is left to the browser's native `fetch` behavior; the design does not add custom redirect-counting logic.
- Real-time elapsed-time/clock testing (Req 6.3) — covered by a lightweight integration check, not unit/property tests.

## Architecture

```mermaid
flowchart TD
    subgraph DSL["packages/dsl"]
        A["ApiCall(url).method().headers()...<br/>returns step descriptor"]
    end

    subgraph Compiler["packages/compiler"]
        B["parser.js: extractApiCallStep<br/>(AST chain walker)"]
        C["validator.js: 'apiCall' in KNOWN_ACTIONS"]
        D["printer.js: printApiCallStep<br/>(step → DSL source)"]
        E["flattener.js / emitter.js<br/>(no apiCall-specific logic needed)"]
    end

    subgraph BG["Background_Worker (background.js)"]
        F["runStepLoop reaches apiCall step"]
        G["resolveApiCallTokens<br/>(url, headers, body — recursive)"]
        H{"Execution_Context?"}
        I["sendApiCallFromBackground<br/>fetch(..., credentials:'include')"]
        J["dispatch EXECUTE_STEP to Content_Script"]
        K["evaluateApiCallOutcome<br/>(status match, timeout, network failure)"]
        L["saveApiCallResult<br/>(ctx store, saveStatus)"]
        M["maskApiCallSecrets<br/>(LOG / STEP_STARTING / persisted record)"]
    end

    subgraph CS["Content_Script (runtime.js)"]
        N["performPageFetch<br/>fetch inside the page"]
    end

    subgraph Panel["panel-vue"]
        O["LogEntry.vue renders method/URL/status/error"]
    end

    A --> B --> C --> E
    B --> D
    F --> G --> H
    H -->|background default| I
    H -->|.inPage| J --> N --> K
    I --> K
    K --> L --> M --> O
```

### Why a Background-resolved, context-split send

Tokens must always resolve in the background (Req 3.8) because that's where `runState.contextStore`/`runState.dataStore` live. For the Page_Context, the background resolves first, then dispatches an already-resolved `EXECUTE_STEP` to the content script — the content script never needs the token-resolution machinery, mirroring how other DOM actions already receive fully-resolved `value`/`url` fields in `buildStepMessage`.

### Where `apiCall` steps are and are not special-cased

Like `navigate`, `wait`, `manual`, and `assertRequest`, `apiCall` is handled as a **non-DOM step** at the top of `runStepLoop`: a dedicated branch resolves tokens, performs the request (or dispatches it), evaluates the outcome, and advances/halts the loop — it never goes through `buildStepMessage`/`dispatchStepToRuntime`'s DOM-element path. The Page_Context case is the one branch that *does* still send a message to the content script, using the same `sendMessageToLockedTab` transport already used for DOM steps, but with a new `EXECUTE_STEP` action (`apiCall`) that `runtime.js` must handle without going through `ACTIONS_NEEDING_ELEMENT`/`findElementWithParent`.

## Components and Interfaces

### 1. DSL builder — `packages/dsl/index.js`, `index.d.ts`

```js
function ApiCall(url) {
  var step = {
    __step: true,
    action: 'apiCall',
    url: url,
    method: 'GET',          // default; overwritten by .method()
    pageContext: false       // default; overwritten by .inPage()
  };
  var builder = {
    __step: true, action: 'apiCall', url: url, method: 'GET', pageContext: false,
    method: function (m) { step.method = m; return builder; },
    headers: function (obj) { step.headers = obj; return builder; },
    jsonBody: function (obj) { step.jsonBody = obj; return builder; },
    rawBody: function (str) { step.rawBody = String(str); return builder; },
    status: function (s) { step.status = s; return builder; },     // same shape as AssertRequest.status()
    timeout: function (ms) { step.timeoutMs = ms; return builder; },
    secret: function () { step.secretNames = Array.prototype.slice.call(arguments); return builder; },
    save: function (key, jsonPath) { step.saveKey = key; if (jsonPath) step.saveJsonPath = jsonPath; return builder; },
    saveStatus: function (key) { step.saveStatusKey = key; return builder; },
    inPage: function () { step.pageContext = true; return builder; }
  };
  return builder; // builder IS the step descriptor read by the compiler (same pattern as AssertRequest)
}
```

Compiled step shape (what `extractApiCallStep` emits, and what `background.js` consumes):

```ts
{
  action: 'apiCall';
  method: 'GET'|'POST'|'PUT'|'DELETE'|'PATCH';   // always present (defaults to GET)
  url: string;                                    // always present
  pageContext: boolean;                           // always present (defaults to false)
  headers?: Record<string, string>;
  jsonBody?: unknown;                              // JSON-serializable value
  rawBody?: string;
  status?: StatusCriterion;                        // same shape as AssertRequest's matcher.status, plus a list form
  timeoutMs?: number;                               // 1–600000
  secretNames?: string[];
  saveKey?: string;
  saveJsonPath?: string;
  saveStatusKey?: string;
}
```

`method` and `url` and `pageContext` are always emitted (Req 1.5 — "omit optional fields not declared, except method which defaults"); every other field is omitted unless the author declared it. This exact-field-set contract is the basis of Property 1/8.

### 2. Compiler parser — `packages/compiler/src/parser.js`

`extractApiCallStep(exprNode, filePath, warnings)` walks the method chain exactly like `extractAssertRequestStep`: collect `{name, args}` for each `.method()/.headers()/...` link by walking `callee.object` until the base call is `ApiCall(url)` (an `Identifier` callee named `ApiCall`). It is tried in `extractStep` alongside the existing `AssertRequest`/`Save*` patterns, before the generic task-call fallback.

Validation performed during extraction, each producing a **compile error** (`{ task: null, error: {...} }`-style return, following `extractTask`/`extractTest`'s existing error shape) rather than a warning, since an invalid step must not be emitted (Req 1.9–1.14):

| Check | Error condition | Message content |
|---|---|---|
| Method | not one of `GET`,`POST`,`PUT`,`DELETE`,`PATCH` after uppercasing for comparison but matched case-sensitively | names invalid method + lists accepted methods |
| URL | missing or `""` | identifies the step (file:line) |
| Body/GET | `.jsonBody()`/`.rawBody()` present and method is (or defaults to) GET | states GET does not accept a body |
| Timeout | `.timeout(ms)` not an integer or outside 1–600000 | names the value + accepted range |
| Dual body | both `.jsonBody()` and `.rawBody()` present | states only one body form is allowed |
| Save key | `.save('')` or `.saveStatus('')` | identifies the empty key (same style as the existing `SaveText(...).as('')` check) |
| Status | malformed `.status(s)` (Req 4.4) | identifies the invalid value |

`.status(s)` parsing extends the existing `AssertRequest` status-parsing switch with a **list** form: an array of 1–20 entries, each either an integer 100–599 or an `Nxx` string, producing `{ kind: 'list', items: [...] }`.

### 3. Compiler validator — `packages/compiler/src/validator.js`

Add `apiCall: true` to `KNOWN_ACTIONS`. No structural validation beyond this is needed at the spec-validation layer — all shape validation happens at parse time (table above), matching how `assertRequest` is handled today (it is not separately re-validated in `validator.js`).

### 4. Compiler printer — `packages/compiler/src/printer.js` (new module)

No DSL-to-source printer exists yet; this module is introduced specifically to satisfy Requirement 8.2/8.3's round-trip. Scope is intentionally narrow: it only prints `apiCall` steps (not a general spec-to-DSL printer), consistent with "no unrequested features."

```js
function printApiCallStep(step) {
  if (!step || step.action !== 'apiCall' || !step.method || !step.url) {
    return { ok: false, error: 'printApiCallStep: step must be a compiled apiCall step with method and url' };
  }
  var lines = ['ApiCall(' + JSON.stringify(step.url) + ')'];
  if (step.method !== 'GET') lines.push('.method(' + JSON.stringify(step.method) + ')');
  if (step.headers) lines.push('.headers(' + JSON.stringify(step.headers) + ')');
  if (step.jsonBody !== undefined) lines.push('.jsonBody(' + JSON.stringify(step.jsonBody) + ')');
  if (step.rawBody !== undefined) lines.push('.rawBody(' + JSON.stringify(step.rawBody) + ')');
  if (step.status !== undefined) lines.push('.status(' + printStatusArg(step.status) + ')');
  if (step.timeoutMs !== undefined) lines.push('.timeout(' + step.timeoutMs + ')');
  if (step.secretNames) lines.push('.secret(' + step.secretNames.map(JSON.stringify).join(', ') + ')');
  if (step.saveKey !== undefined) {
    lines.push(step.saveJsonPath !== undefined
      ? '.save(' + JSON.stringify(step.saveKey) + ', ' + JSON.stringify(step.saveJsonPath) + ')'
      : '.save(' + JSON.stringify(step.saveKey) + ')');
  }
  if (step.saveStatusKey !== undefined) lines.push('.saveStatus(' + JSON.stringify(step.saveStatusKey) + ')');
  if (step.pageContext) lines.push('.inPage()');
  return { ok: true, source: lines.join('\n  ') };
}
```

`JSON.stringify` on each literal value is sufficient because DSL literal syntax for strings/objects/arrays is JSON-compatible; this sidesteps building a separate JS-literal pretty-printer. The round-trip property (Property 8 below) is what proves this is sufficient.

### 5. Background worker — `packages/extension/src/background.js`

New functions, following the module's existing naming/structure:

- **`resolveApiCallStep(step, params, contextStore)`** — resolves `step.url`, each `step.headers` value, and recursively resolves every string leaf in `step.jsonBody`/`step.rawBody` using `resolveValue`. Returns `{ ok: true, resolved }` or `{ ok: false, error }` on the first unresolvable token (Req 3.5–3.7), reusing `resolveValue`'s existing `{ __ctxError }` signal plus two new sibling signals for unknown data path / unknown param, mirrored the same way `resolveValue` already special-cases ctx.
- **`sendApiCallFromBackground(resolved, timeoutMs)`** — `fetch(url, { method, headers, body, credentials: 'include', signal })`, using an `AbortController` tied to `timeoutMs` and to `runState.stopRequested`.
- **`dispatchApiCallToPage(resolved, timeoutMs, stepIndex)`** — sends `{ type: 'EXECUTE_STEP', action: 'apiCall', ...resolved, stepIndex }` via `sendMessageToLockedTab` (the same tolerant-retry transport already used for DOM steps); the content script performs the fetch and returns `{ ok, status, statusText, responseBody, error }`.
- **`evaluateApiCallStatus(status, expected)`** — pure predicate reused by both contexts: default 200–299 when `expected` is undefined (Req 4.1), else delegates to a status-matcher shared with `networkCapture.js`'s existing status-criterion logic (extended for the new `list` kind).
- **`maskApiCallValue(name, value, secretNames)`** / **`maskApiCallBody(body, secretNames)`** — pure masking helpers placed in `networkCapture.js` alongside the existing pure matcher helpers (so they're reachable the same way via `_ncFn`), used by `buildLogMsg`, the `STEP_STARTING` builder, and `buildRunResultsRecord`.
- **`runtime.js`**: add an `apiCall` branch in the `onMessage` listener (parallel to the existing `navigate`/`wait`/`manual` no-element branch) that calls `performPageFetch` and replies with `{ type: 'STEP_RESULT', ok, status, statusText, responseBody, error }`. `apiCall` is **not** added to `ACTIONS_NEEDING_ELEMENT`.

`runStepLoop` gets one new branch, placed with the other non-DOM actions (`navigate`, `wait`, `manual`, `upload`, `saveExpression`, `assertRequest`):

```js
if (step.action === 'apiCall') {
  safeSendMessage(buildApiCallStartingMsg(step, currentIndex));   // masked (Req 7.2)
  return handleApiCallStep(step, currentIndex);                   // resolves, sends, evaluates, saves, logs, advances/halts
}
```

`handleApiCallStep` follows the same control-flow shape already established by `handleUploadStep`/the `assertRequest` branch: on success, `emitLog` + `passCount++` + `stepIndex++` + recurse into `runStepLoop()`; on failure, `emitLog` + `failCount++`, then either enter `awaitingAction` (retry/skip configured) or run the existing halt sequence (`detachNetworkCapture`/`teardownTabTracker`/`unlockTab`/`emitSummary`) — no new halt/retry logic is introduced.

### 6. Panel — `packages/extension/panel-vue`

- `types/messages.ts` / `types/store.ts`: extend the `LOG`/`STEP_STARTING` message unions and `LogEntry` with the `apiCall`-specific fields (`httpMethod`, `httpUrl`, `pageContext`, `statusCode`, `statusText`, `elapsedMs`, `headers`, `bodyTruncated`), named distinctly from the existing `method`/`url` free-form fields already used by other messages so no collision occurs.
- `store/index.ts`: extend `setStepPlan`/`setStepStatus` to copy the new fields through, following the exact pattern already used for `matcher`/`expectation`/`matchCount`.
- `LogEntry.vue`: add an `isApiCall` branch beside the existing `isAssertRequest` branch, rendering `METHOD "url" → 200 OK` or `METHOD "url" → <error>`, reusing the existing `.ar-method`/`.ar-url` CSS classes for visual consistency with `AssertRequest`.

## Data Models

### Compiled `apiCall` step (spec JSON)

```json
{
  "action": "apiCall",
  "method": "POST",
  "url": "{{data.api.base}}/login",
  "pageContext": false,
  "headers": { "Authorization": "Bearer {{ctx.token}}" },
  "jsonBody": { "user": "{{data.user.email}}" },
  "status": { "kind": "exact", "value": 200 },
  "timeoutMs": 5000,
  "secretNames": ["Authorization"],
  "saveKey": "token",
  "saveJsonPath": "data.token",
  "saveStatusKey": "loginStatus"
}
```

`status` reuses `AssertRequest`'s criterion shapes (`{kind:'exact',value}`, `{kind:'range',min,max}`) plus a new `{kind:'list', items: Array<number|string>}` for Req 4.3's list form.

### `EXECUTE_STEP` (Page_Context dispatch) / `STEP_RESULT` (reply)

```ts
// background → content script
{ type: 'EXECUTE_STEP', action: 'apiCall', stepIndex, method, url, headers?, body?, timeoutMs }

// content script → background
{ type: 'STEP_RESULT', stepIndex, ok: boolean, status?: number, statusText?: string, responseBody?: string, error?: string }
```

### `LOG` / `STEP_STARTING` additions

```ts
{
  // existing LOG fields (type, stepIndex, action, ok, error, taskPath, taskDepth, ...)
  httpMethod: string;
  httpUrl: string;            // resolved, masked
  pageContext: boolean;
  statusCode?: number;        // omitted on Network_Failure/timeout
  statusText?: string;        // '' when response has none
  elapsedMs?: number;
  headers?: Record<string,string>;  // masked
  bodyPreview?: string;       // truncated to 10,000 chars
  bodyTruncated?: boolean;
  contextKey?: string;        // reuses existing save-step fields
  savedValue?: string;
}
```

### Persisted `RunResultsRecord`

No new top-level field: `apiCall` steps surface through the existing `summary`/log persistence path exactly like other steps; the only new rule is that any persisted `LOG`-derived data for an `apiCall` step has already been through the shared masking helper before `buildRunResultsRecord` touches it (captured network requests from `networkCapture.js` remain intentionally unmasked per Req 11.4 of the existing feature — that invariant is untouched, since Background_Context `fetch` calls are not CDP-captured and Page_Context calls, if captured, are captured by the existing unmodified capture pipeline).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system—essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Compiled step preserves exactly the declared fields

For all valid combinations of `ApiCall` chain methods (any subset of `.method/.headers/.jsonBody/.rawBody/.status/.timeout/.secret/.save/.saveStatus/.inPage`, excluding combinations forbidden by Properties 4/6), compiling the step SHALL produce an object whose field set is exactly `{action, method, url, pageContext}` plus one field per declared optional method, with `method` defaulting to `'GET'` and `pageContext` defaulting to `false` when omitted, and no field present for an undeclared optional.

**Validates: Requirements 1.1, 1.5, 1.6, 1.7**

### Property 2: Accepted HTTP methods round-trip exactly

For all methods in `{GET, POST, PUT, DELETE, PATCH}` supplied in uppercase, the Compiler SHALL accept the step and emit `method` equal to the supplied value; for all strings not exactly equal (case-sensitively) to one of those five values, the Compiler SHALL reject the step with an error naming the invalid value and listing the accepted methods, and SHALL NOT emit a step.

**Validates: Requirements 1.4, 1.9**

### Property 3: Timeout acceptance is exactly the 1–600000 integer range

For all integers from 1 to 600000 inclusive, declaring `.timeout(ms)` SHALL be accepted and preserved as `timeoutMs`. For all other numbers (non-integers, zero, negative, or greater than 600000), the Compiler SHALL reject the step with an error naming the value and the accepted range, and SHALL NOT emit a step.

**Validates: Requirements 1.2, 1.12**

### Property 4: A body on a GET request is always rejected

For all step declarations combining the GET method (explicit or defaulted) with either `.jsonBody(...)` or `.rawBody(...)`, the Compiler SHALL reject the step with an error stating GET requests do not accept a body, and SHALL NOT emit a step.

**Validates: Requirements 1.11**

### Property 5: Embedding location does not change the compiled step shape

For all valid `ApiCall` steps, compiling the same declaration at the top level of a test, inside a task, inside a conditional block, and inside an automation SHALL produce compiled step objects that are deeply equal on every `apiCall`-specific field (method, url, pageContext, headers, jsonBody, rawBody, status, timeoutMs, secretNames, saveKey, saveJsonPath, saveStatusKey).

**Validates: Requirements 1.6**

### Property 6: Background_Context never dispatches to the Content_Script; Page_Context always does, exactly once

For all `apiCall` steps without `.inPage()`, executing the step SHALL send zero `EXECUTE_STEP` messages to the Content_Script. For all `apiCall` steps with `.inPage()` and fully resolvable tokens, executing the step SHALL send exactly one `EXECUTE_STEP` message to the Content_Script, carrying the resolved method/url/headers/body with no remaining `{{...}}` token syntax.

**Validates: Requirements 2.1, 2.2**

### Property 7: Exactly one `STEP_STARTING` message precedes the request, in both contexts

For all `apiCall` steps, in either Execution_Context, executing the step SHALL emit exactly one `STEP_STARTING` message, and that message SHALL be emitted before the request is sent or dispatched.

**Validates: Requirements 2.3**

### Property 8: The sent request matches the resolved step except for the documented Content-Type rule

For all resolved `apiCall` steps, the method, URL, headers, and body actually passed to `fetch` (in either Execution_Context) SHALL equal the step's resolved method/URL/headers/body, with one exception: when no header equal to `Content-Type` (case-insensitive) is present and a `jsonBody` was declared, the sent headers SHALL include `Content-Type: application/json` and the sent body SHALL be the JSON serialization of `jsonBody`. When a `Content-Type` header (any case) is already present, the sent headers and body SHALL be unmodified by this rule.

**Validates: Requirements 2.4, 2.5**

### Property 9: Token resolution substitutes exactly the token span, for every token source

For all strings composed of literal text interspersed with zero or more `{{data.<path>}}`, `{{ctx.<key>}}`, or `{{<paramName>}}` tokens, where every referenced path/key/param exists in the corresponding store, resolving the string SHALL replace each token with the string form of its stored value and SHALL leave every other character of the string unchanged.

**Validates: Requirements 3.1, 3.2, 3.3**

### Property 10: Nested JSON body resolution only transforms string leaves

For all JSON-serializable values (objects and arrays nested to any depth, with string, number, boolean, and null leaves), resolving tokens in that value SHALL replace tokens only within string leaves, SHALL leave number/boolean/null leaves unchanged, and SHALL leave every object key unchanged.

**Validates: Requirements 3.4**

### Property 11: An unresolvable token fails the step before sending, with a source-identifying message

For all `{{ctx.<key>}}` tokens where `key` is absent from the Context_Store, for all `{{data.<path>}}` tokens where `path` is absent from the Data_Store, and for all `{{<paramName>}}` tokens where the task has no value for `paramName`, resolving the step SHALL fail without sending or dispatching the request, and the reported error SHALL contain the referenced key, path, or parameter name respectively (and, for the ctx case, SHALL equal `Context key "<key>" has not been saved yet`).

**Validates: Requirements 3.5, 3.6, 3.7**

### Property 12: Default success range is exactly 200–299 when no Expected_Status is declared

For all integer HTTP status codes from 100 to 599, when no `.status(...)` was declared, the step SHALL be marked passed if and only if the code is between 200 and 299 inclusive.

**Validates: Requirements 4.1**

### Property 13: An explicit Expected_Status fully determines the outcome

For all integer HTTP status codes and all valid `.status(...)` declarations (exact code, class pattern, inclusive range, or list of codes/class patterns), the step SHALL be marked passed if and only if the status matches the declared Expected_Status, independent of whether the code falls in 200–299.

**Validates: Requirements 4.2**

### Property 14: `.status(...)` acceptance is exactly the valid-shape, in-range domain

For all `.status(s)` arguments that are a single integer in 100–599, a class pattern string (`1xx`–`5xx`), an inclusive range object with `min <= max` (both in 100–599), or a list of 1 to 20 such integers/class patterns (all in 100–599), the Compiler SHALL accept the step. For all other shapes — out-of-range codes, malformed ranges (`min > max`), empty lists, or lists longer than 20 — the Compiler SHALL reject the step with an error identifying the invalid value, and SHALL NOT emit a step.

**Validates: Requirements 4.3, 4.4**

### Property 15: A status mismatch failure message names the actual and expected outcome

For all received status codes and status texts that do not match the declared (or defaulted) Expected_Status, the failure message SHALL contain the received status code, the received status text, and a description of the expected status, and the step SHALL retain the received response.

**Validates: Requirements 4.5**

### Property 16: Network failures and timeouts are reported distinctly and omit a status

For all underlying network error messages, a Network_Failure SHALL fail the step with a message that identifies a network error and contains the underlying message, and no status code SHALL be recorded. For all configured timeout durations, a timeout SHALL fail the step with a message stating that exact duration in milliseconds, and no status code SHALL be recorded.

**Validates: Requirements 4.6, 4.7**

### Property 17: The effective Request_Timeout equals the declared timeout, or 30000 when undeclared

For all valid declared timeouts (1–600000 ms), the Request_Timeout applied to the request SHALL equal the declared value. When no timeout is declared, the Request_Timeout SHALL equal 30000 ms.

**Validates: Requirements 4.8, 4.9**

### Property 18: `save(key)` stores the exact body string; `saveStatus(key)` stores the exact decimal status

For all response body strings, `.save(key)` without a JSON path SHALL store that exact string under `key` in the Context_Store, overwriting any prior value for `key`. For all integer status codes, `.saveStatus(key)` SHALL store the decimal string form of that code under `key`, overwriting any prior value for `key`.

**Validates: Requirements 5.1, 5.3, 5.10**

### Property 19: `save(key, jsonPath)` stores the correctly-typed string form of the value at that path

For all JSON documents and all paths that resolve to a value within them, `.save(key, jsonPath)` SHALL store under `key` the value unchanged if it is a string, or its JSON text otherwise (number, boolean, object, array, or null).

**Validates: Requirements 5.2**

### Property 20: A save failure (invalid JSON or missing path) always leaves the Context_Store entry untouched

For all non-JSON-parsable response bodies, and for all valid JSON documents where the declared path does not resolve, `.save(key, jsonPath)` SHALL fail the step with a message (containing the path, for the missing-path case) and SHALL leave any existing Context_Store entry for `key` exactly as it was before the step ran.

**Validates: Requirements 5.4, 5.5**

### Property 21: Saved values longer than the cap are truncated to exactly the cap length

For all values selected for saving, if the value is longer than 1,048,576 characters, the Background_Worker SHALL store only the first 1,048,576 characters and SHALL record a Run_Log entry stating the value was truncated; if the value is 1,048,576 characters or fewer, it SHALL be stored in full with no truncation entry.

**Validates: Requirements 5.8**

### Property 22: Every completed `apiCall` step emits exactly one `LOG` message carrying the full required field set

For all completed `apiCall` steps, in either Execution_Context and regardless of outcome, exactly one `LOG` message SHALL be emitted, and it SHALL contain the action, method, resolved URL, Execution_Context, resolved header names with display values, and the pass/fail outcome.

**Validates: Requirements 6.1**

### Property 23: Status text is preserved verbatim, including empty

For all (status code, status text) pairs where a response was received, the `LOG` message SHALL include the status code and SHALL include the status text exactly as received, using an empty string when the response supplied none (never omitting the field or substituting a placeholder).

**Validates: Requirements 6.2**

### Property 24: Failure-path `LOG` messages cap the error message and omit the status

For all error message strings (of any length), a Network_Failure or timeout `LOG` message SHALL include an error string of at most 500 characters describing the cause, SHALL omit the status code, SHALL mark the outcome as fail, and SHALL still be emitted exactly once.

**Validates: Requirements 6.4**

### Property 25: `STEP_PLAN` previews the method and URL template unresolved

For all declared methods and URL templates (including ones containing `{{data.*}}`/`{{ctx.*}}`/parameter tokens), the `STEP_PLAN` entry for the step SHALL carry the method and the URL exactly as declared, with no token substituted.

**Validates: Requirements 6.6**

### Property 26: Displayed response body truncates at exactly 10,000 characters with a correct flag

For all response body strings, when the body is included in a `LOG` message, bodies longer than 10,000 characters SHALL be truncated to exactly the first 10,000 characters with the truncation flag set to true; bodies of 10,000 characters or fewer SHALL be included in full with the truncation flag set to false.

**Validates: Requirements 6.9**

### Property 27: Masking applies identically across `LOG`, `STEP_STARTING`, and the persisted run record, and is case-insensitive for header names

For all header maps containing any Sensitive_Header name (including any casing variant of the fixed list or of a declared `.secret(...)` name), the value of every Sensitive_Header SHALL be replaced with the Masked_Value in the `LOG` message, in the `STEP_STARTING` message, and in the persisted run record, while every non-sensitive header is left unchanged in all three.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5**

### Property 28: Secret-named JSON body fields are masked at any nesting depth, exact-case only

For all JSON body structures with fields at any nesting depth (including inside arrays) whose name exactly matches (case-sensitively) a declared `.secret(...)` name, the displayed value of every such field SHALL be replaced with the Masked_Value in the `LOG` message, while fields whose name differs only by case, or does not match any secret name, SHALL be left unchanged.

**Validates: Requirements 7.6**

### Property 29: Masking never reaches the outgoing request

For all steps declaring Sensitive_Header names or `.secret(...)` names, the method, URL, headers, and body actually sent to `fetch` (in either Execution_Context) SHALL contain the real, unmasked values, even though the `LOG`, `STEP_STARTING`, and persisted record show the Masked_Value.

**Validates: Requirements 7.9**

### Property 30: Every occurrence of a known secret value in a failure message is masked

For all failure error strings containing one or more occurrences of a resolved Sensitive_Header or secret-field value, every occurrence SHALL be replaced with the Masked_Value in the reported error, and the step SHALL still be reported as failed.

**Validates: Requirements 7.8**

### Property 31: Empty or absent sensitive values are omitted, not masked

For all Sensitive_Header or secret-field values that are empty or absent in the request, that header or field SHALL NOT appear at all (neither real nor masked) in the `LOG` message, the `STEP_STARTING` message, or the persisted run record.

**Validates: Requirements 7.11**

### Property 32: Compile → print → compile is a no-op on the compiled step

For all valid `apiCall` step declarations — including every combination of `.inPage()`, `.secret(...)`, `.save(...)`, and `.saveStatus(...)` — compiling the step, printing the result to DSL source, and compiling that printed source SHALL produce a compiled step deeply equal to the original (same field names, same values, same array/object contents).

**Validates: Requirements 8.1, 8.2, 8.3**

### Property 33: The worker rejects a step with a missing/empty method or URL, naming each missing field

For all `apiCall` step objects where `method` and/or `url` is absent or an empty string, the Background_Worker SHALL fail the step without sending a request, and the reported error SHALL name exactly the missing field(s) (`method`, `url`, or both).

**Validates: Requirements 8.4**

### Property 34: The worker rejects any method outside the five accepted values, echoing the received value

For all strings not exactly equal to one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, when received at execution time as a step's `method`, the Background_Worker SHALL fail the step without sending a request, and the reported error SHALL contain the received method value.

**Validates: Requirements 8.5**

### Property 35: The printer rejects any input that is not a valid compiled `apiCall` step

For all objects that either lack `action: 'apiCall'` or lack a non-empty `method` or `url`, the printer SHALL return an error identifying the invalid input and SHALL NOT return DSL source text.

**Validates: Requirements 8.6**

### Property 36: VS Code diagnostics exactly mirror the compiler's own validation errors

For all `apiCall` steps with an invalid method, a missing/empty URL, a body on GET, an invalid timeout, or an invalid `.status(...)` argument, the VS Code extension SHALL report a diagnostic with the same severity and the same meaning as the corresponding Compiler error. For all `apiCall` steps with none of these five error conditions, the VS Code extension SHALL report zero `ApiCall` diagnostics.

**Validates: Requirements 9.2, 9.3, 9.4, 9.5, 9.6**

## Property Reflection

Applying the redundancy check before finalizing:

- Properties 1 and 6's "pageContext defaults to false / `.inPage()` sets it true" is a single boolean field already covered by Property 1's general field-preservation statement; Property 6 is kept separate because it asserts *runtime dispatch behavior* (zero vs. one message), not just the compiled field, so it is not redundant — it validates a different layer.
- Properties 2 (method round-trip) and 4 (GET+body rejection) both touch `method`, but test disjoint input domains (valid method acceptance vs. a cross-field rejection rule) — kept separate.
- Properties 9 (literal token substitution) and 10 (nested JSON structural substitution) could look related, but 9 is about string-level splicing and 10 is about recursive structural traversal over typed leaves; merging them would hide the structural-recursion bug class (e.g., forgetting to recurse into arrays) that 10 exists to catch. Kept separate.
- Properties 11 (3 token-failure sources: ctx/data/param) are already merged into one property parametrized over the three sources, rather than three near-identical properties — this was done during formulation, not left as redundant duplicates.
- Properties 18 (save/saveStatus identity + overwrite) merge what the prework listed as three near-identical identity/overwrite properties (5.1, 5.3, 5.10) into one, since "stores exactly X" and "overwrites prior value" are two clauses of the same invariant for both save forms.
- Properties 27–31 (masking) are kept as five distinct properties rather than one giant one because each asserts a materially different invariant (which sinks / which header-name forms / nested-body masking / never-leaks-to-the-wire / substring-replace-in-errors / omission-vs-masking) — collapsing them would make a single failing property report ambiguous as to which masking rule broke.
- Property 32 (full print round trip) subsumes the narrower "JSON.stringify round trip" (original prework item 8.1) since compiling always produces a JSON-serializable object as a side effect of the existing emitter; no separate property is written for that subset.

## Error Handling

| Failure | Where detected | Behavior |
|---|---|---|
| Invalid method / missing URL / body-on-GET / bad timeout / bad `.status()` / empty save key / dual body | Compile time (`parser.js`) | Compile error; step not emitted; message identifies the problem (mirrors `AssertRequest`/`SaveText` error style) |
| Printer given a non-`apiCall` or incomplete step | `printer.js` | Returns `{ ok: false, error }`; no source emitted |
| Runtime step missing/invalid method or URL (defensive — should not occur from a valid compile) | `background.js`, start of `handleApiCallStep` | Fail step without sending; error names the missing/invalid field(s) |
| `{{ctx.*}}` / `{{data.*}}` / `{{param}}` unresolved | `background.js`, `resolveApiCallStep` | Fail step before sending/dispatching; source-identifying message |
| Content_Script unreachable (Page_Context) | `background.js`, via `sendMessageToLockedTab`'s existing tolerant-retry/give-up path | Fail step without sending; reports "page context is unavailable" |
| Network failure (DNS, connection refused, abort) | `fetch` rejection, both contexts | Fail step; message identifies a network error + underlying message; no status recorded |
| CORS rejection / blocked request (Page_Context) | `fetch` rejection in the content script | Treated as Network_Failure; message mentions CORS/blocked request |
| Timeout | `AbortController` fired by a timer | Fail step; message states the configured duration; request aborted |
| Status mismatch | `evaluateApiCallStatus` after a response is received | Fail step; message includes received code/text + expected description; response retained |
| Invalid JSON for `.save(key, jsonPath)` | `background.js`, `saveApiCallResult` | Fail step; message states body is not valid JSON; Context_Store entry for `key` unchanged |
| Missing JSON path for `.save(key, jsonPath)` | `background.js`, `saveApiCallResult` | Fail step; message contains the path; Context_Store entry for `key` unchanged |
| Run persistence failure | Existing `finishRun` persistence path | Unchanged — existing `RUN_PERSIST_FAILED` handling applies; no `ApiCall`-specific change |

All failure paths funnel into the existing shared failed-step handling (`awaitingAction` retry/skip, or the halt sequence) — no new failure-recovery behavior is introduced, consistent with the stated non-goal around teardown/cleanup.

## Testing Strategy

**PBT is appropriate for this feature.** The core logic — compiling a fluent chain into a step descriptor, resolving tokens, matching HTTP status against a declared criterion, masking sensitive values, saving response data, and printing/round-tripping DSL source — is pure, input/output-shaped logic operating over a large input space (arbitrary header maps, arbitrary JSON bodies, arbitrary status codes, arbitrary token combinations). This is exactly the parser/serializer/business-logic profile PBT targets.

**Library**: `fast-check`, already a devDependency of `packages/compiler` and `packages/extension` (used by their existing `*.property.test.js` files) — no new dependency.

**Configuration**: every property test runs a minimum of 100 iterations (`fc.assert(fc.property(...), { numRuns: 100 })` or the project's existing equivalent default), and is tagged in a comment immediately above the test:

```js
// Feature: api-call-action, Property 9: Token resolution substitutes exactly the token span, for every token source
```

**Where property tests live** (matching existing file placement conventions):
- `packages/compiler/src/parser.test.js` (or a new `apiCall-parser.property.test.js` alongside it) — Properties 1–5, 14, 32, 35, 36's compiler half.
- `packages/compiler/src/printer.test.js` (new, alongside new `printer.js`) — Property 32, 35.
- `packages/extension/src/background.property.test.js` (existing file) — Properties 6–13, 15–31, 33, 34.
- `packages/vscode-extension/src/server/diagnostics/*.test.ts` — Property 36's VS Code half, following the existing `diagnosticMapper` unit-test style.

**Unit / example / edge-case tests** (not property tests), covering what the prework classified as non-property-testable or narrowly-scoped:
- Default method is GET when `.method()` omitted (1.3).
- URL argument accepted as a plain string and as a template-literal-with-tokens (1.8).
- Empty URL vs. missing URL vs. both jsonBody+rawBody declared (1.10, 1.13).
- Empty `.save('')` / `.saveStatus('')` key (1.14).
- Pause-before-send and stop-while-in-flight/paused behavior (2.6–2.8) — exercised as integration tests against the existing `pauseRun`/`stopRun`/`continueRun` primitives, since these are timing/sequencing guarantees of already-tested shared machinery, not new per-input logic.
- No new permission required — asserted once against `base-manifest.js`/`build.js` output (2.9).
- Speed delay applied before send — asserted once that `apiCall` goes through `applySpeedDelay` like other steps (2.10).
- CORS/blocked-request message content and Content_Script-unreachable message content — one or two representative fetch-rejection shapes (2.12, 2.13).
- Elapsed-time field is a whole number within `[0, timeout]` — one test with a fake timer (6.3).
- `saveStatus` is written before the step is marked failed on a status mismatch — one ordering-focused test (5.7).
- Save key equal to a secret name: stored value is real, logged value is masked — one targeted interaction test (7.10).
- Up to 20 redirects followed / >20 redirects aborted — left to the browser's native `fetch` redirect handling; not unit-tested beyond a smoke-level integration check, consistent with the stated non-goal of not re-implementing redirect counting.
- Documentation presence in the playground docs page, README, and `tomation-ai.md`, and the two playground example tests (`.save()` chaining into a later step; `.inPage()` usage) compiling without errors (9.1, 9.7, 9.8) — verified by authoring the content and running `tomation compile` once, not by generated-input tests.

This mirrors the existing split in the codebase: `background.property.test.js` already carries the project's property tests for runtime logic, `*.test.js` files carry the example/edge-case tests, and `AssertRequest`'s own test files are the direct template for `ApiCall`'s.

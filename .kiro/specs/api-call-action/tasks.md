# Implementation Plan: ApiCall Action

## Overview

Implementation is in JavaScript (and TypeScript for the panel and VS Code extension), matching the existing packages. Work proceeds bottom-up: DSL builder, compiler (parser, validator, printer), shared pure helpers, background worker and content script, panel, VS Code diagnostics, then docs and playground examples. Each step builds on the previous one, and the background worker branch wires everything together.

## Tasks

- [x] 1. DSL builder
  - [x] 1.1 Add the `ApiCall(url)` fluent builder to `packages/dsl/index.js` and its types to `packages/dsl/index.d.ts`
    - Chain methods: `.method`, `.headers`, `.jsonBody`, `.rawBody`, `.status`, `.timeout`, `.secret`, `.save`, `.saveStatus`, `.inPage`
    - Defaults: `method: 'GET'`, `pageContext: false`; the builder is the step descriptor, as `AssertRequest` is
    - Export `ApiCall` alongside the existing actions
    - _Requirements: 1.1, 1.3, 1.7, 1.8_

- [x] 2. Compiler: parser, validator and printer
  - [x] 2.1 Implement `extractApiCallStep` in `packages/compiler/src/parser.js`
    - Walk the call chain like `extractAssertRequestStep` and call it from `extractStep` before the task-call fallback
    - Emit `{ action, method, url, pageContext }` plus only the declared optional fields (`headers`, `jsonBody`, `rawBody`, `status`, `timeoutMs`, `secretNames`, `saveKey`, `saveJsonPath`, `saveStatusKey`)
    - Compile errors (step not emitted): invalid method (case-sensitive; names it and lists accepted methods), missing or empty URL, body on GET, timeout not an integer in 1 to 600000, both `jsonBody` and `rawBody`, empty `.save`/`.saveStatus` key, invalid `.status(...)`
    - Extend the `AssertRequest` status parsing with the list form (1 to 20 entries, integer 100 to 599 or `Nxx`), producing `{ kind: 'list', items }`
    - Make sure the step compiles identically inside tasks, conditional blocks and automations
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 1.12, 1.13, 1.14, 4.3, 4.4_

  - [x] 2.2 Register `apiCall` in `KNOWN_ACTIONS` in `packages/compiler/src/validator.js`
    - Confirm the flattener and emitter pass the step through unchanged
    - _Requirements: 1.5, 1.6, 8.1_

  - [ ]* 2.3 Write property tests for the parser
    - **Property 1: Compiled step preserves exactly the declared fields**
    - **Property 2: Accepted HTTP methods round-trip exactly**
    - **Property 3: Timeout acceptance is exactly the 1–600000 integer range**
    - **Property 4: A body on a GET request is always rejected**
    - **Property 5: Embedding location does not change the compiled step shape**
    - **Property 14: `.status(...)` acceptance is exactly the valid-shape, in-range domain**
    - Add example tests for the default GET method, template-literal URLs, empty or missing URL, dual body, and empty save keys
    - **Validates: Requirements 1.1–1.14, 4.3, 4.4**

  - [x] 2.4 Create `packages/compiler/src/printer.js` with `printApiCallStep`
    - Print the fluent form, one chained method per present field, using `JSON.stringify` for literals
    - Return `{ ok: false, error }` when the input is not an `apiCall` step or lacks `method` or `url`
    - Add a `printStatusArg` helper for the exact, class, range and list status forms
    - _Requirements: 8.2, 8.6_

  - [ ]* 2.5 Write property tests for the printer
    - **Property 32: Compile → print → compile is a no-op on the compiled step**
    - **Property 35: The printer rejects any input that is not a valid compiled `apiCall` step**
    - **Validates: Requirements 8.1, 8.2, 8.3, 8.6**

- [ ] 3. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 4. Shared pure helpers
  - [x] 4.1 Add pure helpers to `packages/extension/src/networkCapture.js`
    - Extend the status-criterion matcher with the `list` kind and expose `evaluateApiCallStatus(status, expected)` (default 200 to 299 when `expected` is undefined)
    - Add `maskApiCallValue` and `maskApiCallBody` (case-insensitive header names, case-sensitive exact body field names at any depth, `***` Masked_Value, empty values omitted), plus a helper that replaces every occurrence of known secret values in an error string
    - Sensitive_Header defaults: `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, `X-Auth-Token`, plus the step's `secretNames`
    - Add truncation helpers for the 10,000-char display body and the 1,048,576-char saved value
    - Export them the same way as the existing helpers so `background.js` can reach them
    - _Requirements: 4.1, 4.2, 4.3, 5.8, 6.9, 7.1, 7.4, 7.5, 7.6, 7.8, 7.11_

  - [ ]* 4.2 Write property tests for the helpers
    - **Property 12: Default success range is exactly 200–299 when no Expected_Status is declared**
    - **Property 13: An explicit Expected_Status fully determines the outcome**
    - **Property 26: Displayed response body truncates at exactly 10,000 characters with a correct flag**
    - **Property 27: Masking applies identically across sinks and is case-insensitive for header names** (helper level)
    - **Property 28: Secret-named JSON body fields are masked at any nesting depth, exact-case only**
    - **Property 30: Every occurrence of a known secret value in a failure message is masked**
    - **Property 31: Empty or absent sensitive values are omitted, not masked**
    - **Validates: Requirements 4.1, 4.2, 6.9, 7.1, 7.4, 7.5, 7.6, 7.8, 7.11**

- [x] 5. Background worker and content script
  - [x] 5.1 Implement `resolveApiCallStep` in `packages/extension/src/background.js`
    - Resolve the URL, each header value and every string leaf of `jsonBody`/`rawBody` recursively; leave non-string leaves and object keys unchanged
    - Fail before sending with `Context key "<key>" has not been saved yet`, or a message containing the unknown data path or parameter name
    - Reuse `resolveValue` with signals for the unknown data path and unknown parameter
    - Validate method and URL presence defensively (names each missing field, echoes an invalid method)
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 8.4, 8.5_

  - [ ]* 5.2 Write property tests for token resolution and defensive validation
    - **Property 9: Token resolution substitutes exactly the token span, for every token source**
    - **Property 10: Nested JSON body resolution only transforms string leaves**
    - **Property 11: An unresolvable token fails the step before sending, with a source-identifying message**
    - **Property 33: The worker rejects a step with a missing/empty method or URL, naming each missing field**
    - **Property 34: The worker rejects any method outside the five accepted values, echoing the received value**
    - **Validates: Requirements 3.1–3.7, 8.4, 8.5**

  - [x] 5.3 Add the `apiCall` branch and `performPageFetch` to `packages/extension/src/runtime.js`
    - Handle `EXECUTE_STEP` with action `apiCall` in the no-element branch (do not add it to `ACTIONS_NEEDING_ELEMENT`)
    - Fetch in the page, apply the Content-Type rule for `jsonBody`, honor the timeout and an abort instruction, and reply with `STEP_RESULT { ok, status, statusText, responseBody, error }`
    - Report CORS or blocked-request failures as a network failure whose message mentions CORS or a blocked request
    - _Requirements: 2.2, 2.4, 2.5, 2.7, 2.12, 2.14_

  - [x] 5.4 Implement request sending, outcome evaluation and result saving in `background.js`
    - `sendApiCallFromBackground`: `fetch` with `credentials: 'include'`, `AbortController` bound to the timeout (default 30000) and to stop requests; the `jsonBody` Content-Type rule; redirects left to native fetch
    - `dispatchApiCallToPage`: send the resolved step through `sendMessageToLockedTab`; fail with "page context is unavailable" when unreachable
    - Evaluate outcome: status match (default and explicit), network-failure message, timeout message with duration, mismatch message with received code, status text and expected description, response retained
    - `saveApiCallResult`: `save(key)`, `save(key, jsonPath)` (string unchanged, other values as JSON text), `saveStatus(key)`, invalid-JSON and missing-path failures that leave the store unchanged, 1,048,576-char truncation with a Run_Log entry, overwrite of existing keys, and `saveStatus` written before a mismatch failure
    - Store real values in the Context_Store even when the key equals a Secret_Name
    - _Requirements: 2.1, 2.2, 2.4, 2.5, 2.11, 2.12, 2.13, 2.14, 4.1, 4.2, 4.5, 4.6, 4.7, 4.8, 4.9, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 7.9, 7.10_

  - [x] 5.5 Wire `handleApiCallStep` into `runStepLoop` and build the messages in `background.js`
    - Add the `apiCall` branch with the other non-DOM actions: apply the speed delay, emit exactly one masked `STEP_STARTING` (index, action, method, resolved URL, Execution_Context), then resolve, send or dispatch, evaluate, save and log
    - Honor pause (do not send while paused; send within 1000 ms of continue) and stop (abort in flight, or never send while paused, finish with status stopped); for the Page_Context, tell the Content_Script to abort
    - Emit exactly one `LOG` per step with action, method, resolved URL, context, masked headers, outcome, status code and text (empty string if none), whole-ms elapsed time, error (at most 500 chars, masked, no status on network failure or timeout), saved key and value, and truncated body with its flag
    - Include method and the unresolved URL template in `STEP_PLAN`; include saved keys in the `CONTEXT_STATE` reply
    - Apply masking in `buildRunResultsRecord` for persisted data
    - Reuse the existing retry/skip/halt handling on failure
    - _Requirements: 2.3, 2.6, 2.7, 2.8, 2.9, 2.10, 2.11, 4.10, 5.9, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.9, 7.1, 7.2, 7.3, 7.7, 7.8, 7.10, 7.11_

  - [ ]* 5.6 Write property tests for sending, outcomes and saving
    - **Property 6: Background_Context never dispatches to the Content_Script; Page_Context always does, exactly once**
    - **Property 8: The sent request matches the resolved step except for the documented Content-Type rule**
    - **Property 15: A status mismatch failure message names the actual and expected outcome**
    - **Property 16: Network failures and timeouts are reported distinctly and omit a status**
    - **Property 17: The effective Request_Timeout equals the declared timeout, or 30000 when undeclared**
    - **Property 18: `save(key)` stores the exact body string; `saveStatus(key)` stores the exact decimal status**
    - **Property 19: `save(key, jsonPath)` stores the correctly-typed string form of the value at that path**
    - **Property 20: A save failure always leaves the Context_Store entry untouched**
    - **Property 21: Saved values longer than the cap are truncated to exactly the cap length**
    - **Property 29: Masking never reaches the outgoing request**
    - **Validates: Requirements 2.1, 2.2, 2.4, 2.5, 4.5–4.9, 5.1–5.5, 5.8, 5.10, 7.9**

  - [ ]* 5.7 Write property tests for messages and masking in the loop
    - **Property 7: Exactly one `STEP_STARTING` message precedes the request, in both contexts**
    - **Property 22: Every completed `apiCall` step emits exactly one `LOG` message carrying the full required field set**
    - **Property 23: Status text is preserved verbatim, including empty**
    - **Property 24: Failure-path `LOG` messages cap the error message and omit the status**
    - **Property 25: `STEP_PLAN` previews the method and URL template unresolved**
    - **Property 27: Masking applies identically across `LOG`, `STEP_STARTING`, and the persisted run record** (end to end)
    - **Validates: Requirements 2.3, 6.1, 6.2, 6.4, 6.6, 7.1, 7.2, 7.3**

  - [ ]* 5.8 Write unit and edge-case tests for the worker
    - Pause before send, stop while paused or in flight, speed delay applied, no new manifest permission
    - CORS and blocked-request message, Content_Script unreachable message, elapsed time is a whole number within `[0, timeout]`
    - `saveStatus` stored before a mismatch failure, save key equal to a secret name (real value stored, masked value logged)
    - Smoke check that redirects are followed by native fetch
    - _Requirements: 2.6, 2.7, 2.8, 2.9, 2.10, 2.12, 2.13, 5.7, 6.3, 7.10_

- [ ] 6. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 7. Panel rendering
  - [x] 7.1 Extend panel types and store in `packages/extension/panel-vue`
    - Add `apiCall` fields (`httpMethod`, `httpUrl`, `pageContext`, `statusCode`, `statusText`, `elapsedMs`, `headers`, `bodyPreview`, `bodyTruncated`, `contextKey`, `savedValue`) to `types/messages.ts` and `types/store.ts`
    - Copy them through `setStepPlan` and `setStepStatus` in `store/index.ts`, following the `matcher`/`expectation` pattern
    - _Requirements: 6.6, 6.7_

  - [x] 7.2 Add the `isApiCall` branch to `LogEntry.vue`
    - Render `METHOD "url" → 200 OK` or `METHOD "url" → <error>`, reusing the `.ar-method`/`.ar-url` classes
    - Nest the row under its task and conditional parents using the existing task path and depth fields
    - _Requirements: 6.7, 6.8_

  - [ ]* 7.3 Write panel tests
    - Store copies the new fields; `LogEntry` renders the success and error forms and the correct nesting depth
    - _Requirements: 6.6, 6.7, 6.8_

- [x] 8. VS Code diagnostics
  - [x] 8.1 Add `ApiCall` diagnostics in `packages/vscode-extension/src/server`
    - Report, with the same severity and meaning as the compiler errors: invalid method, missing or empty URL, body on GET, invalid timeout, invalid `.status(...)`
    - Report nothing for valid steps
    - _Requirements: 9.2, 9.3, 9.4, 9.5, 9.6_

  - [ ]* 8.2 Write tests for the diagnostics
    - **Property 36: VS Code diagnostics exactly mirror the compiler's own validation errors**
    - **Validates: Requirements 9.2, 9.3, 9.4, 9.5, 9.6**

- [x] 9. Documentation and playground examples
  - [x] 9.1 Document `ApiCall` in the playground `docs.html`, `README.md` and `tomation-ai.md`
    - In each: fluent form, every argument and chained method with type and required or optional, Background_Context vs Page_Context, page-context requests visible to `AssertRequest`, success and failure rules, secret masking and the outputs it covers
    - _Requirements: 9.1_

  - [x] 9.2 Add playground example tests under `examples/playground-tests`
    - One test using `ApiCall(...).save(...)` followed by a later step that references `{{ctx.*}}`
    - One test using `.inPage()`
    - Both must compile without errors (verify with `tomation compile`)
    - _Requirements: 9.7, 9.8_

- [ ] 10. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP.
- Known gap: Requirements 4.11 and 4.12 (follow at most 20 redirects, fail with a redirect-limit message beyond that) are not implemented. Per the design, redirects are left to native `fetch`, which has its own limit and a different error. No task adds redirect counting. If exact 20-redirect behavior is needed, the design needs a revision to use `redirect: 'manual'` and a custom loop.
- Each task references specific requirements for traceability.
- Property tests use `fast-check` with at least 100 runs and a comment tag `// Feature: api-call-action, Property N: ...`.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "4.1", "5.3"] },
    { "id": 1, "tasks": ["2.1", "4.2", "5.1", "7.1"] },
    { "id": 2, "tasks": ["2.2", "2.4", "5.4", "7.2", "8.1"] },
    { "id": 3, "tasks": ["2.3", "2.5", "5.2", "5.5", "7.3", "8.2", "9.1", "9.2"] },
    { "id": 4, "tasks": ["5.6", "5.8"] },
    { "id": 5, "tasks": ["5.7"] }
  ]
}
```

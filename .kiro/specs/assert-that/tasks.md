# Implementation Plan: AssertThat Action

## Overview

Implementation is in JavaScript (and TypeScript for the panel and VS Code extension), matching the existing packages. Work proceeds bottom-up: DSL stub, compiler (parser, validator, printer addition), background worker branch, panel, VS Code diagnostics, then docs and playground example updates. Each step builds on the previous one, and the background worker branch wires everything together. `AssertThat` is simpler than `ApiCall` — no HTTP, no masking, no page context — so the total scope is proportionally smaller.

## Tasks

- [x] 1. DSL stub
  - [x] 1.1 Add the `AssertThat(actual)` stub to `packages/dsl/index.js` and its types to `packages/dsl/index.d.ts`
    - Export `AssertThat` function that returns an object with `isEqual(expected)` method; the method returns the final `{ __step: true, action: 'assertThat', actual, expected }` descriptor
    - Add `AssertThatBuilder` interface with `.isEqual(expected: string): any` to `index.d.ts`
    - Add `AssertThat(actual: string): AssertThatBuilder` function declaration to `index.d.ts`
    - Add `{ action: "assertThat"; actual: string; expected: string }` member to the `Step` discriminated union in `index.d.ts`
    - _Requirements: 6.1, 6.2, 6.3, 6.4_

- [x] 2. Compiler: parser, validator, and printer addition
  - [x] 2.1 Implement `extractAssertThatStep` in `packages/compiler/src/parser.js`
    - Walk the two-call chain `AssertThat(actual).isEqual(expected)`: outer `CallExpression` with `.isEqual` property, inner `CallExpression` with `Identifier` callee `AssertThat`
    - Return `undefined` when the expression is not an `AssertThat` chain; return `null` (compile error recorded) when the chain is recognized but invalid
    - Call it from `extractStep` in the same position as `extractApiCallStep`
    - Compile errors (step not emitted): missing `.isEqual(...)` chain, non-string `actual` or `expected`, empty `actual` or `expected`
    - Emit `{ action: 'assertThat', actual, expected }` on success — no optional fields
    - Confirm the step compiles identically inside tasks, conditional blocks, and automations
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_

  - [x] 2.2 Register `assertThat` in `KNOWN_ACTIONS` in `packages/compiler/src/validator.js`
    - Add `assertThat: true` to the `KNOWN_ACTIONS` map
    - Confirm the flattener and emitter pass the step through unchanged
    - _Requirements: 1.2, 5.1_

  - [ ]* 2.3 Write property tests for the parser
    - **Property 1: Compiled step has exactly the three required fields**
    - **Property 2: Missing `.isEqual` always produces a compile error**
    - **Property 3: Non-string arguments always produce a compile error**
    - **Property 4: Embedding location does not change the compiled step shape**
    - Add example tests for empty `actual`, empty `expected`, and both empty
    - **Validates: Requirements 1.1–1.6**

  - [x] 2.4 Add `printAssertThatStep` to `packages/compiler/src/printer.js`
    - Output `AssertThat(actual).isEqual(expected)` using `JSON.stringify` for each string argument
    - Return `{ ok: false, error }` when the input lacks `action: 'assertThat'`, or has a missing/empty `actual` or `expected`
    - Export `printAssertThatStep` alongside the existing `printApiCallStep`
    - _Requirements: 5.2, 5.3_

  - [ ]* 2.5 Write property tests for the printer
    - **Property 12: Compile → print → compile round-trip is a no-op on the compiled step**
    - **Property 13: The printer rejects any input that is not a valid compiled `assertThat` step**
    - **Validates: Requirements 5.2, 5.3**

- [ ] 3. Checkpoint — Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 4. Background worker branch
  - [x] 4.1 Add the `assertThat` branch and `handleAssertThatStep` to `packages/extension/src/background.js`
    - Add `if (step.action === 'assertThat')` branch in `runStepLoop` alongside the other non-DOM branches (`apiCall`, `navigate`, `wait`, `manual`)
    - Emit exactly one `STEP_STARTING` message (index, action) before any resolution or comparison
    - Defensive guard: if `step.actual` or `step.expected` is missing or empty, fail immediately with a message naming each missing field — no comparison performed
    - Resolve `step.actual` with `resolveValue(step.actual, params, runState.contextStore, true)` and `step.expected` with `resolveValue(step.expected, params, runState.contextStore, true)`
    - On a `{ __ctxError }` signal, fail with error `Context key "<key>" has not been saved yet`; on `{ __dataError }` or `{ __paramError }`, fail with an error containing the path or parameter name
    - Compare resolved values with exact string equality (`===`); no trimming, no coercion
    - On pass: emit `LOG` with action, `resolvedActual`, `resolvedExpected`, `ok: true`; advance the step index
    - On fail: emit `LOG` with action, `resolvedActual`, `resolvedExpected`, `ok: false`, and error `AssertThat failed: actual "<resolvedActual>" does not equal expected "<resolvedExpected>"`; enter the existing retry/skip/halt path
    - Include `actual` and `expected` (unresolved) in the `STEP_PLAN` entry
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 4.1, 4.4, 5.4_

  - [ ]* 4.2 Write property tests for the worker
    - **Property 5: Token resolution substitutes every token span in both actual and expected**
    - **Property 6: Exact equality determines the outcome for all string pairs**
    - **Property 7: A failing step's error message contains both resolved values**
    - **Property 8: An unresolvable token fails the step before comparison, with a source-identifying message**
    - **Property 9: Exactly one `STEP_STARTING` message is emitted before the comparison**
    - **Property 10: Exactly one `LOG` message is emitted after the step completes, containing the required fields**
    - **Property 11: `STEP_PLAN` carries the unresolved actual and expected values**
    - **Property 14: The worker rejects a step with a missing or empty field, naming each missing field**
    - **Validates: Requirements 2.1–2.5, 3.1–3.6, 4.1, 4.4, 5.4**

  - [ ]* 4.3 Write unit and edge-case tests for the worker
    - Pause before comparison (run is paused; comparison does not happen until after `continueRun`)
    - Stop before comparison (stop is requested; step is skipped; run finishes with status stopped)
    - _Requirements: 2.6, 2.7_

- [ ] 5. Checkpoint — Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 6. Panel rendering
  - [ ] 6.1 Extend panel types and store in `packages/extension/panel-vue`
    - Add `resolvedActual: string` and `resolvedExpected: string` to the `LOG`/`STEP_STARTING` message unions in `types/messages.ts` and `types/store.ts`
    - Copy the two new fields through `setStepPlan` and `setStepStatus` in `store/index.ts`, following the `matcher`/`expectation` pattern used for `assertRequest`
    - _Requirements: 4.1, 4.4_

  - [ ] 6.2 Add the `isAssertThat` branch to `LogEntry.vue`
    - Render `"<resolvedActual>" = "<resolvedExpected>"` for a passing row
    - Render the same layout with a failure colour class for a failing row, visually distinguishing the mismatch from a passing row
    - Nest the row under its task and conditional parents using the existing task path and depth fields
    - _Requirements: 4.2, 4.3, 4.5_

  - [ ]* 6.3 Write panel tests
    - Store copies `resolvedActual` and `resolvedExpected` through correctly
    - `LogEntry` renders the pass form and the fail form with the correct visual distinction
    - Correct nesting depth applied
    - _Requirements: 4.1, 4.2, 4.3, 4.5_

- [ ] 7. VS Code diagnostics
  - [ ] 7.1 Add `AssertThat` diagnostics in `packages/vscode-extension/src/server`
    - Report, with the same severity and meaning as the compiler errors: missing `.isEqual(...)` chain, non-string `actual` or `expected`, empty `actual` or `expected`
    - Report nothing (zero diagnostics) for valid `AssertThat` steps
    - _Requirements: 7.2, 7.3, 7.4_

  - [ ]* 7.2 Write tests for the diagnostics
    - **Property 15: VS Code diagnostics exactly mirror the compiler's validation errors**
    - **Validates: Requirements 7.2, 7.3, 7.4**

- [ ] 8. Documentation and playground example updates
  - [ ] 8.1 Document `AssertThat` in the playground `docs.html`, `README.md`, and `tomation-ai.md`
    - In each: fluent form `AssertThat(actual).isEqual(expected)`, description of each argument (what values are accepted, that both may be plain strings or token-containing strings), typical usage after `ApiCall.save(...)` and `.saveStatus(...)`
    - _Requirements: 7.1_

  - [ ] 8.2 Update `examples/playground-tests/tests/api-call-save.test.ts` to use `AssertThat`
    - In the `ApiCall save` test: after saving `postId`, add `AssertThat('{{ctx.postId}}').isEqual('1')` to verify the saved value
    - In the `ApiCall saveStatus` test: after saving `statusCode`, add `AssertThat('{{ctx.statusCode}}').isEqual('200')` to verify the saved status code
    - Both tests must compile without errors (verify with `tomation compile`)
    - _Requirements: 7.5_

  - [ ] 8.3 Update `examples/playground-tests/tests/api-call-in-page.test.ts` to use `AssertThat`
    - After saving `firstPostId`, add `AssertThat('{{ctx.firstPostId}}').isEqual('1')` to verify the saved value
    - The test must compile without errors (verify with `tomation compile`)
    - _Requirements: 7.5_

- [ ] 9. Final checkpoint — Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP.
- Each task references specific requirements for traceability.
- Property tests use `fast-check` with at least 100 runs and a comment tag `// Feature: assert-that, Property N: ...`.
- `AssertThat` has no optional fields — the compiled step always has exactly `{ action, actual, expected }`. This keeps the parser, printer, and worker simpler than `ApiCall`.
- The playground example test updates (tasks 8.2 and 8.3) replace the implicit "token resolves if a later step uses it" verification with an explicit `AssertThat` assertion, making the tests self-documenting.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["2.1", "2.4"] },
    { "id": 2, "tasks": ["2.2", "2.3", "2.5", "4.1", "6.1"] },
    { "id": 3, "tasks": ["4.2", "4.3", "6.2", "7.1", "8.1"] },
    { "id": 4, "tasks": ["6.3", "7.2", "8.2", "8.3"] }
  ]
}
```

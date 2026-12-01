# Design Document

## Overview

`AssertThat` adds a pure string-equality assertion to the DSL. Unlike existing assertions (`AssertExists`, `AssertHasText`), it operates on a resolved string value rather than a DOM element, making it the natural follow-up to `ApiCall.save(...)` and `.saveStatus(...)`.

```ts
AssertThat('{{ctx.postId}}').isEqual('1')
AssertThat('{{ctx.statusCode}}').isEqual('200')
AssertThat('{{ctx.token}}').isEqual('abc123')
```

It uses the same three-layer architecture as every other action:

- **`packages/dsl`** — a runtime stub and TypeScript declaration following the same pattern as `AssertExists`/`AssertHasText`.
- **`packages/compiler`** — `extractAssertThatStep` in `parser.js` (a simple two-argument chain walker), `assertThat: true` in `validator.js`, and `printAssertThatStep` added to the existing `printer.js`.
- **`packages/extension/src/background.js`** — a non-DOM branch in `runStepLoop` that resolves both string values with the existing `resolveValue`, compares with exact string equality, and emits `STEP_STARTING`/`LOG`.

`AssertThat` is significantly simpler than `ApiCall`: no HTTP, no body, no masking, no page context, no content script involvement. The compiled step has exactly three fields (`action`, `actual`, `expected`) and no optional fields.

## Architecture

```mermaid
flowchart TD
    subgraph DSL["packages/dsl"]
        A["AssertThat(actual).isEqual(expected)<br/>returns step descriptor"]
    end

    subgraph Compiler["packages/compiler"]
        B["parser.js: extractAssertThatStep<br/>(simple two-call chain walker)"]
        C["validator.js: 'assertThat' in KNOWN_ACTIONS"]
        D["printer.js: printAssertThatStep<br/>(step → DSL source)"]
    end

    subgraph BG["Background_Worker (background.js)"]
        E["runStepLoop reaches assertThat step"]
        F["resolveValue(actual, params, contextStore)"]
        G["resolveValue(expected, params, contextStore)"]
        H{"resolution ok?"}
        I["exact string comparison"]
        J{"equal?"}
        K["mark passed — emit LOG"]
        L["mark failed — emit LOG with both values"]
        M["emit STEP_STARTING before comparison"]
    end

    subgraph Panel["panel-vue"]
        N["LogEntry.vue renders resolvedActual and resolvedExpected"]
    end

    A --> B --> C
    B --> D
    E --> M --> F --> G --> H
    H -->|"ctx/data/param missing"| L
    H -->|ok| I --> J
    J -->|equal| K --> N
    J -->|not equal| L --> N
```

### No Content_Script involvement

`AssertThat` is a background-only step. Token resolution and comparison happen entirely in `background.js` using the Context_Store and Data_Store already present there. No `EXECUTE_STEP` message is sent to `runtime.js`, and `assertThat` is not added to `ACTIONS_NEEDING_ELEMENT`.

### Where `assertThat` fits in `runStepLoop`

Like `navigate`, `wait`, `manual`, and `apiCall`, `assertThat` is handled as a non-DOM step with a dedicated `if (step.action === 'assertThat')` branch placed alongside the other non-DOM branches. The branch emits `STEP_STARTING`, calls `resolveValue` for both sides, compares, emits `LOG`, and advances or halts the loop — reusing the existing retry/skip/halt machinery on failure.

## Components and Interfaces

### 1. DSL stub — `packages/dsl/index.js`, `index.d.ts`

Runtime stub in `index.js`:

```js
function AssertThat(actual) {
  return {
    __step: true,
    action: 'assertThat',
    actual: actual,
    isEqual: function(expected) {
      return { __step: true, action: 'assertThat', actual: actual, expected: expected };
    }
  };
}
```

The compiler reads the final descriptor produced by `.isEqual(expected)`. Following the pattern of `AssertExists` and `AssertHasText`, `AssertThat` is exported alongside the other action stubs.

TypeScript declarations in `index.d.ts`:

```ts
export interface AssertThatBuilder {
  isEqual(expected: string): any;
}

export declare function AssertThat(actual: string): AssertThatBuilder;
```

The `Step` discriminated union gains a new member:

```ts
| { action: "assertThat"; actual: string; expected: string }
```

### 2. Compiler parser — `packages/compiler/src/parser.js`

`extractAssertThatStep(exprNode, filePath, warnings, constBindings)` walks a two-call chain:

```
AssertThat(actual).isEqual(expected)
  ↑ CallExpression
  callee: MemberExpression { property: 'isEqual' }
    object: CallExpression { callee: Identifier 'AssertThat' }
              arguments[0]: actual string
  arguments[0]: expected string
```

The function returns `undefined` when the expression is not an `AssertThat` chain (so `extractStep` can fall through to other patterns), and returns `null` when the chain is recognized but invalid (compile error recorded, step not emitted). It is called from `extractStep` in the same position as `extractApiCallStep`.

Compile errors (step not emitted):

| Check | Condition | Error content |
|---|---|---|
| Missing `.isEqual` | Base call is `AssertThat(actual)` with no `.isEqual(...)` chain | States that `.isEqual(expected)` is required |
| Non-string `actual` | `args[0]` is not a Literal string or TemplateLiteral | Identifies the invalid argument type |
| Non-string `expected` | `.isEqual` arg is not a Literal string or TemplateLiteral | Identifies the invalid argument type |
| Empty `actual` | `actual === ''` | Identifies the empty argument |
| Empty `expected` | `expected === ''` | Identifies the empty argument |

The emitted step when valid:

```js
{ action: 'assertThat', actual: actualString, expected: expectedString }
```

No optional fields. The step shape is identical whether declared at the top level of a test, inside a task, inside a conditional block, or inside an automation — `extractAssertThatStep` does not inspect the surrounding context.

### 3. Compiler validator — `packages/compiler/src/validator.js`

Add `assertThat: true` to `KNOWN_ACTIONS`. No structural re-validation is needed at the spec layer; all shape checks happen at parse time, following the same approach used for `assertRequest` and `apiCall`.

### 4. Compiler printer — `packages/compiler/src/printer.js`

Add `printAssertThatStep` to the existing module, exported alongside `printApiCallStep`:

```js
/**
 * printAssertThatStep(step)
 *
 * Prints a compiled `assertThat` step as DSL source in the fluent form
 * AssertThat(actual).isEqual(expected).
 *
 * Returns { ok: true, source } on success.
 * Returns { ok: false, error } when the input is not an assertThat step or
 * lacks actual or expected.
 *
 * Validates: Requirements 5.2, 5.3
 */
function printAssertThatStep(step) {
  if (!step || typeof step !== 'object' || step.action !== 'assertThat' ||
      typeof step.actual !== 'string' || step.actual === '' ||
      typeof step.expected !== 'string' || step.expected === '') {
    return { ok: false, error: 'printAssertThatStep: input must be a compiled assertThat step with non-empty actual and expected' };
  }
  return {
    ok: true,
    source: 'AssertThat(' + JSON.stringify(step.actual) + ').isEqual(' + JSON.stringify(step.expected) + ')'
  };
}
```

`JSON.stringify` is sufficient for string literals because DSL string syntax is JSON-compatible, and both `actual` and `expected` are always plain strings with no nested structure.

### 5. Background worker — `packages/extension/src/background.js`

A new non-DOM branch in `runStepLoop`, placed alongside the existing `apiCall` / `navigate` / `wait` / `manual` branches:

```js
if (step.action === 'assertThat') {
  safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'assertThat' });
  return handleAssertThatStep(step, currentIndex);
}
```

`handleAssertThatStep(step, stepIndex)` logic:

1. Resolve `step.actual` with `resolveValue(step.actual, params, runState.contextStore, true)`.
2. Resolve `step.expected` with `resolveValue(step.expected, params, runState.contextStore, true)`.
3. If either resolution returns a `{ __ctxError }`, `{ __dataError }`, or `{ __paramError }` signal, fail the step with the signal's error message before performing any comparison.
4. If both are plain strings, compare with `resolvedActual === resolvedExpected`.
5. On pass: `emitLog(stepIndex, step, true, null, { resolvedActual, resolvedExpected })`, advance.
6. On fail: `emitLog(stepIndex, step, false, 'AssertThat failed: actual "' + resolvedActual + '" does not equal expected "' + resolvedExpected + '"', { resolvedActual, resolvedExpected })`, then enter the existing retry/skip/halt path.

Defensive guard at the start of `handleAssertThatStep`: if `step.actual` or `step.expected` is missing or an empty string, fail immediately with a message naming each missing field (Req 5.4). This mirrors the equivalent guard in `handleApiCallStep`.

### 6. Panel — `packages/extension/panel-vue`

- `types/messages.ts` / `types/store.ts`: extend the `LOG`/`STEP_STARTING` message unions and `LogEntry` with `resolvedActual: string` and `resolvedExpected: string`, named distinctly to avoid collisions with existing fields.
- `store/index.ts`: copy the two new fields through `setStepPlan` and `setStepStatus`, following the same pattern used for `matcher`/`expectation` on `assertRequest` steps.
- `LogEntry.vue`: add an `isAssertThat` branch beside the existing `isAssertRequest` and `isApiCall` branches, rendering `"{{resolvedActual}}" = "{{resolvedExpected}}"` on pass, and the same layout with the mismatch visually distinguished (e.g., a failure colour class) on fail. Nesting uses the existing task path and depth fields — no new logic.

## Data Models

### Compiled `assertThat` step (spec JSON)

```json
{
  "action": "assertThat",
  "actual": "{{ctx.postId}}",
  "expected": "1"
}
```

Both `actual` and `expected` are always present. There are no optional fields.

### `LOG` message additions

```ts
{
  // existing LOG fields (type, stepIndex, action, ok, error, taskPath, taskDepth, ...)
  resolvedActual: string;    // the resolved actual value (or the unresolved string on token error)
  resolvedExpected: string;  // the resolved expected value (or the unresolved string on token error)
}
```

### `STEP_PLAN` entry

The `STEP_PLAN` entry for an `assertThat` step includes `actual` and `expected` as declared (unresolved), so the Panel can show the queued step before execution, consistent with how `apiCall` includes the unresolved URL template.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Compiled step has exactly the three required fields

For any valid `AssertThat(actual).isEqual(expected)` declaration where both `actual` and `expected` are non-empty strings, compiling the step SHALL produce an object whose field set is exactly `{ action, actual, expected }` with `action` equal to `"assertThat"`, `actual` equal to the declared actual value, and `expected` equal to the declared expected value, and no additional fields.

**Validates: Requirements 1.1, 1.2, 5.1**

### Property 2: Missing `.isEqual` always produces a compile error

For any non-empty string `actual`, declaring `AssertThat(actual)` without chaining `.isEqual(expected)` SHALL produce a compile error stating that `.isEqual(expected)` is required, and SHALL NOT emit a step.

**Validates: Requirements 1.4**

### Property 3: Non-string arguments always produce a compile error

For any non-string value passed as `actual` or as `expected`, the Compiler SHALL produce a compile error identifying the invalid argument type, and SHALL NOT emit a step.

**Validates: Requirements 1.5**

### Property 4: Embedding location does not change the compiled step shape

For any valid `AssertThat` step, compiling the same declaration at the top level of a test, inside a task, inside a conditional block, and inside an automation SHALL produce compiled step objects that are deeply equal on all three fields (`action`, `actual`, `expected`).

**Validates: Requirements 1.3**

### Property 5: Token resolution substitutes every token span in both actual and expected

For any string composed of literal text and zero or more `{{ctx.<key>}}`, `{{data.<path>}}`, or `{{paramName}}` tokens, where every referenced key/path/param exists in the corresponding store, resolving the string SHALL replace each token with the string form of its stored value and SHALL leave every other character unchanged — and this holds independently for both the `actual` and `expected` fields of the same step.

**Validates: Requirements 2.1, 2.2, 3.1, 3.2, 3.3**

### Property 6: Exact equality determines the outcome for all string pairs

For any two resolved strings `resolvedActual` and `resolvedExpected`, the step SHALL be marked passed if and only if `resolvedActual === resolvedExpected` (exact string equality, no trimming, no coercion, no locale).

**Validates: Requirements 2.3**

### Property 7: A failing step's error message contains both resolved values

For any two resolved strings that are not equal, the failure error message SHALL contain `resolvedActual` and SHALL contain `resolvedExpected`.

**Validates: Requirements 2.4**

### Property 8: An unresolvable token fails the step before comparison, with a source-identifying message

For any `{{ctx.<key>}}` token where `key` is absent from the Context_Store, the error message SHALL equal `Context key "<key>" has not been saved yet`. For any `{{data.<path>}}` token where `path` is absent from the Data_Store, the error message SHALL contain the path. For any `{{paramName}}` token where the task has no value for `paramName`, the error message SHALL contain the parameter name. In all three cases the comparison SHALL NOT be performed.

**Validates: Requirements 3.4, 3.5, 3.6**

### Property 9: Exactly one `STEP_STARTING` message is emitted before the comparison

For any `assertThat` step, exactly one `STEP_STARTING` message SHALL be emitted containing the step index and the action `"assertThat"`, and it SHALL be emitted before any token resolution or comparison is performed.

**Validates: Requirements 2.5**

### Property 10: Exactly one `LOG` message is emitted after the step completes, containing the required fields

For any completed `assertThat` step (pass or fail), exactly one `LOG` message SHALL be emitted containing the action, the resolved actual value, the resolved expected value, and the pass/fail outcome.

**Validates: Requirements 4.1**

### Property 11: `STEP_PLAN` carries the unresolved actual and expected values

For any declared `actual` and `expected` strings (including ones containing `{{ctx.*}}`, `{{data.*}}`, or parameter tokens), the `STEP_PLAN` entry for the step SHALL carry `actual` and `expected` exactly as declared, with no token substituted.

**Validates: Requirements 4.4**

### Property 12: Compile → print → compile round-trip is a no-op on the compiled step

For all valid `AssertThat` step declarations (any non-empty `actual` and `expected` strings, including token-containing strings), compiling the step, printing the result to DSL source with `printAssertThatStep`, and compiling the printed source SHALL produce a compiled step deeply equal to the original (same `action`, `actual`, `expected`).

**Validates: Requirements 5.2, 5.3**

### Property 13: The printer rejects any input that is not a valid compiled `assertThat` step

For any object that lacks `action: "assertThat"`, or has a missing/empty `actual`, or has a missing/empty `expected`, `printAssertThatStep` SHALL return `{ ok: false, error }` and SHALL NOT return DSL source text.

**Validates: Requirements 5.2**

### Property 14: The worker rejects a step with a missing or empty field, naming each missing field

For any `assertThat` step object received at runtime where `actual` and/or `expected` is absent or an empty string, the Background_Worker SHALL fail the step without performing any comparison, and the error message SHALL name each missing or empty field.

**Validates: Requirements 5.4**

### Property 15: VS Code diagnostics exactly mirror the compiler's validation errors

For any `AssertThat` step missing `.isEqual(...)` or passing an empty string as `actual` or `expected`, the VS Code extension SHALL report a diagnostic with the same severity and meaning as the corresponding Compiler error. For any valid `AssertThat` step, the VS Code extension SHALL report zero `AssertThat` diagnostics.

**Validates: Requirements 7.2, 7.3, 7.4**

## Property Reflection

Reviewing for redundancy before finalizing:

- Properties 1 and 4 both touch the compiled step shape, but test different dimensions: Property 1 asserts the field set for a single valid declaration, Property 4 asserts that the field set is *unchanged* across embedding locations. They are complementary, not redundant.
- Properties 5 (token resolution) and 8 (unresolvable token failure) cover disjoint input domains (all tokens resolvable vs. at least one not resolvable). Both are needed.
- Properties 9 (STEP_STARTING) and 10 (LOG) both cover messaging, but assert different messages at different times. Both are needed.
- Properties 12 (round-trip) and 13 (printer rejection) cover complementary input domains (valid vs. invalid input to the printer). Both are needed.
- Requirements 1.6 and 7.3 (empty string compile errors) are edge cases of Property 3 and Property 15 respectively; they are covered by those properties and do not need separate properties.

No redundancies found after reflection. All 15 properties provide unique validation value.

## Error Handling

| Failure | Where detected | Behavior |
|---|---|---|
| Missing `.isEqual(expected)` | Compile time (`parser.js`) | Compile error; step not emitted; message states `.isEqual(expected)` is required |
| Non-string `actual` or `expected` | Compile time (`parser.js`) | Compile error; step not emitted; message names the invalid argument |
| Empty `actual` or `expected` | Compile time (`parser.js`) | Compile error; step not emitted; message names the empty argument |
| Printer given non-`assertThat` or missing/empty fields | `printer.js` | Returns `{ ok: false, error }`; no source emitted |
| Runtime step missing/empty `actual` or `expected` (defensive) | `background.js`, start of `handleAssertThatStep` | Fail step without comparison; error names each missing/empty field |
| `{{ctx.<key>}}` unresolved | `background.js`, `resolveValue` | Fail step before comparison; `Context key "<key>" has not been saved yet` |
| `{{data.<path>}}` unresolved | `background.js`, `resolveValue` | Fail step before comparison; error contains the unknown path |
| `{{paramName}}` unresolved | `background.js`, `resolveValue` | Fail step before comparison; error contains the unknown parameter name |
| Resolved actual ≠ resolved expected | `background.js`, `handleAssertThatStep` | Fail step; error: `AssertThat failed: actual "<resolvedActual>" does not equal expected "<resolvedExpected>"` |

All failure paths funnel into the existing shared retry/skip/halt machinery — no new failure-recovery logic is introduced.

## Testing Strategy

**PBT is appropriate for this feature.** The core logic — compiling a two-call chain into a step descriptor, resolving string tokens, comparing for exact equality, and printing/round-tripping DSL source — is pure, input/output-shaped logic operating over a large input space (arbitrary string values, arbitrary token combinations, all string pairs). This is exactly the parser/serializer/business-logic profile PBT targets.

**Library**: `fast-check`, already a devDependency in `packages/compiler` and `packages/extension`.

**Configuration**: every property test runs a minimum of 100 iterations and is tagged with:
```js
// Feature: assert-that, Property N: <property text>
```

**Where property tests live** (following existing file placement conventions):
- `packages/compiler/src/parser.test.js` (or a new `assertThat-parser.property.test.js`) — Properties 1–4.
- `packages/compiler/src/printer.test.js` — Properties 12–13.
- `packages/extension/src/background.property.test.js` — Properties 5–11, 14.
- `packages/vscode-extension/src/server/diagnostics/*.test.ts` — Property 15.

**Unit / example / edge-case tests** (not property tests):
- Empty `actual` and empty `expected` as separate compile-error examples (Req 1.6).
- Pause before comparison and stop before comparison — exercised as examples against the existing `pauseRun`/`stopRun`/`continueRun` primitives (Req 2.6, 2.7).
- Panel renders the correct nesting depth and distinguishes pass/fail visually — example tests in the panel test suite (Req 4.3, 4.5).
- DSL stub exports `AssertThat` and the compiler can call it — example/smoke test (Req 6.4).
- Documentation presence and playground examples compile without errors — verified by authoring the content and running `tomation compile` once, not by generated-input tests (Req 7.1, 7.5).

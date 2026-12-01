# Requirements Document

## Introduction

This feature adds an `AssertThat` action to the Tomation DSL. `AssertThat` asserts that a string value — which may be a `{{ctx.*}}` token, a `{{data.*}}` token, a task parameter token, or a plain string literal — equals an expected string. It is the first assertion in the DSL that works on a resolved string value rather than a DOM element, making it the natural companion to `ApiCall.save(...)` and `.saveStatus(...)`.

```ts
AssertThat('{{ctx.postId}}').isEqual('1')
AssertThat('{{ctx.statusCode}}').isEqual('200')
AssertThat('{{ctx.token}}').isEqual('abc123')
```

The step compiles to a JSON step with `action` equal to `assertThat`. At runtime the Background_Worker resolves any tokens in the actual value, compares the result to the expected string, and fails the step if they differ.

## Glossary

- **AssertThat_Step**: A DSL step with action `assertThat` that asserts a resolved string value equals an expected string.
- **Actual_Value**: The string passed to `AssertThat(actual)`. It may contain `{{ctx.*}}`, `{{data.*}}`, or task parameter tokens, or be a plain string literal.
- **Expected_Value**: The string passed to `.isEqual(expected)`. It may contain `{{ctx.*}}`, `{{data.*}}`, or task parameter tokens, or be a plain string literal.
- **Resolved_Actual**: The string obtained after the Token_Resolver substitutes all tokens in the Actual_Value.
- **Resolved_Expected**: The string obtained after the Token_Resolver substitutes all tokens in the Expected_Value.
- **Token_Resolver**: The `resolveValue` routine that substitutes `{{ctx.*}}`, `{{data.*}}` and task parameter tokens in a string.
- **Compiler**: The tool that converts DSL source files into the compiled `.tomation.json` spec.
- **Background_Worker**: The extension service worker that executes the step loop.
- **Step_Loop**: The Background_Worker routine (`runStepLoop`) that executes resolved steps in order.
- **Context_Store**: The per-run key/value map (`runState.contextStore`) referenced by `{{ctx.key}}` tokens.
- **Data_Store**: The per-run flat map of resolved test data referenced by `{{data.template.path}}` tokens.
- **Run_Log**: The panel view that lists the executed steps and their outcomes.
- **Panel**: The extension side panel that renders the Run_Log.

## Requirements

### Requirement 1: Declare an AssertThat step in the DSL

**User Story:** As a test author, I want to assert that a resolved string value equals an expected string, so that I can verify values saved to context by `ApiCall.save(...)` and `.saveStatus(...)` without needing a DOM element.

#### Acceptance Criteria

1. WHEN a test author declares `AssertThat(actual).isEqual(expected)`, THE Compiler SHALL accept the step, where `actual` and `expected` are both string arguments and each may be a plain string literal or a string containing `{{ctx.*}}`, `{{data.*}}`, or task parameter tokens.
2. WHEN THE Compiler accepts an AssertThat_Step, THE Compiler SHALL emit it into the compiled spec as a step with `action` equal to `assertThat`, an `actual` field containing the Actual_Value, and an `expected` field containing the Expected_Value.
3. WHEN an AssertThat_Step appears inside a task, a conditional block, or an automation, THE Compiler SHALL emit the step with the same shape as at the top level of a test.
4. IF a test author declares `AssertThat(actual)` without chaining `.isEqual(expected)`, THEN THE Compiler SHALL report a compile error stating that `.isEqual(expected)` is required, and SHALL NOT emit the step.
5. IF a test author passes a non-string value as `actual` or as `expected`, THEN THE Compiler SHALL report a compile error identifying the invalid argument type, and SHALL NOT emit the step.
6. IF a test author passes an empty string as `actual` or as `expected`, THEN THE Compiler SHALL report a compile error identifying the empty argument, and SHALL NOT emit the step.

### Requirement 2: Execute the assertion in the Background_Worker

**User Story:** As a test author, I want the assertion to be evaluated at runtime after all tokens are resolved, so that values saved by earlier steps are available for comparison.

#### Acceptance Criteria

1. WHEN the Step_Loop reaches an AssertThat_Step, THE Background_Worker SHALL resolve all tokens in the Actual_Value using the Token_Resolver to produce the Resolved_Actual, only after all preceding steps in the same test run have completed.
2. WHEN the Step_Loop reaches an AssertThat_Step, THE Background_Worker SHALL resolve all tokens in the Expected_Value using the Token_Resolver to produce the Resolved_Expected, only after all preceding steps in the same test run have completed.
3. WHEN both the Resolved_Actual and the Resolved_Expected are available, THE Background_Worker SHALL compare them using exact string equality and SHALL mark the step as passed if and only if the two strings are equal.
4. IF the Resolved_Actual does not equal the Resolved_Expected, THEN THE Background_Worker SHALL mark the step as failed with an error message that contains both the Resolved_Actual and the Resolved_Expected.
5. WHEN the Step_Loop reaches an AssertThat_Step, THE Background_Worker SHALL emit exactly one `STEP_STARTING` message containing the step index and the action before the comparison is performed.
6. WHILE the run is paused, THE Background_Worker SHALL NOT perform the token resolution or comparison for an AssertThat_Step, and SHALL perform it within 1000 ms after the run is continued.
7. WHEN a stop is requested before an AssertThat_Step executes, THE Background_Worker SHALL NOT execute the step and SHALL finish the run with status stopped.

### Requirement 3: Resolve tokens in the actual and expected values

**User Story:** As a test author, I want to use context values and data tokens in both sides of the assertion, so that I can compare values saved during the test run against dynamic expected values.

#### Acceptance Criteria

1. WHEN an AssertThat_Step is executed, THE Token_Resolver SHALL replace every `{{ctx.<key>}}` token in the Actual_Value and in the Expected_Value with the string form of the value held for that key in the Context_Store at the moment the step executes.
2. WHEN an AssertThat_Step is executed, THE Token_Resolver SHALL replace every `{{data.<path>}}` token in the Actual_Value and in the Expected_Value with the string form of the value found at that path in the Data_Store.
3. WHEN an AssertThat_Step is executed inside a task, THE Token_Resolver SHALL replace every task parameter token (`{{paramName}}`) in the Actual_Value and in the Expected_Value with the string form of the matching task parameter value.
4. IF a `{{ctx.key}}` token in the Actual_Value or Expected_Value refers to a key that has not been saved in the Context_Store, THEN THE Background_Worker SHALL fail the AssertThat_Step without performing the comparison and SHALL report the message `Context key "<key>" has not been saved yet`.
5. IF a `{{data.path}}` token in the Actual_Value or Expected_Value refers to a path absent from the Data_Store, THEN THE Background_Worker SHALL fail the AssertThat_Step without performing the comparison and SHALL report an error message that contains the unknown data path.
6. IF a task parameter token (`{{paramName}}`) in the Actual_Value or Expected_Value refers to a parameter that has no value in the task, THEN THE Background_Worker SHALL fail the AssertThat_Step without performing the comparison and SHALL report an error message that contains the unknown parameter name.

### Requirement 4: Render AssertThat metadata in the Run_Log

**User Story:** As a test author, I want to see both sides of each assertion in the run log, so that I can quickly understand what was compared and why a step passed or failed.

#### Acceptance Criteria

1. WHEN an AssertThat_Step completes, THE Background_Worker SHALL emit exactly one `LOG` message containing the action, the Resolved_Actual, the Resolved_Expected, and the pass or fail outcome.
2. WHEN the Panel receives a `LOG` message for an AssertThat_Step that passed, THE Panel SHALL render a row showing the Resolved_Actual and the Resolved_Expected.
3. WHEN the Panel receives a `LOG` message for an AssertThat_Step that failed, THE Panel SHALL render a row showing the Resolved_Actual and the Resolved_Expected, with the mismatch visually distinguished from a passing row.
4. WHEN a run starts, THE Background_Worker SHALL include each AssertThat_Step in the `STEP_PLAN` message with its unresolved Actual_Value and Expected_Value, so the Panel can show the queued step before it executes.
5. WHEN the Panel renders the Run_Log row of an AssertThat_Step, THE Panel SHALL nest it under its task and conditional parents using the existing task path and depth fields, at the same depth as sibling steps of the same parent.

### Requirement 5: Validate and parse the compiled step

**User Story:** As a maintainer, I want the compiled `assertThat` step to be serialized and read back reliably, so that no step details are lost between the compiler and the extension.

#### Acceptance Criteria

1. WHEN the Compiler compiles an AssertThat_Step, THE Compiler SHALL serialize the step into a single JSON object containing the fields `action`, `actual`, and `expected`, which the Background_Worker parses with `JSON.parse` and executes without further transformation.
2. WHEN a compiled `assertThat` step is passed to the Compiler's printer, THE Compiler SHALL output DSL source text in the form `AssertThat(actual).isEqual(expected)` that, when compiled, produces a step with the same `actual` and `expected` values as the original compiled step.
3. FOR ALL valid AssertThat_Step definitions, compiling the step, printing it to DSL source, and compiling the printed source SHALL produce a compiled step that is deeply equal (same fields, same values) to the first compiled step.
4. IF the Background_Worker receives an `assertThat` step whose `actual` or `expected` field is missing or is an empty string, THEN THE Background_Worker SHALL mark the step as failed without performing the comparison, and SHALL report an error message that names each missing field.

### Requirement 6: Extend the DSL type stubs and runtime stub

**User Story:** As a test author, I want `AssertThat` to be recognised by the TypeScript compiler and to appear in editor autocompletion, so that I can use it with the same confidence as other DSL actions.

#### Acceptance Criteria

1. THE DSL type stub (`packages/dsl/index.d.ts`) SHALL declare `AssertThat` as a function that accepts a single string argument and returns an `AssertThatBuilder` interface.
2. THE `AssertThatBuilder` interface SHALL declare a single method `.isEqual(expected: string)` that returns `any`, following the same pattern used by other action builders in the type stub.
3. THE `Step` discriminated union in `packages/dsl/index.d.ts` SHALL include a member with `action: "assertThat"`, an `actual: string` field, and an `expected: string` field.
4. THE DSL runtime stub (`packages/dsl/index.js` or equivalent) SHALL export an `AssertThat` function that the Compiler can call during compilation to register the step, following the same pattern used by `AssertExists`, `AssertNotExists`, and `AssertHasText`.

### Requirement 7: Tooling and documentation parity

**User Story:** As a test author, I want the new action to be documented and recognised by the editor tooling, so that I can learn and use it like other assertions.

#### Acceptance Criteria

1. THE project documentation SHALL describe the `AssertThat` action in each of three locations: the playground docs page, the README, and `tomation-ai.md`. Each location SHALL show the fluent form `AssertThat(actual).isEqual(expected)`, describe each argument, and explain that both arguments may be plain strings or token-containing strings.
2. IF an `AssertThat` step is missing the `.isEqual(expected)` call, THEN THE VS Code extension SHALL report a diagnostic on that step with the same severity and the same meaning as the Compiler error for a missing matcher.
3. IF an `AssertThat` step passes an empty string as `actual` or `expected`, THEN THE VS Code extension SHALL report a diagnostic on that step with the same severity and the same meaning as the Compiler error for an empty argument.
4. WHEN an `AssertThat` step has no invalid arguments and chains `.isEqual(expected)` with a non-empty expected string, THE VS Code extension SHALL report zero `AssertThat` diagnostics for that step.
5. THE playground SHALL include at least one example test that uses `AssertThat` to verify a value saved by `ApiCall.save(...)` or `.saveStatus(...)`, and the example SHALL compile without Compiler errors.

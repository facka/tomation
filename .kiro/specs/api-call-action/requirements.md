# Requirements Document

## Introduction

This feature adds an `ApiCall` action to the Tomation DSL. An `ApiCall` step sends an HTTP request (GET, POST, PUT, DELETE or PATCH). The step is declared with a fluent chain, in the same style as `AssertRequest`, for example:

```ts
ApiCall(`${API}/login`)
  .method('POST')
  .headers({ Authorization: 'Bearer {{ctx.token}}' })
  .jsonBody({ user: '{{data.user.email}}' })
  .status(200)
  .timeout(5000)
  .secret('Authorization')
  .save('token', 'data.token')
  .saveStatus('loginStatus')
  .inPage()
```

By default the request is sent from the extension's background service worker with credentials included, so the browser's cookies for the target host are sent. The author can add `.inPage()` to send the request from the page context through the content script, so that the page's own session, cookies and CORS rules apply. The URL, headers and body may contain `{{data.*}}` and `{{ctx.*}}` tokens, which are always resolved in the background before the request is sent. The response can be saved into the per-run context store for use by later steps. The run log shows the method, URL and result of each call, following the metadata display used by `assertRequest`, and masks secret values.

Requests sent in page context are ordinary page requests, so the request capture used by `AssertRequest` can observe them. This is expected behavior. Requests sent from the background are not page requests and are not captured.

The extension already holds host access, so the feature requires no new browser permissions.

## Glossary

- **ApiCall_Step**: A DSL step with action `apiCall` that performs one HTTP request.
- **Background_Worker**: The extension service worker implemented in `background.js`, which executes the step loop.
- **Step_Loop**: The Background_Worker routine (`runStepLoop`) that executes resolved steps in order.
- **Compiler**: The tool that converts DSL source files into the compiled `.tomation.json` spec.
- **Context_Store**: The per-run key/value map (`runState.contextStore`) referenced by `{{ctx.key}}` tokens.
- **Data_Store**: The per-run flat map of resolved test data (`runState.dataStore`) referenced by `{{data.template.path}}` tokens.
- **Token_Resolver**: The `resolveValue` routine that substitutes `{{ctx.*}}`, `{{data.*}}` and `{{param}}` tokens.
- **Run_Log**: The panel view that lists the executed steps and their outcomes.
- **Panel**: The extension side panel that renders the Run_Log.
- **Network_Failure**: A failed request in which no HTTP response is received (DNS error, connection refused, CORS or host-permission rejection, timeout, or abort).
- **Expected_Status**: The HTTP status the ApiCall_Step treats as success, declared with `.status(...)` as an integer code, a class pattern string of the form `1xx` to `5xx`, an inclusive range object `{ min, max }`, or a list of integer codes and class pattern strings.
- **Execution_Context**: The place from which the HTTP request is sent. Either the Background_Context (default) or the Page_Context.
- **Background_Context**: The Execution_Context in which the Background_Worker performs the fetch with credentials `include`, so the browser's cookies for the target host are sent.
- **Page_Context**: The Execution_Context selected with `.inPage()`, in which the Content_Script performs the fetch inside the page, so the page's session, cookies and CORS rules apply.
- **Content_Script**: The extension script injected into the page that receives dispatched steps from the Background_Worker.
- **Secret_Name**: A name passed to the `.secret(...)` method of an ApiCall_Step. It marks a header with that name (case-insensitive) and every JSON body field with that name (case-sensitive, exact) as secret.
- **Sensitive_Header**: A header whose name matches `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key` or `X-Auth-Token` (case-insensitive), or whose name matches a Secret_Name of the step (case-insensitive).
- **Masked_Value**: The literal string `***` used in place of a secret value in the Run_Log.
- **Request_Timeout**: The maximum time in milliseconds the Background_Worker waits for a response.

## Requirements

### Requirement 1: Declare an ApiCall step in the DSL

**User Story:** As a test author, I want to declare an HTTP request as a fluent chain, in the same style as `AssertRequest`, so that the step reads easily and I can call backend APIs during a test or automation.

#### Acceptance Criteria

1. WHEN a test author declares `ApiCall(url)` with a URL, THE Compiler SHALL accept the step, together with these optional chained methods: `.method(m)`, `.headers(obj)`, `.jsonBody(obj)`, `.rawBody(str)`, `.status(s)`, `.timeout(ms)`, `.secret(...names)`, `.save(key, jsonPath?)`, `.saveStatus(key)` and `.inPage()`.
2. WHERE an ApiCall_Step declares a timeout, THE Compiler SHALL require the timeout to be an integer number of milliseconds from 1 to 600000, inclusive.
3. WHEN an ApiCall_Step omits `.method(m)`, THE Compiler SHALL emit the method GET.
4. WHEN an ApiCall_Step specifies a method, THE Compiler SHALL accept the methods GET, POST, PUT, DELETE and PATCH, and SHALL match the method name case-sensitively in uppercase.
5. WHEN the Compiler accepts an ApiCall_Step, THE Compiler SHALL emit it into the compiled spec as a step with `action` equal to `apiCall`. The emitted step SHALL preserve the method, URL, headers, body, Expected_Status, timeout, Secret_Names, save key, save JSON path, status save key and Execution_Context exactly as declared. It SHALL omit any optional field the author did not declare, except the method, which defaults to GET.
6. WHEN an ApiCall_Step appears inside a task, a conditional block, or an automation, THE Compiler SHALL emit the step with the same shape as at the top level of a test.
7. WHEN an ApiCall_Step declares `.inPage()`, THE Compiler SHALL emit the step with the Page_Context selected, and WHEN the step omits `.inPage()`, THE Compiler SHALL emit the step with the Background_Context selected by default.
8. THE Compiler SHALL accept the URL argument of `ApiCall` as a string, including a template string that contains `{{data.*}}`, `{{ctx.*}}` or task parameter tokens.
9. IF an ApiCall_Step specifies a method outside GET, POST, PUT, DELETE and PATCH (including lowercase or mixed-case spellings), THEN THE Compiler SHALL report a compile error that names the invalid method and lists the accepted methods, and SHALL NOT emit the step.
10. IF an ApiCall_Step omits the URL or specifies an empty URL, THEN THE Compiler SHALL report a compile error that identifies the step, and SHALL NOT emit the step.
11. IF an ApiCall_Step specifies a body with the GET method, THEN THE Compiler SHALL report a compile error that states GET requests do not accept a body, and SHALL NOT emit the step.
12. IF an ApiCall_Step specifies a timeout that is not an integer or is outside 1 to 600000 milliseconds, THEN THE Compiler SHALL report a compile error that names the timeout value and the accepted range, and SHALL NOT emit the step.
13. IF an ApiCall_Step specifies both `.jsonBody(...)` and `.rawBody(...)`, THEN THE Compiler SHALL report a compile error that states only one body form is allowed, and SHALL NOT emit the step.
14. IF an ApiCall_Step passes an empty string as the key of `.save(...)` or `.saveStatus(...)`, THEN THE Compiler SHALL report a compile error that identifies the empty key, and SHALL NOT emit the step.

### Requirement 2: Execute the request in the selected Execution_Context

**User Story:** As a test author, I want to choose whether the request is sent from the extension background or from the page, so that I can use either the browser's cookies for the target host or the page's own session and CORS rules.

#### Acceptance Criteria

1. WHERE the ApiCall_Step uses the Background_Context, THE Background_Worker SHALL send the HTTP request itself with fetch credentials `include`, and SHALL dispatch zero messages for that step to the Content_Script.
2. WHERE the ApiCall_Step uses the Page_Context, THE Background_Worker SHALL resolve the tokens of the step, dispatch the step with the resolved values to the Content_Script, and THE Content_Script SHALL perform the fetch in the page so that the page's session, cookies and CORS rules apply.
3. WHEN the Step_Loop reaches an ApiCall_Step, THE Background_Worker SHALL emit exactly one `STEP_STARTING` message containing the step index, the action, the method, the resolved URL and the Execution_Context, before the request is sent, in both Execution_Contexts.
4. WHEN the request is sent, THE sender (Background_Worker or Content_Script) SHALL use the method, resolved URL, resolved headers and resolved body of the ApiCall_Step without modifying them, except as specified in criterion 5.
5. WHERE the ApiCall_Step has no `Content-Type` header (compared case-insensitively) and the body was declared with `.jsonBody(...)`, THE sender SHALL serialize the body as JSON and send `Content-Type: application/json`.
6. WHILE the run is paused, THE Background_Worker SHALL NOT send the request or dispatch it to the Content_Script, and SHALL send or dispatch it within 1000 ms after the run is continued.
7. WHEN a stop is requested while the request is in flight, THE Background_Worker SHALL abort the request within 1000 ms in both Execution_Contexts (for the Page_Context by instructing the Content_Script to abort), SHALL NOT execute any further steps, and SHALL finish the run with status stopped.
8. WHEN a stop is requested while the run is paused before the request is sent, THE Background_Worker SHALL NOT send the request and SHALL finish the run with status stopped.
9. THE Background_Worker SHALL send the request without requiring any permission beyond those already declared in the extension manifest.
10. WHEN the Step_Loop reaches an ApiCall_Step, THE Background_Worker SHALL wait for the configured execution-speed delay, using the same delay value it applies before other steps, before sending the request.
11. IF the request cannot be sent or completed because of a network failure, THEN THE Background_Worker SHALL mark the step as failed with an error indicating the network failure and SHALL apply the same failed-step handling it applies to other failed steps.
12. IF a request in the Page_Context fails because of a CORS rejection or a blocked request, THEN THE Background_Worker SHALL treat the failure as a Network_Failure and SHALL fail the step with an error message that mentions CORS or a blocked request.
13. IF the Content_Script is not reachable when a Page_Context step is dispatched, THEN THE Background_Worker SHALL fail the step without sending the request and SHALL report an error message stating that the page context is unavailable.
14. THE Background_Worker SHALL apply the same Request_Timeout, success and failure rules, response saving, and `LOG` metadata to an ApiCall_Step in the Page_Context as in the Background_Context.
15. WHEN a request is sent in the Page_Context, THE request capture used by `AssertRequest` MAY include that request, and this inclusion is expected behavior.

### Requirement 3: Resolve tokens in URL, headers and body

**User Story:** As a test author, I want to use generated data and previously saved values in my request, so that the call reflects the current test run.

#### Acceptance Criteria

1. WHEN an ApiCall_Step is executed, THE Token_Resolver SHALL replace every `{{data.<path>}}` token in the URL, in each header value and in the body with the string form of the value found at that path in the Data_Store, and SHALL leave the text outside tokens unchanged.
2. WHEN an ApiCall_Step is executed, THE Token_Resolver SHALL replace every `{{ctx.<key>}}` token in the URL, in each header value and in the body with the string form of the value held for that key in the Context_Store at the moment the ApiCall_Step starts executing.
3. WHEN an ApiCall_Step is executed, THE Token_Resolver SHALL replace every task parameter token (`{{paramName}}`) in the URL, in each header value and in the body with the string form of the value of the matching task parameter.
4. WHEN a body is a JSON object or array, THE Token_Resolver SHALL resolve tokens in every nested string value at any depth, SHALL leave number, boolean and null values unchanged, and SHALL NOT resolve tokens in object keys.
5. IF a `{{ctx.key}}` token refers to a key that has not been saved, THEN THE Background_Worker SHALL fail the ApiCall_Step without sending the request and SHALL report the message `Context key "<key>" has not been saved yet`.
6. IF a `{{data.path}}` token refers to a path absent from the Data_Store, THEN THE Background_Worker SHALL fail the ApiCall_Step without sending the request and SHALL report an error message that contains the unknown data path.
7. IF a task parameter token (`{{paramName}}`) refers to a parameter that has no value in the task, THEN THE Background_Worker SHALL fail the ApiCall_Step without sending the request and SHALL report an error message that contains the unknown parameter name.
8. WHEN an ApiCall_Step is executed, THE Background_Worker SHALL resolve its tokens in the background, in both Execution_Contexts and before the request is sent or dispatched, and only after all preceding steps in the same test run have completed, so that values saved by those steps are available to the ApiCall_Step.

### Requirement 4: Define success and failure semantics

**User Story:** As a test author, I want clear rules for when an API call passes or fails, so that tests give predictable results and I can assert on error responses deliberately.

#### Acceptance Criteria

1. WHEN a response is received and no Expected_Status is specified, THE Background_Worker SHALL mark the ApiCall_Step as passed if the HTTP status is between 200 and 299 inclusive, and as failed if the HTTP status is outside that range.
2. WHEN a response is received and an Expected_Status is specified, THE Background_Worker SHALL mark the ApiCall_Step as passed if the HTTP status matches the Expected_Status and as failed otherwise, without applying the 200 to 299 default.
3. THE Compiler SHALL accept the argument of `.status(s)` as a single integer code, a class pattern string `1xx`, `2xx`, `3xx`, `4xx` or `5xx` (matching the forms accepted by `AssertRequest`), an inclusive range object `{ min, max }` where `min` is less than or equal to `max`, or a list of 1 to 20 integer codes and class pattern strings, with every code between 100 and 599 inclusive.
4. IF the argument of `.status(s)` is not one of the accepted forms, contains a code outside 100 to 599, is an empty list, or is a range whose `min` exceeds its `max`, THEN THE Compiler SHALL reject the ApiCall_Step with an error message that identifies the invalid Expected_Status value, and the Compiler SHALL NOT produce a runnable step for it.
5. IF the HTTP status does not match the expected outcome, THEN THE Background_Worker SHALL fail the ApiCall_Step with a message that contains the received status code, the status text, and the expected status, and the step SHALL retain the received response for later inspection.
6. IF a Network_Failure occurs, THEN THE Background_Worker SHALL fail the ApiCall_Step with a message that identifies a network error and contains the underlying error message, and no HTTP status SHALL be recorded for the step.
7. IF no response is received within the Request_Timeout, THEN THE Background_Worker SHALL abort the request and fail the ApiCall_Step with a message that states the timeout duration in milliseconds.
8. WHERE the ApiCall_Step does not specify a timeout, THE Background_Worker SHALL apply a Request_Timeout of 30000 milliseconds.
9. WHERE the ApiCall_Step specifies a timeout, THE Background_Worker SHALL apply that value as the Request_Timeout. The accepted range is defined in Requirement 1, criterion 2.
10. WHEN an ApiCall_Step fails, THE Background_Worker SHALL apply the same retry, skip and halt handling as it applies to other failed steps, according to the run configuration.
11. WHEN the response to an ApiCall_Step is an HTTP redirect, THE Background_Worker SHALL follow up to 20 redirects and evaluate the status of the final response against the expected outcome.
12. IF more than 20 redirects occur for one ApiCall_Step, THEN THE Background_Worker SHALL abort the request and fail the ApiCall_Step with a message indicating that the redirect limit of 20 was exceeded.

### Requirement 5: Save the response into the Context_Store

**User Story:** As a test author, I want to keep parts of an API response, so that later steps can use them in `{{ctx.*}}` tokens.

#### Acceptance Criteria

1. WHERE the ApiCall_Step declares `.save(key)` without a JSON path, THE Background_Worker SHALL store the response body as a string in the Context_Store under that key.
2. WHERE the ApiCall_Step declares `.save(key, jsonPath)`, THE Background_Worker SHALL store under that key the string form of the value found at that path in the parsed JSON response body, where a string value is stored unchanged, a number or boolean is stored as its JSON text, and an object, array or null is stored as its JSON text.
3. WHERE the ApiCall_Step declares `.saveStatus(key)`, THE Background_Worker SHALL store the HTTP status code as a decimal string (for example "200") in the Context_Store under that key.
4. IF `.save(key, jsonPath)` is declared and the response body is not valid JSON, THEN THE Background_Worker SHALL fail the ApiCall_Step with an error message indicating the body is not valid JSON, and SHALL leave the Context_Store entry for the save key unchanged.
5. IF `.save(key, jsonPath)` is declared and the path does not exist in the parsed JSON response body, THEN THE Background_Worker SHALL fail the ApiCall_Step with an error message that contains the path, and SHALL leave the Context_Store entry for the save key unchanged.
6. WHEN the ApiCall_Step saves a value under a key, THE Background_Worker SHALL resolve `{{ctx.key}}` in every later step of the same run to the saved value.
7. IF the response status does not match the expected outcome and `.saveStatus(key)` is declared, THEN THE Background_Worker SHALL store the status code under the status save key before failing the step.
8. IF a value to be saved is longer than 1,048,576 characters, THEN THE Background_Worker SHALL store only the first 1,048,576 characters of the value and SHALL record in the Run_Log an entry stating that the value for that key was truncated.
9. WHEN a `GET_CONTEXT` message is received after an ApiCall_Step saved a value, THE Background_Worker SHALL include the saved key and its stored value in the `CONTEXT_STATE` reply.
10. WHERE the ApiCall_Step declares `.save(key)` or `.saveStatus(key)` with a key that already exists in the Context_Store, THE Background_Worker SHALL replace the existing value with the newly saved value.

### Requirement 6: Render ApiCall metadata in the Run_Log

**User Story:** As a test author, I want to see what each API call did in the run log, so that I can diagnose failures the same way I do for `assertRequest`.

#### Acceptance Criteria

1. WHEN an ApiCall_Step completes, THE Background_Worker SHALL emit exactly one `LOG` message containing the action, the method, the resolved URL, the Execution_Context, the resolved header names with their display values, and the pass or fail outcome.
2. WHEN a response was received, THE Background_Worker SHALL include the HTTP status code (integer, 100 to 599) and the status text in the `LOG` message, and SHALL set the status text to an empty string if the response has none.
3. WHEN a response was received, THE Background_Worker SHALL include the elapsed request time, measured from request dispatch to response headers received, as a whole number of milliseconds (0 to the configured timeout) in the `LOG` message.
4. IF a Network_Failure or timeout occurs, THEN THE Background_Worker SHALL include an error message of at most 500 characters indicating the failure cause in the `LOG` message, omit the status code, mark the outcome as fail, and still emit the `LOG` message.
5. WHERE the ApiCall_Step specifies a save key, THE Background_Worker SHALL include the context key and the saved value in the `LOG` message, using the same fields as other save steps.
6. WHEN a run starts, THE Background_Worker SHALL include each ApiCall_Step in the `STEP_PLAN` message with its method and URL template (unresolved), so the Panel can show the queued step before it executes.
7. WHEN the Panel receives a `LOG` message for an ApiCall_Step, THE Panel SHALL render the row showing the method, the URL, and either the status code or the error message, using the same layout as the `assertRequest` metadata display.
8. WHEN the Panel renders the Run_Log row of an ApiCall_Step, THE Panel SHALL nest it under its task and conditional parents using the existing task path and depth fields, at the same depth as sibling steps of the same parent.
9. WHERE the response body is included in the `LOG` message, THE Background_Worker SHALL truncate the displayed body to at most 10,000 characters and set a truncation flag to true; IF the body is 10,000 characters or fewer, THEN THE Background_Worker SHALL set the truncation flag to false.

### Requirement 7: Mask secrets in the execution log

**User Story:** As a test author, I want credentials hidden in the run log, so that tokens and keys are not exposed in screenshots, shared logs or persisted run results.

#### Acceptance Criteria

1. WHEN the Background_Worker emits a `LOG` message for an ApiCall_Step, THE Background_Worker SHALL replace the value of every Sensitive_Header in that message with the Masked_Value.
2. WHEN the Background_Worker emits a `STEP_STARTING` message for an ApiCall_Step, THE Background_Worker SHALL replace the value of every Sensitive_Header in that message with the Masked_Value.
3. WHEN the Background_Worker persists a run record, THE Background_Worker SHALL replace the value of every Sensitive_Header in that record with the Masked_Value.
4. THE Background_Worker SHALL match Sensitive_Header names case-insensitively, so that `Authorization`, `authorization` and `AUTHORIZATION` are all treated as the same header name.
5. WHERE the ApiCall_Step declares `.secret(...names)`, THE Background_Worker SHALL treat each Secret_Name, in addition to the default Sensitive_Header list, as a Sensitive_Header name for that step, matched case-insensitively.
6. WHERE the ApiCall_Step declares `.secret(...names)`, THE Background_Worker SHALL replace the value of every JSON body field whose name equals a Secret_Name, at any nesting depth (including fields inside arrays), with the Masked_Value in the `LOG` message. Field-name matching SHALL be case-sensitive and exact.
7. WHEN a Sensitive_Header value or a body field value matching a Secret_Name was produced by resolving a `{{ctx.*}}` or `{{data.*}}` token, THE Background_Worker SHALL display only the Masked_Value in the `LOG` message, `STEP_STARTING` message and persisted run record, and SHALL NOT display the resolved secret in any of them.
8. IF an ApiCall_Step fails and the error message contains the resolved value of a Sensitive_Header or of a body field matching a Secret_Name, THEN THE Background_Worker SHALL replace every occurrence of that value in the reported error with the Masked_Value, and SHALL report the step as failed.
9. WHEN the HTTP request for an ApiCall_Step is sent in either Execution_Context, THE sender SHALL send the real, unmasked header values and body field values.
10. IF the ApiCall_Step saves a value into the Context_Store and the save key equals a Secret_Name, THEN THE Background_Worker SHALL store the real, unmasked value in the Context_Store and SHALL display the Masked_Value in the `LOG` message.
11. IF a Sensitive_Header or Secret_Name field value is empty or absent in the request, THEN THE Background_Worker SHALL NOT add that header or field to the `LOG` message, `STEP_STARTING` message or persisted run record.

### Requirement 8: Validate and parse the compiled step

**User Story:** As a maintainer, I want the compiled `apiCall` step to be serialized and read back reliably, so that no step details are lost between the compiler and the extension.

#### Acceptance Criteria

1. WHEN the Compiler compiles an ApiCall_Step, THE Compiler SHALL serialize the step into a single JSON object that the Background_Worker parses with `JSON.parse` and executes without any further transformation, and that contains every field defined in the ApiCall_Step (method, URL, Execution_Context, and each optional field present in the source).
2. WHEN a compiled `apiCall` step is passed to the Compiler's printer, THE Compiler SHALL output DSL source text in the fluent form (`ApiCall(url)` followed by the chained methods for each field present) that, when compiled, produces a step with the same field names and values as the original compiled step.
3. FOR ALL valid ApiCall_Step definitions, including steps with `.inPage()`, `.secret(...)`, `.save(...)` and `.saveStatus(...)`, compiling the step, printing it to DSL source, and compiling the printed source SHALL produce a compiled step that is deeply equal (same fields, same values, same array and object contents) to the first compiled step.
4. IF the Background_Worker receives an `apiCall` step whose method or URL is missing or is an empty string, THEN THE Background_Worker SHALL mark the step as failed without sending a request, and SHALL report an error message that names each missing field (`method` or `url`).
5. IF the Background_Worker receives an `apiCall` step whose method is not one of GET, POST, PUT, PATCH and DELETE, THEN THE Background_Worker SHALL mark the step as failed without sending a request, and SHALL report an error message that contains the received method value.
6. IF the Compiler's printer receives a compiled step that is not an `apiCall` step or lacks a method or URL, THEN THE Compiler SHALL return an error identifying the invalid input and SHALL NOT output DSL source.

### Requirement 9: Tooling and documentation parity

**User Story:** As a test author, I want the new action to be documented and recognised by the editor tooling, so that I can learn and use it like other actions.

#### Acceptance Criteria

1. THE project documentation SHALL describe the `ApiCall` action in each of three locations: the playground docs page, the README and `tomation-ai.md`. Each location SHALL show the fluent form and list every `ApiCall` argument and chained method (`.method`, `.headers`, `.jsonBody`, `.rawBody`, `.status`, `.timeout`, `.secret`, `.save`, `.saveStatus`, `.inPage`) with its name, type, and whether it is required or optional. Each location SHALL explain the difference between the Background_Context and the Page_Context, and SHALL state that page-context requests can be seen by `AssertRequest`. Each location SHALL state the rule that determines whether an `ApiCall` step succeeds and the rule that determines whether it fails. Each location SHALL state that secret values are masked and name the outputs where masking applies.
2. IF an `ApiCall` step has an HTTP method that is not one of the methods the Compiler accepts, THEN THE VS Code extension SHALL report a diagnostic on that step with the same severity and the same meaning as the Compiler error for an invalid method.
3. IF an `ApiCall` step has no URL or an empty URL, THEN THE VS Code extension SHALL report a diagnostic on that step with the same severity and the same meaning as the Compiler error for a missing URL.
4. IF an `ApiCall` step uses the GET method and defines a body, THEN THE VS Code extension SHALL report a diagnostic on that step with the same severity and the same meaning as the Compiler error for a body on a GET request.
5. WHEN an `ApiCall` step has no invalid method, no missing URL, and no body on a GET request, THE VS Code extension SHALL report zero `ApiCall` diagnostics for that step.
6. IF an `ApiCall` step declares an invalid timeout or an invalid `.status(...)` argument, THEN THE VS Code extension SHALL report a diagnostic on that step with the same severity and the same meaning as the corresponding Compiler error.
7. THE playground SHALL include at least one example test written in the fluent form that contains an `ApiCall` step using `.save(...)` to save a response value, followed by at least one later step in the same test that references the saved value. The example SHALL compile without Compiler errors.
8. THE playground SHALL include at least one example test that contains an `ApiCall` step using `.inPage()`. The example SHALL compile without Compiler errors.

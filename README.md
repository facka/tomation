# Tomation

A TypeScript-first browser automation framework that lets you write readable, maintainable UI tests using a declarative DSL — then run them directly in the browser via a lightweight extension.

Tomation separates **what** you're testing from **how** elements are found on the page. You declare elements using a tag-based builder pattern, compose reusable tasks, and write tests that read like plain English. The compiler transforms your TypeScript source into a portable `.tomation.json` file that the browser extension executes step-by-step.

## Demo

![Tomation Demo](./docs/tomation-demo-todo-list.gif)

## Try it out

Want to see Tomation in action? Head over to the [Tomation Playground](https://facka.github.io/tomation/) — a set of small demo apps (login form, todo list, navigation) built specifically for testing the framework. Load the extension, open the playground in your browser, and run the included test specs to see step-by-step execution with visual feedback.

## Installation

### Browser Extension

<!-- TODO: Update with store links once published -->
- [Chrome Tomation Extension](https://chromewebstore.google.com/detail/plinecpdmbklpddinihlmcempieeehch?utm_source=gh-page) 
- **Firefox**: Coming soon

For development, load the extension from `packages/extension/dist` as an unpacked extension.

### Compiler

```bash
npm install @tomationjs/compiler @tomationjs/dsl
```

## Quick Start

### 1. Create a config file

```typescript
// tomation.config.ts
export default {
  meta: {
    name: 'My App Tests',
    urls: ['http://localhost:3000'],
  },
  pom: './pom',
  tests: './tests',
  automations: './automations', // optional
  baseUrl: './',
}
```

### 2. Define page elements (POM)

```typescript
// pom/login.pom.ts
import { is, idIs, Task, Type, TypePassword, Click } from '@tomationjs/dsl'

const usernameInput = is.INPUT.where(idIs('username')).as('Username')
const passwordInput = is.INPUT.where(idIs('password')).as('Password')
const submitButton = is.BUTTON.where(idIs('login-btn')).as('Submit')
const errorMessage = is.DIV.where(idIs('error-msg')).as('Error Message')
const message = is.DIV.where(idIs('message')).as('Message')

const fillCredentials = Task((params) => {
  const { username, password } = params
  Type(username).in(usernameInput)
  TypePassword(password).in(passwordInput)
}).as('Fill Credentials')

const submit = Task(() => {
  Click(submitButton)
}).as('Submit')

export default { usernameInput, passwordInput, submitButton, errorMessage, message, fillCredentials, submit }
```

### 3. Write tests

```typescript
// tests/login.test.ts
import { Test, Click, AssertExists, AssertHasText } from '@tomationjs/dsl'
import Login from '~/pom/login.pom'

Test('Login with valid credentials', () => {
  Login.fillCredentials({ username: 'admin', password: 'secret' })
  Login.submit()
  AssertHasText(Login.message, 'Login successful')
})

Test('Login shows error on empty submit', () => {
  Click(Login.submitButton)
  AssertHasText(Login.errorMessage, 'required')
})
```

### 4. Compile

```bash
npx tomation compile
```

This produces a `.tomation.json` file (named from your `meta.name`) that the browser extension uses to execute your tests.

### 5. Run

Open the Tomation browser extension panel, load your `.tomation.json`, and run tests interactively with step-by-step execution, pause/resume, and retry controls.

## Key Features

- **TypeScript-first** — Full editor autocomplete, type safety, and go-to-definition
- **Declarative element selectors** — `is.BUTTON.where(idIs('login')).as('Login Button')`
- **XPath support** — `Element('//div[@role="alert"]').as('Alert')`
- **Reusable tasks** — Compose multi-step workflows with parameters and conditionals
- **Automations** — Parameterized test procedures with a runtime form for user-provided values
- **Folder-based namespacing** — Organize POM files in folders without naming conflicts
- **Browser extension runtime** — Execute tests directly in the browser with visual feedback
- **Watch mode** — `npx tomation watch` for live recompilation during development
- **Lab: AI-Powered POM Generator** — Point, click, generate. Select any element on the page and let AI write your Page Object Model files for you.

## Lab — AI-Powered POM Generation

The **Lab** tab in the Tomation extension turns the tedious task of writing element selectors into a single click. Instead of manually inspecting the DOM, copying attributes, and hand-crafting POM files, you visually select a component and let your preferred AI service generate production-ready code in seconds.

### How It Works

1. **Inspect** — Toggle inspect mode and hover over any element on the page. A visual overlay highlights what's under your cursor.
2. **Select** — Click to capture the element and its full subtree.
3. **Generate** — Hit "Generate POM" and Tomation sends the structural HTML (with sensitive data stripped) to your configured AI provider.
4. **Use** — Copy or download the generated `.pom.ts` file and drop it into your test project.

### Why It Matters

- **Zero boilerplate** — Stop writing repetitive `is.TAG.where(...)` patterns by hand.
- **Smart actions** — The AI doesn't just map elements. It analyzes the component and generates reusable Task functions for common workflows (login, search, navigation, CRUD operations).
- **Privacy-first** — HTML is sanitized before it leaves your browser. User-entered values, emails, URLs with query params, and script contents are stripped or redacted.
- **Bring your own AI** — Works with OpenAI, Anthropic, Google Gemini, or any OpenAI-compatible endpoint. Your key, your choice.
- **Cross-browser** — Works on Chrome and Firefox using the same extension.

## DSL Reference

### Defining Page Elements

Page elements are declared using the `is` builder, which provides a fluent API for describing how to locate elements on the page. Elements are defined in POM (Page Object Model) files.

#### Basic element declaration

The pattern is `is.TAG.where(matcher).as('Label')`:

```typescript
import { is, idIs, innerTextIs, classIncludes, placeholderIs, nameIs, typeIs } from '@tomationjs/dsl'

const submitButton = is.BUTTON.where(idIs('submit-btn')).as('Submit Button')
const emailInput = is.INPUT.where(nameIs('email')).as('Email Input')
const heading = is.H1.where(innerTextIs('Welcome')).as('Page Heading')
```

Any uppercase HTML tag name works: `is.INPUT`, `is.BUTTON`, `is.DIV`, `is.FORM`, `is.SELECT`, `is.SPAN`, `is.H1`, etc.

#### Where matchers

The `.where()` method accepts a matcher factory that describes how to find the element:

| Matcher | Matches on | Example |
|---------|-----------|---------|
| `idIs(value)` | Element `id` attribute | `is.INPUT.where(idIs('username'))` |
| `innerTextIs(value)` | Exact text content | `is.BUTTON.where(innerTextIs('Login'))` |
| `innerTextContains(value)` | Partial text content | `is.DIV.where(innerTextContains('Welcome'))` |
| `classIncludes(value)` | CSS class name | `is.LI.where(classIncludes('active'))` |
| `placeholderIs(value)` | Input placeholder | `is.INPUT.where(placeholderIs('Enter email'))` |
| `nameIs(value)` | Element `name` attribute | `is.INPUT.where(nameIs('password'))` |
| `typeIs(value)` | Input `type` attribute | `is.INPUT.where(typeIs('checkbox'))` |
| `valueIs(value)` | Element `value` property | `is.INPUT.where(valueIs('hello'))` |
| `ariaLabel(value)` | `aria-label` attribute | `is.BUTTON.where(ariaLabel('Close'))` |
| `roleIs(value)` | `role` attribute | `is.DIV.where(roleIs('dialog'))` |
| `titleIs(value)` | `title` attribute | `is.A.where(titleIs('Submit form'))` |
| `hrefContains(value)` | Substring of `href` attribute | `is.A.where(hrefContains('/login'))` |
| `isDisabled()` | Element is disabled | `is.BUTTON.where(isDisabled())` |
| `isNthElement(n)` | N-th matching element (1-based) | `is.LI.where(isNthElement(3))` |
| `dataAttr(name, value)` | `data-*` attribute | `is.DIV.where(dataAttr('testid', 'submit'))` |
| `closestLabelIs(tag, text)` | Nearby label element | `is.INPUT.where(closestLabelIs('LABEL', 'Email'))` |

#### Scoping with childOf

When multiple elements on the page match the same criteria, use `.childOf(parent)` to scope the search within a parent element:

```typescript
const loginForm = is.FORM.where(idIs('login-form')).as('Login Form')
const submitButton = is.BUTTON.where(innerTextIs('Submit')).childOf(loginForm).as('Login Submit')

const signupForm = is.FORM.where(idIs('signup-form')).as('Signup Form')
const signupSubmit = is.BUTTON.where(innerTextIs('Submit')).childOf(signupForm).as('Signup Submit')
```

The `.childOf()` and `.where()` methods can be chained in any order:

```typescript
const child = is.INPUT.childOf(parentForm).where(typeIs('text')).as('Text Input')
```

Parents can themselves use `.childOf()`; the full chain is resolved from the
outermost parent inward, including component roots.

#### Relative DOM navigation with `.navigate(path)`

When a target element lacks unique identifiers, use `.navigate(path)` to reach it by traversing the DOM from a nearby identifiable anchor element. The method accepts a comma-separated string of navigation steps and is chainable with `.where()`, `.childOf()`, and `.as()` in any order.

**Method signature:** `.navigate(path: string)` — returns the builder for continued chaining.

**Supported navigation steps:**

| Step | Description |
|------|-------------|
| `parent` | Traverses to the parent element |
| `child[n]` | Traverses to the nth child element (1-based) |
| `firstChild` | Traverses to the first child element |
| `lastChild` | Traverses to the last child element |
| `nextSibling` | Traverses to the next sibling element |
| `prevSibling` | Traverses to the previous sibling element |
| `sibling[n]` | Traverses to the nth sibling (1-based, via parent's children) |

**Examples:**

```typescript
import { is, idIs, textIs } from '@tomationjs/dsl'

// Simple path: find an anchor by ID, then navigate to a relative target
const target = is.DIV.where(idIs('anchor')).navigate('parent,child[2]').as('Target')

// Combined with childOf: scope the anchor within a parent, then navigate from it
const container = is.DIV.where(idIs('main-container')).as('Container')
const content = is.SPAN.childOf(container).where(textIs('Header')).navigate('nextSibling').as('Content')
```

At runtime, the extension first resolves the anchor element using the standard tag + where logic, then applies each navigation step sequentially. If any step results in a null element, the extension reports an error indicating which step failed and its position in the path.

#### Table cell accessors

When you define a table once as an `is.TABLE` element, you can reach a single cell inline at the point of use — no separate element per cell. A table reference exposes three accessors:

| Accessor | Description |
|----------|-------------|
| `cell(row, column)` | The cell at an explicit `row` and `column` |
| `firstRow(column)` | The cell in the first row at the given `column` |
| `lastRow(column)` | The cell in the last row at the given `column` |

Both `row` and `column` are **1-based** and count `<th>` and `<td>` together. Rows are all `<tr>` across `<thead>`, `<tbody>`, and `<tfoot>`, flattened in document order.

```typescript
import { is, idIs, Click, AssertHasText } from '@tomationjs/dsl'

const UsersTable = is.TABLE.where(idIs('users')).as('Users')

// Explicit row + column (1-based)
Click(UsersTable.cell(2, 3))

// First / last row at a given column
Click(UsersTable.firstRow(2))
Click(UsersTable.lastRow(3))
```

The accessor result behaves exactly like any other element reference, so it works with every action and assertion (`Click`, `Type().in`, `AssertHasText`, etc.).

**Numeric vs. named columns**

Each of `row` and `column` accepts a **cell selector**, which can be:

- a 1-based number — `cell(2, 3)`
- the symbolic `'first'` / `'last'` — `cell('last', 1)`
- an object `{ tag?, index }` — where `tag` narrows what gets counted and `index` is a number or `'first'`/`'last'`
- (column only) a **named/enum value** — a `const` object property such as `UsersColumn.Email`

Named columns resolve to their numeric index while preserving the name for the extension side panel and execution log. Prefer named columns when a table has stable, semantic columns — the tests read clearly and logs show `Column: Email` instead of `Column: 2`.

```typescript
// Recommended for stable semantic columns
const UsersColumn = { Name: 1, Email: 2, Status: 3 } as const

AssertHasText(UsersTable.cell(2, UsersColumn.Email), 'john@example.com')

// Object form — narrow the counted elements by tag
Click(UsersTable.cell({ tag: 'tr', index: 2 }, { tag: 'td', index: 3 }))
```

**Out-of-range behavior**

If the requested row or column does not exist in the resolved table, the cell simply cannot be resolved. This follows the same not-found/waiting semantics as any other element that cannot be located — the step waits through the standard polling timeout and then reports a not-found failure through the normal step-failure flow. No separate waiting mechanism is introduced.

#### XPath elements

For complex selectors that can't be expressed with tag + where matchers, use XPath:

```typescript
import { Element } from '@tomationjs/dsl'

const alert = Element('//div[@role="alert"]').as('Alert Box')
const thirdRow = Element('//table/tbody/tr[3]').as('Third Row')
```

Or equivalently via the `is` proxy:

```typescript
const alert = is.ELEMENT('//div[@role="alert"]').as('Alert Box')
```

### Keyboard Actions

Simulate key presses on the focused element or a targeted element.

**Shortcut functions** (no arguments, press on focused element):

| Function | Key |
|----------|-----|
| `PressEnter()` | Enter |
| `PressTab()` | Tab |
| `PressEsc()` | Escape |
| `PressSpace()` | Space |
| `PressUp()` | ArrowUp |
| `PressDown()` | ArrowDown |
| `PressLeft()` | ArrowLeft |
| `PressRight()` | ArrowRight |

**Generic functions:**

| Function | Description |
|----------|-------------|
| `PressKey(key, options?)` | Press any key on the focused element |
| `Press(key, options?).in(element)` | Press a key on a specific element |

The `options` object supports modifier keys: `{ ctrl?: boolean, alt?: boolean, meta?: boolean, shift?: boolean }`

```typescript
import { PressKey, Press, PressEnter, PressTab } from '@tomationjs/dsl'

// Shortcuts
PressEnter()
PressTab()

// Generic with modifiers
PressKey('a', { ctrl: true })       // Ctrl+A
PressKey('s', { meta: true })       // Cmd+S

// Targeted — press on a specific element
Press('Enter').in(searchInput)
Press('ArrowDown', { alt: true }).in(dropdown)
```

### AssertThat — String Equality Assertion

`AssertThat(actual).isEqual(expected)` asserts that a resolved string value equals an expected string. Both `actual` and `expected` may be plain string literals or strings containing `{{ctx.*}}`, `{{data.*}}`, or task parameter tokens. This is the natural companion to `ApiCall.save(...)` and `.saveStatus(...)` for verifying values saved to context.

```typescript
import { Test, ApiCall, AssertThat } from '@tomationjs/dsl'

Test('API returns correct status code', () => {
  ApiCall('https://api.example.com/users/123')
    .method('GET')
    .status(200)
    .saveStatus('responseCode')

  // Verify the saved status code equals '200'
  AssertThat('{{ctx.responseCode}}').isEqual('200')
})

Test('Saved context value matches expected value', () => {
  ApiCall('https://api.example.com/data')
    .jsonBody({ id: 42 })
    .save('userId', 'data.id')

  // Compare saved value against dynamic expected value
  AssertThat('{{ctx.userId}}').isEqual('42')
})
```

| Argument | Type | Required | Description |
|----------|------|----------|-------------|
| `AssertThat(actual)` | `string` | Required | The string to assert. May be a plain string literal or contain `{{ctx.*}}`, `{{data.*}}`, or `{{paramName}}` tokens. Must be non-empty. |
| `.isEqual(expected)` | `string` | Required | The expected string value. May be a plain string literal or contain `{{ctx.*}}`, `{{data.*}}`, or `{{paramName}}` tokens. Must be non-empty. |

**Token resolution** — Both `actual` and `expected` are resolved at runtime:
- `{{ctx.key}}` → value saved earlier in the test run
- `{{data.path.to.value}}` → value from a data template
- `{{paramName}}` → task or automation parameter value

**Failure behavior** — The step fails if:
- A token cannot be resolved (missing context key, data path, or parameter)
- The resolved strings do not match exactly (case-sensitive, no trimming)

The error message contains both the resolved actual and resolved expected values for debugging.

### Save to Context

Save actions extract dynamic values during test execution and store them in a per-run context store. Later steps can reference saved values using `{{ctx.keyName}}` template syntax.

#### SaveText — save an element's text content

```typescript
import { SaveText } from '@tomationjs/dsl'

const confirmationCode = is.SPAN.where(idIs('confirmation-code')).as('Confirmation Code')

SaveText(confirmationCode).as('code')
// Later steps can use {{ctx.code}} to reference the saved text
```

#### SaveAttribute — save an element's attribute value

```typescript
import { SaveAttribute } from '@tomationjs/dsl'

const link = is.A.where(classIncludes('generated-link')).as('Generated Link')

SaveAttribute(link, 'href').as('linkUrl')
// {{ctx.linkUrl}} now contains the href value
```

#### SaveValue — save an input element's current value

```typescript
import { SaveValue } from '@tomationjs/dsl'

const orderIdInput = is.INPUT.where(idIs('order-id')).as('Order ID')

SaveValue(orderIdInput).as('orderId')
// {{ctx.orderId}} now contains the input's value
```

#### Save — save a computed expression

`Save()` lets you compute a value (using date helpers or template strings) and store it for later reference:

```typescript
import { Save, today, tomorrow } from '@tomationjs/dsl'

Save(tomorrow()).as('appointmentDate')
Save(today('MM/DD/YYYY')).as('formattedToday')
Save('static-value').as('myConstant')
```

#### Using saved values in later steps

Reference saved context values with `{{ctx.keyName}}` in any step that accepts a string:

```typescript
Type('{{ctx.code}}').in(verificationInput)
AssertHasText(dateLabel, '{{ctx.appointmentDate}}')
Navigate('{{ctx.linkUrl}}')
```

Context values persist for the entire test run across task boundaries, but reset between runs. Overwriting a key simply stores the new value — no error is produced.

### API Calls

`ApiCall(url)` performs one HTTP request as a step — handy for setting up or checking backend state. Only the URL is required; chain methods to configure the rest.

```typescript
import { Test, ApiCall } from '@tomationjs/dsl'

Test('Create a user through the API', () => {
  ApiCall('https://api.example.com/users')
    .method('POST')
    .headers({ Authorization: 'Bearer {{ctx.token}}' })
    .jsonBody({ name: 'Ana', email: '{{data.user.email}}' })
    .status(201)
    .timeout(5000)
    .secret('password')
    .save('userId', 'data.id')
    .saveStatus('createStatus')
})
```

| Argument / method | Type | Required | Description |
|-------------------|------|----------|-------------|
| `ApiCall(url)` | `string` | Required | Request URL. Must be non-empty. |
| `.method(m)` | `'GET' \| 'POST' \| 'PUT' \| 'DELETE' \| 'PATCH'` | Optional | HTTP method, uppercase and case-sensitive. Default `'GET'`. |
| `.headers(h)` | `Record<string, string>` | Optional | Request headers. |
| `.jsonBody(b)` | JSON object or array | Optional | JSON body. Sends `Content-Type: application/json` unless a `Content-Type` header is set. Not allowed with GET or with `.rawBody`. |
| `.rawBody(s)` | `string` | Optional | Raw body string. Not allowed with GET or with `.jsonBody`. |
| `.status(s)` | `number \| '1xx'..'5xx' \| { min, max } \| Array<number \| 'Nxx'>` | Optional | Expected status. Codes are 100–599; a list holds 1–20 entries. |
| `.timeout(ms)` | `number` | Optional | Integer 1–600000 ms. Default 30000. |
| `.secret(...names)` | `string[]` | Optional | Extra names to mask (see below). |
| `.save(key, jsonPath?)` | `string, string?` | Optional | Save the response body, or the value at `jsonPath` in a JSON body, to `{{ctx.key}}`. Values over 1,048,576 characters are truncated. |
| `.saveStatus(key)` | `string` | Optional | Save the status code as a decimal string to `{{ctx.key}}`. |
| `.inPage()` | none | Optional | Send the request from the page instead of the background. |

`{{data.*}}`, `{{ctx.*}}` and `{{paramName}}` tokens are resolved in the URL, header values and body (string values at any depth; object keys are not resolved).

#### Background vs. page context

- **Background_Context** (default): the extension's background worker sends the request. It is not a page request, so `AssertRequest` cannot see it.
- **Page_Context** (`.inPage()`): the content script sends the request inside the page, so the page's cookies, session and CORS rules apply. These are ordinary page requests, so `AssertRequest` can see them.

#### Success and failure

- **Success:** with no `.status(...)`, the status is 200–299. With `.status(...)`, the step passes only if the status matches it; the 200–299 default is not applied.
- **Failure:** status mismatch, network failure, timeout (default 30000 ms), unresolved token (`{{ctx.*}}`, `{{data.*}}` or task parameter), or save failure (`.save(key, jsonPath)` with a body that is not valid JSON or a path that does not exist; the context key is left unchanged).
- A failed step follows the usual retry/skip/halt handling.

#### Secret masking

Secret values are replaced with `***` in `LOG` messages, `STEP_STARTING` messages and persisted run records. The real values are still sent in the request.

- Headers masked by default (case-insensitive): `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, `X-Auth-Token`, plus every name passed to `.secret(...)`.
- JSON body fields whose name equals a `.secret(...)` name are masked at any depth, matched by exact case.

### Date Helpers

Date helpers resolve to formatted date strings at test execution time, so your tests stay valid regardless of when they run.

#### Day-offset helpers

```typescript
Type(today()).in(dateInput)           // today's date: 2025-07-06
Type(tomorrow()).in(dateInput)        // +1 day
Type(yesterday()).in(dateInput)       // -1 day
Type(nextWeek()).in(dateInput)        // +7 days
Type(lastWeek()).in(dateInput)        // -7 days
Type(nextMonth()).in(dateInput)       // +30 days
Type(lastMonth()).in(dateInput)       // -30 days
```

#### Month-boundary helpers

```typescript
Type(firstDateOfMonth(0)).in(dateInput)    // 1st of current month
Type(lastDateOfMonth(0)).in(dateInput)     // last day of current month
Type(firstDateOfMonth(-1)).in(dateInput)   // 1st of previous month
Type(lastDateOfMonth(1)).in(dateInput)     // last day of next month
```

#### Custom format strings

All date helpers accept an optional format string. The default is `YYYY-MM-DD`.

```typescript
Type(today('MM/DD/YYYY')).in(dateInput)              // 07/06/2025
Type(tomorrow('DD-MM-YYYY')).in(dateInput)           // 07-07-2025
Type(firstDateOfMonth(0, 'M/D/YYYY')).in(dateInput)  // 7/1/2025
```

Supported tokens: `YYYY` (4-digit year), `MM` (zero-padded month), `DD` (zero-padded day), `M` (month), `D` (day). Separators (`/`, `-`, `.`) are preserved as-is.

### Runtime Template Strings

Template literals with `${}` expressions are evaluated at runtime, enabling dynamic value construction.

#### Parameter references

```typescript
Type(`Hello ${username}`).in(greetingInput)
```

#### Date helpers inside templates

```typescript
Type(`Appointment on ${tomorrow()} at ${time}`).in(noteInput)
```

#### Arithmetic expressions

```typescript
Type(`Item ${count + 1}`).in(itemInput)
Type(`Total: ${price * quantity}`).in(totalInput)
```

#### Combined example

```typescript
const bookAppointment = Task((params) => {
  const { doctor, slot } = params
  Type(`Dr. ${doctor} - ${tomorrow('MM/DD')} at ${slot}`).in(appointmentField)
}).as('Book Appointment')
```

## Automations

Automations are like Tests, but with typed parameters that the user fills in via a form in the browser extension before execution. Use them for reusable procedures where input values are determined at run-time rather than at authoring time.

### Declaring an Automation

Automations live in `*.automation.ts` files inside a configured `automations` directory:

```typescript
// automations/todo.automation.ts
import { Automation, AssertExists, AssertHasText, SaveText } from '@tomationjs/dsl'
import Todo from '~/pom/todo.pom'

Automation('Add Todo Item', (params: { item: string }) => {
  Todo.addItem({ text: params.item })
  AssertExists(Todo.firstItem)
  SaveText(Todo.firstItemText).as('savedItem')
  AssertHasText(Todo.firstItemText, params.item)
})
```

### Supported parameter types

| Type annotation | Form input | Notes |
|----------------|-----------|-------|
| `string` | Text input | Free-text field |
| `number` | Number input | Coerced to `parseFloat` before execution |
| `Date` | Date picker | Sent as ISO `YYYY-MM-DD` string |
| `'a' \| 'b' \| 'c'` | Select dropdown | Constrained to declared options |

Optional parameters use `?` and won't block execution if left empty:

```typescript
Automation('Create Account', (params: { email: string; environment?: string }) => {
  // environment resolves to empty string if not provided
})
```

### Enum parameters

String union literals render as a `<select>` dropdown in the extension panel:

```typescript
Automation('Assign Role', (params: { username: string; role: 'admin' | 'user' | 'viewer' }) => {
  // role is constrained to one of the declared options
})
```

### Configuration

Add an `automations` path to your `tomation.config.ts`:

```typescript
export default {
  meta: { name: 'My App', urls: ['http://localhost:3000'] },
  pom: './pom',
  tests: './tests',
  automations: './automations',
  baseUrl: './',
}
```

### How it works

1. You write an Automation with typed params in a `*.automation.ts` file
2. The compiler extracts parameter metadata (names, types, options) from TypeScript annotations
3. The compiled `.tomation.json` includes an `automations` array with param definitions and steps
4. The browser extension renders a form for the declared params when you select an Automation
5. You fill in values, click Run, and the steps execute with your provided values resolved into `{{paramName}}` placeholders
6. On successful completion, param values are remembered for next time

### Differences from Tests

| | Tests | Automations |
|-|-------|-------------|
| Values | Hardcoded at authoring time | Provided at run-time via form |
| File suffix | `.test.ts` | `.automation.ts` |
| Declaration | `Test('name', fn)` | `Automation('name', fn)` |
| Parameters | None | Typed params object |
| Use case | Regression checks | Reusable user-driven procedures |

## Project Structure

```
packages/
  compiler/    # CLI that compiles .ts POM/test files → .tomation.json
  dsl/         # Runtime stubs + TypeScript types for authoring
  extension/   # Browser extension (Chrome/Firefox) for test execution
examples/
  playground/         # Static HTML apps for testing (deployed to GitHub Pages)
  playground-tests/   # Tomation test scripts for the playground apps
  my-app-tests/       # Example project with login flow tests
```

## Naming Convention

Tests and automations are displayed in the extension using the format:

```
sourceFile: label
```

Where:
- **sourceFile** is the relative path from the project root, with the top-level `tests/` or `automations/` directory stripped and file extensions removed (`.test.ts`, `.automation.ts`, etc.)
- **label** is the name passed to `Test()` or `Automation()`

For example, a test defined in `tests/login.test.ts` with name `'Login with valid credentials'` will display as:

```
login: Login with valid credentials
```

A test in a subfolder `tests/auth/login.test.ts` will display as:

```
auth/login: Login with valid credentials
```

And an automation in `automations/todo.automation.ts` with name `'Add Todo Item'` will display as:

```
todo: Add Todo Item
```

This convention applies consistently across:
- The test list in the extension panel
- The test plan / step checklist view
- The execution log header during a run

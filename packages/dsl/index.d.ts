// @tomationjs/dsl — TypeScript definitions

// --- Matcher / Where Types ---

/**
 * Describes the criteria used to locate an element on the page.
 */
export interface WhereDescriptor {
  id?: string;
  textIs?: string;
  textContains?: string;
  classIncludes?: string;
  placeholder?: string;
  name?: string;
  type?: string;
  value?: string;
  dataAttr?: { name: string; value: string };
  ariaLabel?: string;
  role?: string;
  title?: string;
  hrefContains?: string;
  isDisabled?: boolean;
  isNthElement?: number;
  closestLabel?: { tag: string; text: string };
}

/**
 * Union of all matcher factory return types.
 */
export type WhereMatcher =
  | { textIs: string }
  | { textContains: string }
  | { classIncludes: string }
  | { placeholder: string }
  | { name: string }
  | { type: string }
  | { id: string }
  | { value: string }
  | { dataAttr: { name: string; value: string } }
  | { ariaLabel: string }
  | { role: string }
  | { title: string }
  | { hrefContains: string }
  | { isDisabled: true }
  | { isNthElement: number }
  | { closestLabel: { tag: string; text: string } };

// --- Element Descriptors ---

/** A 1-based index or a symbolic first/last position. */
export type CellIndex = number | 'first' | 'last';

/**
 * How a row or column is identified: a 1-based index (or a named column value
 * from a `const` object, which is a number), a symbolic first/last, or an
 * object narrowing the counted elements by tag.
 */
export type CellSelector = CellIndex | { tag?: string; index: CellIndex };

/**
 * Describes a single named element in the spec output.
 */
export interface ElementDescriptor {
  tag: string;
  label?: string;
  childOf?: string;
  where: WhereDescriptor;
  xpath?: string;
  navigate?: string;
  __el?: true;
  /** Cell at the given row and column selectors. */
  cell(row: CellSelector, column: CellSelector): ElementDescriptor;
  /** Cell in the first row at the given column selector. */
  firstRow(column: CellSelector): ElementDescriptor;
  /** Cell in the last row at the given column selector. */
  lastRow(column: CellSelector): ElementDescriptor;
}

// --- Component Root Placeholder ---

/**
 * The deferred root token (`el`) passed into a Component factory
 * (`Component(({ el }) => { ... })`). It is a tagged stand-in for the
 * Root_Element, resolved per Component_Instance when `.in(root)` is called.
 *
 * An internal locator opts into per-instance root-scoping by chaining
 * `.childOf(el)` against this token; the resulting descriptor compiles to a
 * `scopeRoot` reference rather than a static same-file `childOf`.
 */
export interface RootPlaceholder {
  __rootPlaceholder: true;
}

// --- Element Builders ---

/**
 * Builder chain returned by `is.TAG` access.
 * Supports .where(matcher), .childOf(parent), .as(label) chaining.
 */
export interface ElementBuilder {
  where(matcher: WhereMatcher): ElementBuilder;
  /**
   * Scope this locator beneath a parent. A static same-file element descriptor
   * targets a concrete parent (compiled to `childOf`); the Component factory's
   * `RootPlaceholder` (`el`) opts into deferred per-instance root-scoping
   * (compiled to `scopeRoot` and resolved at `.in(root)` time).
   */
  childOf(parent: ElementDescriptor | RootPlaceholder): ElementBuilder;
  navigate(path: string): ElementBuilder;
  as(label: string): ElementDescriptor;
}

/**
 * Builder for XPath-based elements — returned by Element() or is.ELEMENT().
 * Supports only .as(label).
 */
export interface XPathElementBuilder {
  as(label: string): ElementDescriptor;
}

// --- Step Types ---

export interface PressKeyOptions {
  alt?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/**
 * A discriminated union covering all supported automation action types.
 */
export type Step =
  | { action: "click"; target: string }
  | { action: "type"; target: string; value: string }
  | { action: "typePassword"; target: string; value: string }
  | { action: "select"; target: string; value: string }
  | { action: "assertExists"; target: string }
  | { action: "assertNotExists"; target: string }
  | { action: "assertHasText"; target: string; value: string }
  | { action: "assertThat"; actual: string; expected: string }
  | { action: "assertRequest"; matcher: RequestMatcher; expectation: RequestExpectation }
  | {
      action: "apiCall";
      method: string;
      url: string;
      pageContext: boolean;
      headers?: Record<string, string>;
      jsonBody?: unknown;
      rawBody?: string;
      status?: number | string | Array<number | string>;
      timeoutMs?: number;
      secretNames?: string[];
      saveKey?: string;
      saveJsonPath?: string;
      saveStatusKey?: string;
    }
  | { action: "task"; name: string; params?: Record<string, string> }
  | { action: "navigate"; url: string }
  | { action: "wait"; ms: number }
  | { action: "waitFor"; target: string; gone: boolean }
  | { action: "manual"; description: string }
  | { action: "upload"; target: string; value: string }
  | { action: "pressKey"; key: string; target?: string; options?: PressKeyOptions };

// --- Matcher Factories ---

export declare function innerTextIs(text: string): { textIs: string };
export declare function innerTextContains(text: string): { textContains: string };
export declare function classIncludes(cls: string): { classIncludes: string };
export declare function placeholderIs(ph: string): { placeholder: string };
export declare function nameIs(name: string): { name: string };
export declare function typeIs(type: string): { type: string };
export declare function idIs(id: string): { id: string };
export declare function valueIs(val: string): { value: string };
export declare function dataAttr(name: string, val: string): { dataAttr: { name: string; value: string } };
export declare function ariaLabel(val: string): { ariaLabel: string };
export declare function roleIs(val: string): { role: string };
export declare function titleIs(val: string): { title: string };
export declare function hrefContains(val: string): { hrefContains: string };
export declare function isDisabled(): { isDisabled: true };
export declare function isNthElement(n: number): { isNthElement: number };
export declare function closestLabelIs(tag: string, text: string): { closestLabel: { tag: string; text: string } };

// --- XPath Element Constructor ---

/**
 * Creates an XPath-based element builder.
 * @param xpath - The XPath expression used to locate the element.
 */
export declare function Element(xpath: string): XPathElementBuilder;

// --- `is` Proxy ---

/**
 * The `is` proxy provides an ElementBuilder for every uppercase HTML tag name,
 * plus an `ELEMENT` method for XPath-based element construction.
 */
export declare const is: {
  [TAG in keyof HTMLElementTagNameMap as Uppercase<TAG>]: ElementBuilder;
} & {
  ELEMENT: (xpath: string) => XPathElementBuilder;
};

// --- Context Object ---

/**
 * The `ctx` object provides access to values saved during test execution
 * via SaveText, SaveAttribute, SaveValue, or Save actions.
 *
 * Use `ctx.keyName` anywhere a value is accepted — as an action argument or
 * inside an if-condition. It resolves to the saved value at runtime.
 *
 * @example
 * // As a value argument
 * SaveText(welcomeMessage).as('greeting')
 * Type(ctx.greeting).in(noteInput)
 * AssertHasText(banner, ctx.greeting)
 *
 * @example
 * // In an if-condition
 * SaveText(statusLabel).as('currentStatus')
 * if (ctx.currentStatus === 'Active') {
 *   Click(deactivateButton)
 * }
 */
export declare const ctx: Record<string, string>;

// --- Task, Test, and Automation ---

/**
 * A task builder returned by Task(fn).
 * Callable (for invoking the task from tests) and has .as() for setting a display label.
 */
interface TaskBuilder<P = void> {
  __task: true;
  fn: P extends void ? () => void : (params: P) => void;
  as(label: string): TaskDescriptor<P>;
  (params: P): void;
}

/**
 * A task with a display label (returned by .as()).
 * Callable for invoking the task from tests.
 */
interface TaskDescriptor<P = void> {
  __task: true;
  fn: P extends void ? () => void : (params: P) => void;
  label: string;
  (params: P): void;
}

// Task with no params
export declare function Task(fn: () => void): TaskBuilder<void> & (() => void);
// Task with typed params
export declare function Task<P>(fn: (params: P) => void): TaskBuilder<P> & ((params: P) => void);

/**
 * Declares a named test scenario.
 * @param name - The test name.
 * @param fn - The test function containing steps.
 */
export declare function Test(
  name: string,
  fn: () => void
): { __test: true; name: string; fn: () => void };

// --- Automation ---

/**
 * Constrains Automation param values to supported scalar types.
 */
type AutomationParamValue = string | number | boolean | Date;

/**
 * Descriptor returned by Automation('name', fn).
 */
export interface AutomationDescriptor<P extends Record<string, AutomationParamValue>> {
  __automation: true;
  name: string;
  fn: (params: P) => void;
}

/**
 * Declares a parameterized Automation.
 * @param name - The automation label/name.
 * @param fn - The automation function with a typed params object.
 */
export declare function Automation<P extends Record<string, AutomationParamValue>>(
  name: string,
  fn: (params: P) => void
): AutomationDescriptor<P>;

// --- Component (Component Object Model) ---

/**
 * The context object passed into a Component factory. It carries the deferred
 * Root_Placeholder `el`, which internal locators chain `.childOf(el)` against to
 * opt into per-instance root-scoping.
 */
export interface ComponentContext {
  el: RootPlaceholder;
}

/**
 * Maps a Component's returned members to a Component_Instance.
 *
 * Each `Task`-like Component_Action (a callable `TaskBuilder` / `TaskDescriptor`)
 * is exposed as an invokable preserving its callable signature; the invocation
 * emits a component-tagged, task-shaped step. All other members (internal element
 * locators and anything else returned by the factory) are exposed as-is.
 */
export type ComponentInstance<T> = {
  [K in keyof T]: T[K] extends TaskBuilder<infer P>
    ? (params: P) => any
    : T[K] extends TaskDescriptor<infer P>
      ? (params: P) => any
      : T[K] extends (...args: infer A) => any
        ? (...args: A) => any
        : T[K];
};

/**
 * A Component definition returned by `Component(factory)`.
 *
 * Instantiate it with `.in(root)`, passing an explicit Root_Element descriptor,
 * to obtain a Component_Instance whose actions are invokable and whose
 * `.childOf(el)` locators resolve relative to that root.
 */
export interface ComponentDefinition<T> {
  __component: true;
  rootPlaceholder: RootPlaceholder;
  members: T;
  /**
   * Bind the Component to an explicit Root_Element, resolving the
   * Root_Placeholder for this instance and returning an invokable instance.
   */
  in(root: ElementDescriptor): ComponentInstance<T>;
}

/**
 * Defines a reusable Component (Component Object Model).
 *
 * The factory receives a `{ el }` Root_Placeholder; it declares internal locators
 * with the ordinary element DSL (optionally chaining `.childOf(el)` to opt into
 * per-instance root-scoping) and exposes `Task`-like Component_Actions over them.
 * The returned object's members become the Component_Instance surface after
 * `.in(root)`.
 *
 * @param factory - `({ el }) => ({ ...locators, ...actions })`
 *
 * @example
 * const SearchSelect = Component(({ el }) => {
 *   const trigger = is.BUTTON.where(classIncludes('select-trigger')).childOf(el).as('Open Select')
 *   const choose = Task((params: { query: string }) => {
 *     Click(trigger)
 *   }).as('Choose Option')
 *   return { trigger, choose }
 * })
 * const country = SearchSelect.in(countryField)
 * country.choose({ query: 'Argentina' })
 */
export declare function Component<T>(factory: (ctx: ComponentContext) => T): ComponentDefinition<T>;

// --- Action Stubs ---

export declare function Click(element: ElementDescriptor): any;
export declare function Type(value: string): { in(element: ElementDescriptor): any };
export declare function TypePassword(value: string): { in(element: ElementDescriptor): any };
export declare function Select(value: string): { in(element: ElementDescriptor): any };
export declare function AssertExists(element: ElementDescriptor): any;
export declare function AssertNotExists(element: ElementDescriptor): any;
export declare function AssertHasText(element: ElementDescriptor, text: string): any;

// --- AssertThat ---

export interface AssertThatBuilder {
  isEqual(expected: string): any;
}

export declare function AssertThat(actual: string): AssertThatBuilder;
export declare function Navigate(url: string): any;
export declare function Wait(ms: number): any;
export declare function WaitFor(element: ElementDescriptor): any;
export declare function WaitForGone(element: ElementDescriptor): any;
export declare function Manual(description: string): any;

// --- AssertRequest Types ---

export interface UrlCriterion {
  kind: 'exact' | 'regex' | 'glob';
  value?: string; source?: string; flags?: string; pattern?: string;
}
export interface StatusCriterion {
  kind: 'exact' | 'range'; value?: number; min?: number; max?: number;
}
export interface BodyCriterion {
  kind: 'json' | 'form' | 'raw'; value: unknown;
}
export interface RequestMatcher {
  url?: UrlCriterion;
  method?: string;
  queryParams?: Record<string, string>;
  body?: BodyCriterion;
  status?: StatusCriterion;
}
export interface RequestExpectation {
  kind: 'exists' | 'notMade' | 'count';
  count?: number;
}
export interface AssertRequestBuilder {
  __step: true;
  action: 'assertRequest';
  matcher: RequestMatcher;
  expectation: RequestExpectation;
  method(m: string): AssertRequestBuilder;
  query(pairs: Record<string, string>): AssertRequestBuilder;
  jsonBody(obj: unknown): AssertRequestBuilder;
  formBody(pairs: Record<string, string>): AssertRequestBuilder;
  rawBody(raw: string): AssertRequestBuilder;
  status(s: number | string | { min: number; max: number }): AssertRequestBuilder;
  notMade(): AssertRequestBuilder;
  times(n: number): AssertRequestBuilder;
}
export declare function AssertRequest(url?: string | RegExp | { glob: string }): AssertRequestBuilder;

// --- ApiCall Types ---

export type ApiCallStatus = number | string | Array<number | string>;

export interface ApiCallBuilder {
  __step: true;
  action: 'apiCall';
  url: string;
  pageContext: boolean;
  /** Chain call that sets the HTTP method; valueOf()/toString() return the current method (default 'GET'). */
  method: ((m: string) => ApiCallBuilder) & { valueOf(): string; toString(): string };
  headers(h: Record<string, string>): ApiCallBuilder;
  jsonBody(obj: unknown): ApiCallBuilder;
  rawBody(raw: string): ApiCallBuilder;
  status(s: ApiCallStatus): ApiCallBuilder;
  timeout(ms: number): ApiCallBuilder;
  secret(...names: string[]): ApiCallBuilder;
  save(key: string, jsonPath?: string): ApiCallBuilder;
  saveStatus(key: string): ApiCallBuilder;
  inPage(): ApiCallBuilder;
  /** Plain step descriptor with `method` as a string and only the declared optional fields. */
  toJSON(): Record<string, unknown>;
}
export declare function ApiCall(url: string): ApiCallBuilder;

// --- Conditional ---

/**
 * Conditionally run a group of steps. The condition may reference a task
 * parameter or a saved context value (`ctx.key`). It is the functional-style
 * equivalent of an `if` block and is resolved the same way at runtime.
 *
 * The condition decision is shown as its own row in the execution log.
 *
 * @param condition - A boolean expression over a param or `ctx.key`
 * @param body - Callback containing the steps to run when the condition is met
 *
 * @example
 * When(ctx.status === 'Active', () => {
 *   Click(deactivateButton)
 * })
 *
 * @example
 * When(unreviewed, () => Click(unreviewedCheckbox))
 */
export declare function When(condition: boolean, body: () => void): any;

// --- File Upload ---

export declare function Upload(filePath: string): { in(element: ElementDescriptor): any };

// --- Keyboard Actions ---

/**
 * Press a specific key with optional modifiers.
 * @param key - The key to press (e.g., 'a', 'Enter', 'Tab')
 * @param options - Modifier keys: { alt, ctrl, meta, shift }
 */
export declare function PressKey(key: string, options?: PressKeyOptions): any;

/**
 * Press a key, optionally targeting a specific element.
 * @param key - The key to press
 * @param options - Modifier keys: { alt, ctrl, meta, shift }
 */
export declare function Press(key: string, options?: PressKeyOptions): { in(element: ElementDescriptor): any };

// Shortcut press functions
export declare function PressUp(): any;
export declare function PressDown(): any;
export declare function PressLeft(): any;
export declare function PressRight(): any;
export declare function PressTab(): any;
export declare function PressEnter(): any;
export declare function PressEsc(): any;
export declare function PressSpace(): any;

// --- Save Action Builder ---

/**
 * Builder returned by SaveText/SaveAttribute/SaveValue/Save.
 * Use .as(keyName) to assign the saved value to a context key.
 */
export interface SaveBuilder {
  as(keyName: string): any;
}

// --- Save Actions ---

export declare function SaveText(element: any): SaveBuilder;
export declare function SaveAttribute(element: any, attributeName: string): SaveBuilder;
export declare function SaveValue(element: any): SaveBuilder;
export declare function Save(expression: any): SaveBuilder;

// --- Date Helper Functions ---

export declare function today(format?: string): string;
export declare function tomorrow(format?: string): string;
export declare function yesterday(format?: string): string;
export declare function nextWeek(format?: string): string;
export declare function lastWeek(format?: string): string;
export declare function nextMonth(format?: string): string;
export declare function lastMonth(format?: string): string;
export declare function firstDateOfMonth(offset: number, format?: string): string;
export declare function lastDateOfMonth(offset: number, format?: string): string;

// --- Data Template ---

/**
 * A typed Data template wrapper.
 * Enables typed property access for referencing data values in test steps.
 */
export interface DataTemplate<T> {
  __data: true;
  template: T;
  /**
   * Override the reference name used in compiled data tokens.
   * Returns the same typed template so property access still type-checks.
   */
  as(name: string): DataTemplate<T> & T;
}

/**
 * Declares a reusable data template.
 * @param template - Object with static values and/or Fake generator calls.
 * @param options - Optional configuration (e.g., { seed: 42 } for reproducible values).
 * @returns A typed DataTemplate that provides autocompletion for property access.
 */
export declare function Data<T extends Record<string, any>>(template: T, options?: { seed?: number }): DataTemplate<T> & T;

// --- Fake Generators ---

/**
 * The Fake object provides generator methods that produce placeholder descriptors
 * at compile time, resolved to random values by the extension runtime.
 */
export declare const Fake: {
  /** Generate a random first name. Optionally specify gender. */
  firstName(gender?: 'male' | 'female'): string;
  /** Generate a random last name. */
  lastName(): string;
  /** Generate a random full name (first + last). Optionally specify gender. */
  fullName(gender?: 'male' | 'female'): string;
  /** Generate a random date of birth with optional age constraints and format. */
  dateOfBirth(options?: { minAge?: number; maxAge?: number; format?: string }): string;
  /** Generate a phone number for a specific country format. */
  phone(options?: { country?: 'US' | 'UK' | 'ES' }): string;
  /** Generate an address or address component. */
  address(part?: 'full' | 'street' | 'city' | 'country' | 'zip'): string;
  /** Generate a random email address. */
  email(): string;
  /** Pick a random value from the provided array. */
  oneOf(options: string[]): string;
  /** Generate a random number within optional bounds and precision. */
  number(options?: { min?: number; max?: number; decimals?: number }): number;
  /** Generate a random UUID v4. */
  uuid(): string;
  /** Generate a random sentence. Optionally specify word count range. */
  sentence(options?: { minWords?: number; maxWords?: number }): string;
  /** Generate a random date in the past. Optionally specify how many days back and format. */
  pastDate(options?: { within?: number; format?: string }): string;
  /** Generate a random date in the future. Optionally specify how many days ahead and format. */
  futureDate(options?: { within?: number; format?: string }): string;
  /** Generate a sequential value with optional prefix and zero-padding. */
  sequence(options?: { prefix?: string; pad?: number }): string;
};

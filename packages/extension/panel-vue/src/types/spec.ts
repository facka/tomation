import type { StepCondition, TableCellAccessor } from './store';

/** A compiled navigate hop (see the compiler's navigate-parser). */
export interface NavigateStep {
  step: string;
  index?: number;
}

export interface PageElement {
  tag: string;
  label?: string;
  where?: Record<string, string>;
  xpath?: string;
  childOf?: string;
  scopeRoot?: string;
  navigate?: NavigateStep[];
}

export interface Step {
  action: string;
  target?: string;
  // Usually a string; for Save() with a date-helper/runtime-template argument
  // the compiled value is a descriptor object. `valueText` carries the raw
  // expression source (e.g. "today()") for display in those cases.
  value?: string | Record<string, unknown>;
  valueText?: string;
  url?: string;
  ms?: number;
  description?: string;
  name?: string; // for task action
  params?: Record<string, unknown>;
  // Component marker (COM): a task-step flattened from a Component_Action carries
  // `isComponent: true` and its `componentName`, so the Test Plan preview can
  // render it as a collapsible component group. Absent on plain POM tasks.
  isComponent?: boolean;
  componentName?: string;
  gone?: boolean;
  contextKey?: string;
  // Conditional (if / When) steps
  condition?: StepCondition;
  then?: Step[];
  // Present on table-cell steps: the structured cell accessor.
  accessor?: TableCellAccessor;
}

export interface Param {
  name: string;
  type: 'string' | 'number' | 'date' | 'enum' | 'boolean';
  optional?: boolean;
  defaultValue?: string;
  options?: string[];
}

export interface TestEntry {
  name: string;
  steps: Step[];
  sourceFile?: string;
}

export interface AutomationEntry {
  name: string;
  steps: Step[];
  params: Param[];
  sourceFile?: string;
}

export interface SpecMeta {
  name?: string;
  description?: string;
  compilerVersion?: string;
  urls?: string[];
  url?: string;
}

export interface Spec {
  format: string;
  version: number;
  meta?: SpecMeta;
  pageElements: Record<string, PageElement>;
  tasks: Record<string, { steps: Step[]; label?: string }>;
  tests: TestEntry[];
  automations?: AutomationEntry[];
}

export interface SpecEntry {
  id: string;
  filename: string;
  loadedAt: string;
  spec: Spec;
}

/**
 * A user-created copy of an automation, saved under its own label with its
 * own parameter values. Does not modify the source spec.
 */
export interface AutomationInstance {
  id: string;
  sourceAutomationName: string;
  label: string;
  params: Record<string, unknown>;
  createdAt: string;
}

export interface Project {
  host: string;
  name: string;
  specs: SpecEntry[];
  lastUsed: string;
  savedParams?: Record<string, Record<string, unknown>>;
  favourites?: Record<string, boolean>;
  instances?: AutomationInstance[];
}

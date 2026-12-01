import { reactive, computed } from 'vue';
import type {
  ViewName,
  StepStatus,
  Runnable,
  RunConfig,
  LogEntry,
  StoreState,
  CapturedRequest,
} from '../types/store';
import type { Spec, SpecEntry, Project, Param } from '../types/spec';
import type { StepPlanEntry } from '../types/messages';
import { filterTests } from '../logic/filterTests';
import { sortAutomationsWithFavourites } from '../logic/sortFavourites';
import { isPlaygroundUrl } from '../logic/browserApi';
import { api } from '../logic/browserApi';

// --- Helpers ---

function generateUUID(): string {
  const template = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx';
  return template.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function storageGet(key: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    api.storage.local.get(key, (items) => resolve(items));
  });
}

function storageSet(items: Record<string, unknown>): Promise<void> {
  return new Promise((resolve) => {
    api.storage.local.set(items, () => resolve());
  });
}

function getProject(hostname: string): Promise<Project | null> {
  return storageGet(hostname).then((result) => {
    return (result[hostname] as Project) || null;
  });
}

function saveProject(hostname: string, project: Project): Promise<void> {
  const data: Record<string, unknown> = {};
  data[hostname] = project;
  return storageSet(data);
}

// --- State ---

const state = reactive<StoreState>({
  currentView: 'home',
  currentHostname: null,
  currentProject: null,
  currentSpec: null,
  currentRunnable: null,

  activeTab: 'tests',
  favourites: {},
  searchQuery: '',

  isRunning: false,
  isPaused: false,
  runConfig: null,
  logEntries: [],
  networkRequests: {},
  networkCapturePending: false,
  runSummary: null,
  runStartedAt: null,
  contextStore: {},
  automationParams: null,
  resolvedTestData: null,
  resolvedDataSeeds: null,

  playgroundPromptDismissed: false,
  lastKnownTabUrl: null,
  errorMessage: null,

  liveReload: { active: false, port: null, error: null },
});

// --- Getters ---

const filteredTests = computed(() => {
  if (!state.currentProject) return [];
  const allTests = state.currentProject.specs.flatMap((s) => s.spec.tests);
  if (!state.searchQuery) return allTests;
  const matchingNames = filterTests(
    allTests.map((t) => t.name),
    state.searchQuery,
  );
  return allTests.filter((t) => matchingNames.includes(t.name));
});

const filteredAutomations = computed(() => {
  if (!state.currentProject) return [];
  const allAutos = state.currentProject.specs.flatMap((s) => s.spec.automations ?? []);
  if (!state.searchQuery) return allAutos;
  const matchingNames = filterTests(
    allAutos.map((a) => a.name),
    state.searchQuery,
  );
  return allAutos.filter((a) => matchingNames.includes(a.name));
});

const sortedAutomations = computed(() => {
  return sortAutomationsWithFavourites(filteredAutomations.value, state.favourites);
});

const isPlaygroundDetected = computed(() => {
  return isPlaygroundUrl(state.lastKnownTabUrl);
});

const showPlaygroundPrompt = computed(() => {
  return (
    isPlaygroundDetected.value &&
    !state.currentProject &&
    !state.playgroundPromptDismissed
  );
});

// --- Actions ---

function setView(view: ViewName): void {
  state.currentView = view;
}

async function loadSpec(hostname: string, filename: string, spec: Spec): Promise<void> {
  let project = await getProject(hostname);

  if (!project) {
    project = {
      host: hostname,
      name: hostname,
      specs: [],
      lastUsed: new Date().toISOString(),
    };
  }

  const existingIndex = project.specs.findIndex((s) => s.filename === filename);

  if (existingIndex >= 0) {
    project.specs[existingIndex].loadedAt = new Date().toISOString();
    project.specs[existingIndex].spec = spec;
  } else {
    project.specs.push({
      id: generateUUID(),
      filename,
      loadedAt: new Date().toISOString(),
      spec,
    });
  }

  project.lastUsed = new Date().toISOString();
  await saveProject(hostname, project);

  state.currentHostname = hostname;
  state.currentProject = project;
  state.currentSpec = project.specs[existingIndex >= 0 ? existingIndex : project.specs.length - 1];

  // Load favourites from project
  state.favourites = project.favourites ?? {};
}

/**
 * Remove a spec from the current project. If it was the active spec,
 * falls back to another loaded spec (or back to the home/landing view).
 */
async function removeSpec(hostname: string, filename: string): Promise<void> {
  const project = await getProject(hostname);
  if (!project) return;

  project.specs = project.specs.filter((s) => s.filename !== filename);
  project.lastUsed = new Date().toISOString();
  await saveProject(hostname, project);

  state.currentProject = project;

  if (state.currentSpec?.filename === filename) {
    disableLiveReload();
    state.currentSpec = project.specs[0] ?? null;
    if (!state.currentSpec) {
      state.currentView = 'home';
    }
  }
}

let liveReloadTimer: ReturnType<typeof setInterval> | null = null;
let liveReloadVersion: number | null = null;

/**
 * Poll the `tomation watch` dev server for spec changes and hot-swap the
 * current spec in place whenever the server reports a new version.
 */
function enableLiveReload(port: number, intervalMs = 1500): void {
  disableLiveReload();
  state.liveReload = { active: true, port, error: null };
  liveReloadVersion = null;

  const poll = async () => {
    try {
      const res = await fetch(`http://localhost:${port}/spec`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { version: number; spec: Spec };
      state.liveReload.error = null;

      if (liveReloadVersion === null) {
        liveReloadVersion = data.version;
        return;
      }

      if (data.version !== liveReloadVersion) {
        liveReloadVersion = data.version;
        if (state.currentHostname && state.currentSpec) {
          await loadSpec(state.currentHostname, state.currentSpec.filename, data.spec);
        }
      }
    } catch (err) {
      state.liveReload.error = err instanceof Error ? err.message : 'Connection failed';
    }
  };

  poll();
  liveReloadTimer = setInterval(poll, intervalMs);
}

function disableLiveReload(): void {
  if (liveReloadTimer) {
    clearInterval(liveReloadTimer);
    liveReloadTimer = null;
  }
  liveReloadVersion = null;
  state.liveReload = { active: false, port: null, error: null };
}

function setProject(project: Project | null): void {
  state.currentProject = project;
  if (project) {
    state.favourites = project.favourites ?? {};
  }
}

function setHostname(hostname: string | null): void {
  state.currentHostname = hostname;
}

function selectRunnable(specEntry: SpecEntry, runnable: Runnable): void {
  state.currentSpec = specEntry;
  state.currentRunnable = runnable;
  // Resolved test data belongs to the run that produced it. Selecting another
  // runnable must not keep showing the previous run's values.
  state.resolvedTestData = null;
  state.resolvedDataSeeds = null;
}

function clearRunnable(): void {
  state.currentRunnable = null;
  state.resolvedTestData = null;
  state.resolvedDataSeeds = null;
}

function toggleFavourite(automationName: string): void {
  if (state.favourites[automationName]) {
    delete state.favourites[automationName];
  } else {
    state.favourites[automationName] = true;
  }

  // Persist favourites
  if (state.currentHostname) {
    saveFavourites(state.currentHostname, { ...state.favourites });
  }
}

function startRun(config: RunConfig, params?: Record<string, unknown>): void {
  state.isRunning = true;
  state.isPaused = false;
  state.runConfig = config;
  state.logEntries = [];
  state.networkRequests = {};
  // Assume capture attaches on run start; the run lifecycle flips this false on
  // completion. While true, per-step counts render a loading placeholder.
  state.networkCapturePending = true;
  state.runSummary = null;
  state.runStartedAt = Date.now();
  state.contextStore = {};
  state.automationParams = params ?? null;
  // Clear the previous run's resolved Data. The background only sends
  // DATA_RESOLVED when the run's test/automation declares Data, so without this
  // a run with no Data (or one that fails before resolving) would keep showing
  // the last run's values. A run that does declare Data repopulates it on start.
  state.resolvedTestData = null;
  state.resolvedDataSeeds = null;
  state.currentView = 'run';
}

function setStepPlan(steps: StepPlanEntry[]): void {
  state.logEntries = steps.map((step, index) => ({
    stepIndex: index,
    status: 'queued' as StepStatus,
    action: step.action,
    target: step.target,
    value: step.value,
    taskPath: step.taskPath,
    taskDepth: step.taskDepth,
    condition: step.condition,
    taken: step.taken,
    ms: step.ms,
    accessor: step.accessor,
    httpMethod: step.httpMethod,
    httpUrl: step.httpUrl,
    resolvedActual: step.actual,
    resolvedExpected: step.expected,
  }));
}

function setStepStatus(stepIndex: number, status: StepStatus, meta?: Partial<LogEntry>): void {
  let entry = state.logEntries[stepIndex];
  // Runtime may splice steps (e.g. context-based conditionals) that were not part
  // of the initial plan. Create a log entry on demand so those steps stay visible.
  if (!entry) {
    entry = {
      stepIndex,
      status,
      action: meta?.action ?? '',
    };
    state.logEntries[stepIndex] = entry;
  }
  entry.status = status;
  if (meta) {
    if (meta.action !== undefined) entry.action = meta.action;
    if (meta.target !== undefined) entry.target = meta.target;
    if (meta.value !== undefined) entry.value = meta.value;
    if (meta.error !== undefined) entry.error = meta.error;
    if (meta.retryAttempt !== undefined) entry.retryAttempt = meta.retryAttempt;
    if (meta.taskPath !== undefined) entry.taskPath = meta.taskPath;
    if (meta.taskDepth !== undefined) entry.taskDepth = meta.taskDepth;
    if (meta.resolvedContext !== undefined) entry.resolvedContext = meta.resolvedContext;
    if (meta.condition !== undefined) entry.condition = meta.condition;
    if (meta.taken !== undefined) entry.taken = meta.taken;
    if (meta.findTrace !== undefined) entry.findTrace = meta.findTrace;
    if (meta.ms !== undefined) entry.ms = meta.ms;
    if (meta.accessor !== undefined) entry.accessor = meta.accessor;
    if (meta.matcher !== undefined) entry.matcher = meta.matcher;
    if (meta.expectation !== undefined) entry.expectation = meta.expectation;
    if (meta.matchCount !== undefined) entry.matchCount = meta.matchCount;
    if (meta.httpMethod !== undefined) entry.httpMethod = meta.httpMethod;
    if (meta.httpUrl !== undefined) entry.httpUrl = meta.httpUrl;
    if (meta.pageContext !== undefined) entry.pageContext = meta.pageContext;
    if (meta.statusCode !== undefined) entry.statusCode = meta.statusCode;
    if (meta.statusText !== undefined) entry.statusText = meta.statusText;
    if (meta.elapsedMs !== undefined) entry.elapsedMs = meta.elapsedMs;
    if (meta.headers !== undefined) entry.headers = meta.headers;
    if (meta.bodyPreview !== undefined) entry.bodyPreview = meta.bodyPreview;
    if (meta.bodyTruncated !== undefined) entry.bodyTruncated = meta.bodyTruncated;
    if (meta.contextKey !== undefined) entry.contextKey = meta.contextKey;
    if (meta.savedValue !== undefined) entry.savedValue = meta.savedValue;
    if (meta.resolvedActual !== undefined) entry.resolvedActual = meta.resolvedActual;
    if (meta.resolvedExpected !== undefined) entry.resolvedExpected = meta.resolvedExpected;
  }
}

/**
 * Store a captured network request under its attributed step group.
 * Attributed requests are keyed by String(stepIndex); requests with a null
 * step index fall under the literal 'unattributed' group. Each group array is
 * kept sorted ascending by `initiatedAt`.
 */
function addNetworkRequest(request: CapturedRequest): void {
  const groupKey = request.stepIndex == null ? 'unattributed' : String(request.stepIndex);
  const group = state.networkRequests[groupKey] ?? (state.networkRequests[groupKey] = []);
  // Insert keeping the group sorted by initiatedAt (ascending).
  let insertAt = group.length;
  for (let i = 0; i < group.length; i++) {
    if (group[i].initiatedAt > request.initiatedAt) {
      insertAt = i;
      break;
    }
  }
  group.splice(insertAt, 0, request);
}

/**
 * Number of captured requests attributed to a given step index. Returns 0 when
 * the step has no captured requests (so callers render no count / no entry).
 */
function networkRequestCount(stepIndex: number): number {
  return state.networkRequests[String(stepIndex)]?.length ?? 0;
}

function setRunComplete(summary: { total: number; passed: number; failed: number; stopped?: boolean; reason?: string }): void {
  state.isRunning = false;
  state.isPaused = false;
  state.networkCapturePending = false;
  const durationMs = state.runStartedAt !== null ? Date.now() - state.runStartedAt : undefined;
  state.runSummary = { ...summary, durationMs };
}

/**
 * Mark the current run as manually stopped. Records a failed summary with a
 * "manually stopped" reason based on the steps executed so far.
 */
function markManuallyStopped(): void {
  const entries = state.logEntries;
  const total = entries.length;
  const passed = entries.filter((e) => e.status === 'pass').length;
  // Any step not passed counts as failed when the run is manually stopped.
  const failed = Math.max(1, total - passed);
  state.isRunning = false;
  state.isPaused = false;
  state.networkCapturePending = false;
  state.runSummary = {
    total,
    passed,
    failed,
    stopped: true,
    reason: 'manually stopped',
    durationMs: state.runStartedAt !== null ? Date.now() - state.runStartedAt : undefined,
  };
}

function setPaused(paused: boolean): void {
  state.isPaused = paused;
}

function stopRun(): void {
  state.isRunning = false;
  state.isPaused = false;
}

function updateContext(key: string, value: unknown): void {
  state.contextStore[key] = value;
}

function setContextStore(store: Record<string, unknown>): void {
  state.contextStore = store;
}

function setResolvedTestData(data: Record<string, unknown> | null, seeds?: Record<string, number>): void {
  state.resolvedTestData = data;
  state.resolvedDataSeeds = seeds || null;
}

function setActiveTab(tab: 'tests' | 'automations' | 'lab'): void {
  state.activeTab = tab;
  // Persist active tab to storage
  storageSet({ home_active_tab: tab }).catch((err) => {
    console.error('saveActiveTab: failed to write active tab:', err);
  });
}

function setSearchQuery(query: string): void {
  state.searchQuery = query;
}

// --- Persistence Helpers ---

async function saveFavourites(
  hostname: string,
  favourites: Record<string, boolean>,
): Promise<void> {
  try {
    let project = await getProject(hostname);
    if (!project) {
      project = {
        host: hostname,
        name: hostname,
        specs: [],
        lastUsed: new Date().toISOString(),
      };
    }
    project.favourites = favourites;
    await saveProject(hostname, project);
  } catch (err) {
    console.error('saveFavourites: failed to write favourites for "' + hostname + '":', err);
  }
}

// --- Test Plan Config Persistence ---

const VALID_SPEEDS = ['FAST', 'NORMAL', 'SLOW'] as const;

const DEFAULT_TEST_PLAN_CONFIG: RunConfig = {
  allowContinueOnFailure: false,
  allowRetryOnFailure: false,
  executionSpeed: 'NORMAL',
};

/**
 * Persist a test plan configuration to storage.
 * Storage key format: "config:<specId>:<runnableIndex>"
 */
async function saveTestPlanConfig(
  specId: string,
  runnableIndex: number,
  config: RunConfig,
): Promise<void> {
  const key = `config:${specId}:${runnableIndex}`;
  const data: Record<string, unknown> = {};
  data[key] = config;
  try {
    await storageSet(data);
  } catch (err) {
    console.error('saveTestPlanConfig: failed to write config for key "' + key + '":', err);
  }
}

/**
 * Load a persisted test plan configuration from storage.
 * Returns null if missing; returns defaults if stored value has invalid shape.
 */
async function getTestPlanConfig(
  specId: string,
  runnableIndex: number,
): Promise<RunConfig | null> {
  const key = `config:${specId}:${runnableIndex}`;
  try {
    const result = await storageGet(key);
    const stored = result[key] as Record<string, unknown> | undefined;

    if (!stored || typeof stored !== 'object') {
      return null;
    }

    // Validate shape
    if (
      typeof stored.allowContinueOnFailure !== 'boolean' ||
      typeof stored.allowRetryOnFailure !== 'boolean' ||
      typeof stored.executionSpeed !== 'string' ||
      !(VALID_SPEEDS as readonly string[]).includes(stored.executionSpeed)
    ) {
      console.warn(
        'getTestPlanConfig: stored config has invalid shape for key "' + key + '", returning defaults',
      );
      return { ...DEFAULT_TEST_PLAN_CONFIG };
    }

    return {
      allowContinueOnFailure: stored.allowContinueOnFailure,
      allowRetryOnFailure: stored.allowRetryOnFailure,
      executionSpeed: stored.executionSpeed as RunConfig['executionSpeed'],
    };
  } catch {
    return null;
  }
}

// --- Data Seeds Persistence ---

/**
 * Persist data seeds for a test plan.
 * Storage key format: "dataSeeds:<specId>:<runnableIndex>"
 */
async function saveDataSeeds(
  specId: string,
  runnableIndex: number,
  seeds: Record<string, number | null>,
): Promise<void> {
  const key = `dataSeeds:${specId}:${runnableIndex}`;
  const data: Record<string, unknown> = {};
  data[key] = seeds;
  try {
    await storageSet(data);
  } catch (err) {
    console.error('saveDataSeeds: failed to write for key "' + key + '":', err);
  }
}

/**
 * Load persisted data seeds for a test plan.
 * Returns null if missing.
 */
async function getDataSeeds(
  specId: string,
  runnableIndex: number,
): Promise<Record<string, number | null> | null> {
  const key = `dataSeeds:${specId}:${runnableIndex}`;
  try {
    const result = await storageGet(key);
    const stored = result[key] as Record<string, number | null> | undefined;
    if (!stored || typeof stored !== 'object') return null;
    return stored;
  } catch {
    return null;
  }
}

// --- Param Persistence ---

/**
 * Persist the last-used parameter values for an Automation.
 * Stores params inside the project object at project.savedParams[automationName].
 */
async function saveParamValues(
  hostname: string,
  automationName: string,
  params: Record<string, unknown>,
): Promise<void> {
  try {
    let project = await getProject(hostname);
    if (!project) {
      project = {
        host: hostname,
        name: hostname,
        specs: [],
        lastUsed: new Date().toISOString(),
      };
    }
    if (!project.savedParams) {
      project.savedParams = {};
    }
    project.savedParams[automationName] = params;
    await saveProject(hostname, project);

    // Update in-memory state so the form reflects saved params immediately
    if (state.currentProject && state.currentHostname === hostname) {
      if (!state.currentProject.savedParams) {
        state.currentProject.savedParams = {};
      }
      state.currentProject.savedParams[automationName] = params;
    }
  } catch (err) {
    console.error('saveParamValues: failed to write params for "' + automationName + '":', err);
  }
}

/**
 * Load saved parameter values for an Automation from project storage.
 * Returns null if no stored values exist or on read failure.
 */
async function loadParamValues(
  hostname: string,
  automationName: string,
): Promise<Record<string, unknown> | null> {
  try {
    const project = await getProject(hostname);
    if (project?.savedParams?.[automationName]) {
      return project.savedParams[automationName];
    }
    return null;
  } catch (err) {
    console.error('loadParamValues: failed to read params for "' + automationName + '":', err);
    return null;
  }
}

/**
 * Create a labeled copy ("instance") of an automation, saved separately from
 * the source spec, with its own parameter values.
 */
async function duplicateAutomation(
  hostname: string,
  sourceAutomationName: string,
  label: string,
  params: Record<string, unknown>,
): Promise<void> {
  try {
    let project = await getProject(hostname);
    if (!project) {
      project = {
        host: hostname,
        name: hostname,
        specs: [],
        lastUsed: new Date().toISOString(),
      };
    }
    if (!project.instances) {
      project.instances = [];
    }
    project.instances.push({
      id: generateUUID(),
      sourceAutomationName,
      label,
      params: { ...params },
      createdAt: new Date().toISOString(),
    });
    await saveProject(hostname, project);

    if (state.currentProject && state.currentHostname === hostname) {
      state.currentProject.instances = project.instances;
    }
  } catch (err) {
    console.error('duplicateAutomation: failed to save copy "' + label + '":', err);
  }
}

/**
 * Delete a previously created automation instance (copy).
 */
async function deleteInstance(hostname: string, instanceId: string): Promise<void> {
  try {
    const project = await getProject(hostname);
    if (!project || !project.instances) return;
    project.instances = project.instances.filter((inst) => inst.id !== instanceId);
    await saveProject(hostname, project);

    if (state.currentProject && state.currentHostname === hostname) {
      state.currentProject.instances = project.instances;
    }
  } catch (err) {
    console.error('deleteInstance: failed to remove instance "' + instanceId + '":', err);
  }
}

/**
 * Persist parameter values for a specific automation instance (copy).
 */
async function saveInstanceParamValues(
  hostname: string,
  instanceId: string,
  params: Record<string, unknown>,
): Promise<void> {
  try {
    const project = await getProject(hostname);
    if (!project || !project.instances) return;
    const instance = project.instances.find((inst) => inst.id === instanceId);
    if (!instance) return;
    instance.params = params;
    await saveProject(hostname, project);

    if (state.currentProject && state.currentHostname === hostname) {
      state.currentProject.instances = project.instances;
    }
  } catch (err) {
    console.error('saveInstanceParamValues: failed to write params for instance "' + instanceId + '":', err);
  }
}

// --- Required Params Helper ---

/**
 * Returns true if any non-optional parameter has no saved value.
 * A param is considered "without value" if savedValues is null,
 * or the param's name is not in savedValues, or its value is undefined/null/empty string.
 */
function hasRequiredParamsWithoutValues(
  params: Param[],
  savedValues: Record<string, unknown> | null,
): boolean {
  for (const param of params) {
    if (param.optional === true) continue;
    if (
      !savedValues ||
      savedValues[param.name] === undefined ||
      savedValues[param.name] === null ||
      savedValues[param.name] === ''
    ) {
      return true;
    }
  }
  return false;
}

// --- Init helpers ---

async function loadPersistedState(hostname: string): Promise<void> {
  // Load favourites
  try {
    const project = await getProject(hostname);
    if (project?.favourites) {
      state.favourites = project.favourites;
    }
  } catch {
    // silent fail
  }

  // Load active tab
  try {
    const result = await storageGet('home_active_tab');
    const tab = result['home_active_tab'];
    if (tab === 'tests' || tab === 'automations' || tab === 'lab') {
      state.activeTab = tab as 'tests' | 'automations' | 'lab';
    }
  } catch {
    // silent fail
  }
}

/**
 * Load the full project from extension storage for a given hostname.
 * Restores currentProject, currentSpec, favourites, and active tab.
 */
async function loadProjectFromStorage(hostname: string): Promise<void> {
  try {
    const project = await getProject(hostname);
    if (project) {
      state.currentProject = project;
      state.favourites = project.favourites ?? {};

      // Set current spec to the most recently loaded one
      if (project.specs.length > 0) {
        const sorted = [...project.specs].sort(
          (a, b) => new Date(b.loadedAt).getTime() - new Date(a.loadedAt).getTime(),
        );
        state.currentSpec = sorted[0];
      }
    }
  } catch {
    // silent fail - panel starts in landing page state
  }

  // Restore active tab preference
  try {
    const result = await storageGet('home_active_tab');
    const tab = result['home_active_tab'];
    if (tab === 'tests' || tab === 'automations' || tab === 'lab') {
      state.activeTab = tab as 'tests' | 'automations' | 'lab';
    }
  } catch {
    // silent fail
  }
}

/**
 * Rehydrate the network log for a persisted (reopened) run.
 *
 * Reads the `RunResultsRecord` stored under the top-level `runResults`
 * namespace (`runId -> RunResultsRecord`) and dispatches each captured request
 * back through `addNetworkRequest` — the exact same grouping used by live
 * capture — so `LogContainer` re-renders the network entries grouped by step
 * (Req 10.3). No transformation is applied to the stored records, so the
 * captured values are restored byte-for-byte identical to what was persisted
 * (Req 11.4).
 */
async function rehydrateRunResults(runId: string): Promise<void> {
  try {
    const result = await storageGet('runResults');
    const namespace = result['runResults'] as
      | Record<string, { capturedRequests?: CapturedRequest[] }>
      | undefined;
    const record = namespace?.[runId];
    if (!record) return; // Nothing persisted for this run — nothing to rehydrate.

    // Reset first so reopening the same run is idempotent.
    state.networkRequests = {};
    for (const req of record.capturedRequests ?? []) {
      addNetworkRequest(req);
    }
    // A reopened run is complete: per-step counts are final, not placeholders.
    state.networkCapturePending = false;
  } catch (err) {
    console.error('rehydrateRunResults: failed to read run results for "' + runId + '":', err);
  }
}

// --- Export ---

export function useStore() {
  return {
    state,

    // Getters
    filteredTests,
    filteredAutomations,
    sortedAutomations,
    isPlaygroundDetected,
    showPlaygroundPrompt,

    // Actions
    setView,
    loadSpec,
    removeSpec,
    enableLiveReload,
    disableLiveReload,
    setProject,
    setHostname,
    selectRunnable,
    clearRunnable,
    toggleFavourite,
    startRun,
    setStepPlan,
    setStepStatus,
    setRunComplete,
    addNetworkRequest,
    networkRequestCount,
    markManuallyStopped,
    setPaused,
    stopRun,
    updateContext,
    setContextStore,
    setResolvedTestData,
    setActiveTab,
    setSearchQuery,

    // Init
    loadPersistedState,
    loadProjectFromStorage,
    rehydrateRunResults,

    // Persistence
    saveTestPlanConfig,
    getTestPlanConfig,
    saveDataSeeds,
    getDataSeeds,
    saveParamValues,
    loadParamValues,
    duplicateAutomation,
    deleteInstance,
    saveInstanceParamValues,
    hasRequiredParamsWithoutValues,
  };
}

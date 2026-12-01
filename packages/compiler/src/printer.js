'use strict';

/**
 * printStatusArg(status)
 *
 * Prints the argument of `.status(...)` for a compiled status criterion.
 *   { kind: 'exact', value: 200 }       -> 200
 *   { kind: 'range', min: 400, max: 499 } -> "4xx"   (class range)
 *   { kind: 'range', min: 200, max: 250 } -> {"min":200,"max":250}
 *   { kind: 'list', items: [200, "4xx"] } -> [200,"4xx"]
 *
 * Returns the source text, or null when the criterion shape is not recognised.
 */
function printStatusArg(status) {
  if (!status || typeof status !== 'object') return null;

  if (status.kind === 'exact') {
    return JSON.stringify(status.value);
  }

  if (status.kind === 'range') {
    if (status.min % 100 === 0 && status.max === status.min + 99 && status.min >= 100 && status.min <= 500) {
      return JSON.stringify(String(status.min / 100) + 'xx');
    }
    return JSON.stringify({ min: status.min, max: status.max });
  }

  if (status.kind === 'list' && Array.isArray(status.items)) {
    return JSON.stringify(status.items);
  }

  return null;
}

/**
 * printApiCallStep(step)
 *
 * Prints a compiled `apiCall` step as DSL source in the fluent form, one chained
 * method per present field. Literals are printed with JSON.stringify, which is
 * valid DSL literal syntax.
 *
 * Returns { ok: true, source } on success.
 * Returns { ok: false, error } when the input is not an apiCall step or lacks
 * a method or url.
 *
 * Validates: Requirements 8.2, 8.6
 */
function printApiCallStep(step) {
  if (!step || typeof step !== 'object' || step.action !== 'apiCall' || !step.method || !step.url) {
    return { ok: false, error: 'printApiCallStep: input must be a compiled apiCall step with method and url' };
  }

  var parts = ['ApiCall(' + JSON.stringify(step.url) + ')'];

  if (step.method !== 'GET') parts.push('.method(' + JSON.stringify(step.method) + ')');
  if (step.headers !== undefined) parts.push('.headers(' + JSON.stringify(step.headers) + ')');
  if (step.jsonBody !== undefined) parts.push('.jsonBody(' + JSON.stringify(step.jsonBody) + ')');
  if (step.rawBody !== undefined) parts.push('.rawBody(' + JSON.stringify(step.rawBody) + ')');

  if (step.status !== undefined) {
    var statusArg = printStatusArg(step.status);
    if (statusArg === null) {
      return { ok: false, error: 'printApiCallStep: unrecognised status criterion' };
    }
    parts.push('.status(' + statusArg + ')');
  }

  if (step.timeoutMs !== undefined) parts.push('.timeout(' + JSON.stringify(step.timeoutMs) + ')');

  if (step.secretNames !== undefined) {
    parts.push('.secret(' + step.secretNames.map(function (n) { return JSON.stringify(n); }).join(', ') + ')');
  }

  if (step.saveKey !== undefined) {
    parts.push(step.saveJsonPath !== undefined
      ? '.save(' + JSON.stringify(step.saveKey) + ', ' + JSON.stringify(step.saveJsonPath) + ')'
      : '.save(' + JSON.stringify(step.saveKey) + ')');
  }

  if (step.saveStatusKey !== undefined) parts.push('.saveStatus(' + JSON.stringify(step.saveStatusKey) + ')');
  if (step.pageContext) parts.push('.inPage()');

  return { ok: true, source: parts.join('\n  ') };
}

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

module.exports = { printApiCallStep, printAssertThatStep, printStatusArg };

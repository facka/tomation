// background.js — service worker / orchestrator
// Implementation: Tasks 14, 15
try { importScripts('storage.js'); } catch (e) { /* Node.js test environment */ }
try { importScripts('faker.js'); } catch (e) { /* Node.js test environment */ }
try { importScripts('networkCapture.js'); } catch (e) { /* Node.js test environment */ }
var api = typeof browser !== 'undefined' ? browser : chrome;

// Network-capture pure helpers bridge.
// At runtime the worker loads networkCapture.js via importScripts, exposing the
// helpers as globals. In the Node test environment importScripts throws (caught
// above), so we require the module. `_nc` resolves the helpers in both contexts;
// bare globals are used as a final fallback when neither path is available.
var _nc = (function () {
  if (typeof require !== 'undefined') {
    try { return require('./networkCapture'); } catch (e) { /* fall through */ }
  }
  return null;
})();
function _ncFn(name) {
  if (_nc && typeof _nc[name] === 'function') return _nc[name];
  if (typeof self !== 'undefined' && typeof self[name] === 'function') return self[name];
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  return null;
}

// Open side panel when the extension icon is clicked (Chrome/Edge only)
if (api.sidePanel && api.sidePanel.setPanelBehavior) {
  api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch(function () { /* ignore if unsupported */ });
}

/**
 * Safely send a message to the panel via runtime.sendMessage.
 * Catches "Could not establish connection" errors that occur when
 * the panel is not open/connected.
 *
 * @param {object} msg - The message to send
 */
function safeSendMessage(msg) {
  try {
    api.runtime.sendMessage(msg).catch(function (err) {
      console.log(
        '[tomation] sendMessage failed: ' + (err.message || err) + '\n' +
        'Possible reason: The side panel or popup is not open, or the extension context was invalidated.\n' +
        'Suggested solutions:\n' +
        '  1. Open the extension side panel and try again.\n' +
        '  2. Reload the page to re-establish the content script connection.\n' +
        '  3. Reload the extension from chrome://extensions if the context was invalidated.'
      );
    });
  } catch (e) {
    console.log(
      '[tomation] sendMessage threw synchronously: ' + (e.message || e) + '\n' +
      'Possible reason: The extension runtime is no longer available (e.g., extension was updated or disabled).\n' +
      'Suggested solutions:\n' +
      '  1. Reload the extension from the extensions page.\n' +
      '  2. Reload the page to restore the connection.\n' +
      '  3. Close and reopen the browser if the issue persists.'
    );
  }
}

/**
 * Generate a random alphanumeric string of the given length.
 * @param {number} [len=8] - Length of the random string
 * @returns {string}
 */
function generateRandom(len) {
  if (len === undefined) len = 8;
  var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var result = '';
  for (var i = 0; i < len; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

/**
 * Format a Date using token substitution.
 * Tokens: YYYY, MM, DD, M, D. Everything else is literal.
 * @param {Date} date
 * @param {string} [formatStr='YYYY-MM-DD']
 * @returns {string}
 */
function formatDate(date, formatStr) {
  if (formatStr === undefined) formatStr = 'YYYY-MM-DD';
  var year = date.getFullYear();
  var month = date.getMonth() + 1;
  var day = date.getDate();

  // Ordered from longest token to shortest to avoid partial matches
  var tokens = {
    'YYYY': String(year),
    'MM': (month < 10 ? '0' : '') + month,
    'DD': (day < 10 ? '0' : '') + day,
    'M': String(month),
    'D': String(day)
  };

  var result = '';
  var i = 0;
  while (i < formatStr.length) {
    var matched = false;
    // Try each token from longest to shortest
    var tokenNames = ['YYYY', 'MM', 'DD', 'M', 'D'];
    for (var t = 0; t < tokenNames.length; t++) {
      var token = tokenNames[t];
      if (formatStr.substr(i, token.length) === token) {
        result += tokens[token];
        i += token.length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      // Check if this is an alphabetic sequence (potential unrecognized token)
      var ch = formatStr.charAt(i);
      if (ch >= 'A' && ch <= 'Z' || ch >= 'a' && ch <= 'z') {
        // Gather the full alphabetic sequence
        var start = i;
        while (i < formatStr.length) {
          var c = formatStr.charAt(i);
          if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) {
            i++;
          } else {
            break;
          }
        }
        var unknownToken = formatStr.substring(start, i);
        console.warn('[tomation] Unrecognized format token "' + unknownToken + '"');
        result += unknownToken;
      } else {
        // Literal separator character (/, -, ., space, etc.)
        result += ch;
        i++;
      }
    }
  }
  return result;
}

/**
 * Resolve a dateHelper descriptor to a date string.
 * @param {object} descriptor - { type, kind, offset?, boundary?, monthOffset?, format? }
 * @returns {string} formatted date string
 */
function resolveDateHelper(descriptor) {
  var now = new Date();
  var resolved;

  if (descriptor.kind === 'dayOffset') {
    resolved = new Date(now.getFullYear(), now.getMonth(), now.getDate() + descriptor.offset);
  } else if (descriptor.kind === 'monthBoundary') {
    var targetMonth = now.getMonth() + descriptor.monthOffset;
    var targetYear = now.getFullYear();

    // Normalize month/year when targetMonth goes out of 0-11 range
    targetYear += Math.floor(targetMonth / 12);
    targetMonth = ((targetMonth % 12) + 12) % 12;

    if (descriptor.boundary === 'first') {
      resolved = new Date(targetYear, targetMonth, 1);
    } else {
      // Last day of month: day 0 of the next month gives last day of target month
      resolved = new Date(targetYear, targetMonth + 1, 0);
    }
  } else {
    resolved = now;
  }

  return formatDate(resolved, descriptor.format);
}

/**
 * Evaluate an arithmetic expression string with param substitution.
 * Supports: +, -, *, /, parentheses, identifiers (from params), numbers.
 * Uses a simple recursive descent parser — no eval().
 * @param {string} source - expression source text
 * @param {object} params - parameter context
 * @returns {string} result coerced to string, or '' on error
 */
function evaluateExpression(source, params) {
  var pos = 0;
  var src = source;

  function skipWhitespace() {
    while (pos < src.length && (src.charAt(pos) === ' ' || src.charAt(pos) === '\t')) {
      pos++;
    }
  }

  function parseNumber() {
    skipWhitespace();
    var start = pos;
    // Handle leading negative for number literals only when not an operator context
    if (pos < src.length && src.charAt(pos) === '.') {
      pos++;
    }
    while (pos < src.length && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') {
      pos++;
    }
    if (pos < src.length && src.charAt(pos) === '.') {
      pos++;
      while (pos < src.length && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') {
        pos++;
      }
    }
    if (pos === start) return null;
    return parseFloat(src.substring(start, pos));
  }

  function parseIdentifier() {
    skipWhitespace();
    var start = pos;
    var ch = src.charAt(pos);
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$')) {
      return null;
    }
    pos++;
    while (pos < src.length) {
      ch = src.charAt(pos);
      if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$') {
        pos++;
      } else {
        break;
      }
    }
    return src.substring(start, pos);
  }

  function parsePrimary() {
    skipWhitespace();
    if (pos >= src.length) return NaN;

    var ch = src.charAt(pos);

    // Parenthesized sub-expression
    if (ch === '(') {
      pos++; // consume '('
      var val = parseAddSub();
      skipWhitespace();
      if (pos < src.length && src.charAt(pos) === ')') {
        pos++; // consume ')'
      }
      return val;
    }

    // Unary minus
    if (ch === '-') {
      pos++;
      var operand = parsePrimary();
      return -operand;
    }

    // Unary plus
    if (ch === '+') {
      pos++;
      return parsePrimary();
    }

    // Number literal
    var num = parseNumber();
    if (num !== null) return num;

    // Reset pos if parseNumber consumed nothing (it shouldn't but be safe)
    // Identifier → lookup from params
    var ident = parseIdentifier();
    if (ident !== null) {
      var paramVal = (params && params.hasOwnProperty(ident)) ? params[ident] : 0;
      return Number(paramVal);
    }

    // Unrecognized character
    return NaN;
  }

  function parseMulDiv() {
    var left = parsePrimary();
    skipWhitespace();
    while (pos < src.length && (src.charAt(pos) === '*' || src.charAt(pos) === '/')) {
      var op = src.charAt(pos);
      pos++;
      var right = parsePrimary();
      if (op === '*') {
        left = left * right;
      } else {
        if (right === 0) {
          console.warn('[tomation] Expression "' + source + '" division by zero');
          return NaN;
        }
        left = left / right;
      }
      skipWhitespace();
    }
    return left;
  }

  function parseAddSub() {
    var left = parseMulDiv();
    skipWhitespace();
    while (pos < src.length && (src.charAt(pos) === '+' || src.charAt(pos) === '-')) {
      var op = src.charAt(pos);
      pos++;
      var right = parseMulDiv();
      if (op === '+') {
        left = left + right;
      } else {
        left = left - right;
      }
      skipWhitespace();
    }
    return left;
  }

  var result = parseAddSub();

  if (result !== result || result === Infinity || result === -Infinity) {
    // NaN check: result !== result is true only for NaN
    if (result === result) {
      // It's Infinity/-Infinity (not NaN), but check if it was division by zero
      // Division by zero already warned above, but Infinity can also come from other sources
      console.warn('[tomation] Expression "' + source + '" produced non-finite result');
    } else {
      console.warn('[tomation] Expression "' + source + '" produced non-finite result');
    }
    return '';
  }

  return String(result);
}

/**
 * Resolve a runtimeTemplate descriptor to a string.
 * @param {object} descriptor - { type: "runtimeTemplate", parts: Array }
 * @param {object} params - current parameter context
 * @returns {string} concatenated result
 */
function resolveRuntimeTemplate(descriptor, params) {
  var parts = descriptor.parts;
  var result = '';
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (typeof part === 'string') {
      result += part;
    } else if (part && part.type === 'param') {
      if (params && params.hasOwnProperty(part.name)) {
        result += String(params[part.name]);
      } else {
        console.warn('[tomation] Missing param "' + part.name + '" — substituting empty string');
        result += '';
      }
    } else if (part && part.type === 'dateHelper') {
      result += String(resolveDateHelper(part));
    } else if (part && part.type === 'expression') {
      result += String(evaluateExpression(part.source, params));
    } else {
      result += String(part);
    }
  }
  return result;
}

/**
 * Resolve all {{ctx.keyName}} tokens, {{paramName}} tokens, and $random values in a string.
 * Context tokens ({{ctx.*}}) are resolved first and produce a hard error if a key is missing.
 * Missing params are substituted with "" and a warning is logged.
 *
 * @param {string} value - The string to resolve
 * @param {object} params - The params map from the task invocation
 * @param {object} [contextStore] - The per-run context store (key → value)
 * @param {boolean} [strict] - When true, an unknown data path or parameter name returns
 *   { __dataError } / { __paramError } instead of warning (used by resolveApiCallStep).
 * @returns {string|object} - Fully resolved string, or { __ctxError: "..." } on missing context key
 */
function resolveValue(value, params, contextStore, strict) {
  if (value === undefined || value === null) return value;

  // Object-typed runtime values (dateHelper, runtimeTemplate)
  if (typeof value === 'object' && value !== null && value.type) {
    switch (value.type) {
      case 'dateHelper': return resolveDateHelper(value);
      case 'runtimeTemplate': return resolveRuntimeTemplate(value, params);
      default:
        console.warn('[tomation] Unknown value descriptor type "' + value.type + '"');
        return '';
    }
  }

  if (typeof value !== 'string') return value;

  // Type-preserving fast path: when the whole value is EXACTLY a single
  // {{paramName}} token (no surrounding text, not a ctx/data token), return the
  // param's raw value WITHOUT string coercion. This keeps forwarded booleans and
  // numbers as their real type so conditionals (truthy/falsy) evaluate correctly
  // — e.g. a forwarded boolean false must stay false, not become the truthy
  // string "false". Interpolated tokens (text around the token, or multiple tokens) still
  // fall through to the string-coercing replacement below.
  var singleToken = value.match(/^\{\{([^}]+)\}\}$/);
  if (singleToken) {
    var tokenName = singleToken[1];
    if (tokenName.indexOf('ctx.') !== 0 && tokenName.indexOf('data.') !== 0 &&
        params && params.hasOwnProperty(tokenName)) {
      return params[tokenName];
    }
  }

  // Resolve $random
  if (value === '$random') {
    return generateRandom(8);
  }

  // Resolve {{ctx.keyName}} tokens FIRST (fail on missing)
  var ctxError = null;
  var resolved = value.replace(/\{\{ctx\.([^}]+)\}\}/g, function (match, keyName) {
    if (contextStore && contextStore.hasOwnProperty(keyName)) {
      return contextStore[keyName];
    }
    ctxError = 'Context key "' + keyName + '" has not been saved yet';
    return match; // leave token for error reporting
  });

  if (ctxError) {
    return { __ctxError: ctxError }; // signal error to caller
  }

  // Resolve {{data.templateName.property}} tokens using the dataStore
  var dataError = null;
  var paramError = null;
  resolved = resolved.replace(/\{\{data\.([^}]+)\}\}/g, function (match, dataPath) {
    if (runState.dataStore && runState.dataStore.hasOwnProperty(dataPath)) {
      var dataVal = runState.dataStore[dataPath];
      // A stored date-helper descriptor resolves to its concrete date string.
      if (dataVal && typeof dataVal === 'object' && dataVal.type === 'dateHelper') {
        return String(resolveDateHelper(dataVal));
      }
      return String(dataVal);
    }
    if (strict) {
      if (!dataError) dataError = 'Unknown data path "' + dataPath + '"';
      return match;
    }
    console.warn('[tomation] Unknown data path "' + dataPath + '"');
    return match;
  });

  if (dataError) {
    return { __dataError: dataError };
  }

  // Resolve {{paramName}} tokens
  resolved = resolved.replace(/\{\{([^}]+)\}\}/g, function (match, paramName) {
    // Skip {{data.X.Y}} tokens (handled above, left unresolved if path unknown)
    if (paramName.indexOf('data.') === 0) {
      return match;
    }
    if (params && params.hasOwnProperty(paramName)) {
      var paramVal = params[paramName];
      // Guard against object values (e.g., unresolved error descriptors) — keep token for lazy resolution
      if (paramVal !== null && typeof paramVal === 'object') {
        return match;
      }
      return (paramVal !== undefined && paramVal !== null) ? String(paramVal) : '';
    }
    if (strict) {
      if (!paramError) paramError = 'Unknown parameter "' + paramName + '"';
      return match;
    }
    console.warn('[tomation] Missing param "' + paramName + '" — substituting empty string');
    return '';
  });

  if (paramError) {
    return { __paramError: paramError };
  }

  // Resolve any $random tokens embedded in the string
  resolved = resolved.replace(/\$random/g, function () {
    return generateRandom(8);
  });

  return resolved;
}

var API_CALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * Resolve every token in an apiCall step (url, header values, string leaves of
 * jsonBody/rawBody) before the request is sent. Object keys and non-string
 * leaves are left unchanged.
 *
 * @param {object} step - Compiled apiCall step
 * @param {object} params - Task params map
 * @param {object} [contextStore] - Per-run context store
 * @returns {{ok: true, resolved: object}|{ok: false, error: string}}
 */
function resolveApiCallStep(step, params, contextStore) {
  if (!step || typeof step !== 'object') {
    return { ok: false, error: 'apiCall step is missing required fields: method, url' };
  }

  var missing = [];
  if (step.method === undefined || step.method === null || step.method === '') missing.push('method');
  if (step.url === undefined || step.url === null || step.url === '') missing.push('url');
  if (missing.length > 0) {
    return { ok: false, error: 'apiCall step is missing required field(s): ' + missing.join(', ') };
  }
  if (API_CALL_METHODS.indexOf(step.method) === -1) {
    return {
      ok: false,
      error: 'Invalid method "' + String(step.method) + '". Accepted methods: ' + API_CALL_METHODS.join(', ')
    };
  }

  var failure = null;

  function resolveToken(str) {
    var r = resolveValue(str, params, contextStore, true);
    if (r && typeof r === 'object') {
      if (r.__ctxError) { failure = r.__ctxError; return str; }
      if (r.__dataError) { failure = r.__dataError; return str; }
      if (r.__paramError) { failure = r.__paramError; return str; }
    }
    return r;
  }

  function resolveDeep(val) {
    if (failure) return val;
    if (typeof val === 'string') return resolveToken(val);
    if (Array.isArray(val)) {
      var arr = [];
      for (var i = 0; i < val.length; i++) arr.push(resolveDeep(val[i]));
      return arr;
    }
    if (val !== null && typeof val === 'object') {
      var out = {};
      var keys = Object.keys(val);
      for (var k = 0; k < keys.length; k++) out[keys[k]] = resolveDeep(val[keys[k]]);
      return out;
    }
    return val;
  }

  var resolved = { method: step.method };

  var url = resolveToken(step.url);
  if (failure) return { ok: false, error: failure };
  resolved.url = typeof url === 'string' ? url : String(url);

  if (step.headers && typeof step.headers === 'object') {
    var headers = {};
    var hNames = Object.keys(step.headers);
    for (var h = 0; h < hNames.length; h++) {
      var hv = step.headers[hNames[h]];
      var rhv = typeof hv === 'string' ? resolveToken(hv) : hv;
      if (failure) return { ok: false, error: failure };
      headers[hNames[h]] = (typeof rhv === 'string' || rhv === undefined || rhv === null) ? rhv : String(rhv);
    }
    resolved.headers = headers;
  }

  if (step.jsonBody !== undefined) {
    resolved.jsonBody = resolveDeep(step.jsonBody);
    if (failure) return { ok: false, error: failure };
  }
  if (step.rawBody !== undefined) {
    resolved.rawBody = resolveDeep(step.rawBody);
    if (failure) return { ok: false, error: failure };
  }
  if (step.timeoutMs !== undefined) resolved.timeoutMs = step.timeoutMs;

  return { ok: true, resolved: resolved };
}

var API_CALL_DEFAULT_TIMEOUT_MS = 30000;
var API_CALL_PAGE_UNAVAILABLE_ERROR = 'page context is unavailable';

/**
 * Effective Request_Timeout for an apiCall (declared value, else 30000 ms).
 * @param {number} [timeoutMs]
 * @returns {number}
 */
function getApiCallTimeout(timeoutMs) {
  return (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : API_CALL_DEFAULT_TIMEOUT_MS;
}

/**
 * Build the fetch init for a resolved apiCall step. Content-Type rule: when
 * `jsonBody` is declared and no Content-Type header (case-insensitive) exists,
 * the body is JSON-serialized and `Content-Type: application/json` is added.
 * Redirects are left to native fetch.
 *
 * @param {object} resolved - Output of resolveApiCallStep
 * @returns {{method: string, headers: object, credentials: string, body?: string}}
 */
function buildApiCallRequestInit(resolved) {
  var headers = {};
  var hasContentType = false;
  if (resolved.headers) {
    Object.keys(resolved.headers).forEach(function (name) {
      headers[name] = resolved.headers[name];
      if (name.toLowerCase() === 'content-type') hasContentType = true;
    });
  }
  var init = { method: resolved.method, headers: headers, credentials: 'include' };
  if (resolved.jsonBody !== undefined) {
    init.body = JSON.stringify(resolved.jsonBody);
    if (!hasContentType) headers['Content-Type'] = 'application/json';
  } else if (resolved.rawBody !== undefined) {
    init.body = resolved.rawBody;
  }
  return init;
}

/**
 * Send the request from the Background_Worker with fetch. The request is
 * aborted on timeout and when the run is stopped.
 *
 * Resolves (never rejects) with
 *   { ok: true, status, statusText, responseBody, elapsedMs } or
 *   { ok: false, error, timedOut?, aborted?, elapsedMs } (no status).
 *
 * @param {object} resolved - Output of resolveApiCallStep
 * @param {number} [timeoutMs] - Overrides resolved.timeoutMs
 * @returns {Promise<object>}
 */
function sendApiCallFromBackground(resolved, timeoutMs) {
  var timeout = getApiCallTimeout(timeoutMs !== undefined ? timeoutMs : resolved.timeoutMs);
  var controller = new AbortController();
  var timedOut = false;
  var stopped = false;
  var startedAt = Date.now();

  var timer = setTimeout(function () { timedOut = true; controller.abort(); }, timeout);
  var stopWatch = setInterval(function () {
    if (runState.stopRequested) { stopped = true; controller.abort(); }
  }, 100);

  function cleanup() { clearTimeout(timer); clearInterval(stopWatch); }
  function elapsed() { return Math.max(0, Date.now() - startedAt); }

  var init = buildApiCallRequestInit(resolved);
  init.signal = controller.signal;

  return fetch(resolved.url, init).then(function (response) {
    return response.text().then(function (text) {
      cleanup();
      return {
        ok: true,
        status: response.status,
        statusText: response.statusText || '',
        responseBody: text,
        elapsedMs: elapsed()
      };
    });
  }).catch(function (err) {
    cleanup();
    if (timedOut) {
      return { ok: false, timedOut: true, error: 'Request timed out after ' + timeout + ' ms', elapsedMs: elapsed() };
    }
    if (stopped) {
      return { ok: false, aborted: true, error: 'Request aborted', elapsedMs: elapsed() };
    }
    var detail = (err && err.message) ? err.message : String(err);
    return { ok: false, error: 'Network error: ' + detail, elapsedMs: elapsed() };
  });
}

/**
 * Dispatch the resolved step to the Content_Script (Page_Context). When the run
 * is stopped while the request is in flight, an API_CALL_ABORT is sent to the page.
 *
 * Resolves (never rejects) with the same shape as sendApiCallFromBackground.
 *
 * @param {object} resolved - Output of resolveApiCallStep
 * @param {number} [timeoutMs]
 * @param {number} stepIndex
 * @returns {Promise<object>}
 */
function dispatchApiCallToPage(resolved, timeoutMs, stepIndex) {
  var startedAt = Date.now();
  var finished = false;
  var abortSent = false;

  var msg = { type: 'EXECUTE_STEP', action: 'apiCall', stepIndex: stepIndex };
  Object.keys(resolved).forEach(function (k) { msg[k] = resolved[k]; });
  msg.timeoutMs = getApiCallTimeout(timeoutMs !== undefined ? timeoutMs : resolved.timeoutMs);

  var stopWatch = setInterval(function () {
    if (runState.stopRequested && !finished && !abortSent) {
      abortSent = true;
      try {
        var p = api.tabs.sendMessage(runState.lockedTabId, { type: 'API_CALL_ABORT', stepIndex: stepIndex });
        if (p && typeof p.catch === 'function') p.catch(function () {});
      } catch (e) { /* page already gone */ }
    }
  }, 100);

  function elapsed() { return Math.max(0, Date.now() - startedAt); }

  return Promise.resolve().then(function () {
    return sendMessageToLockedTab(msg);
  }).then(function (result) {
    finished = true;
    clearInterval(stopWatch);
    if (!result || typeof result !== 'object') {
      return { ok: false, error: API_CALL_PAGE_UNAVAILABLE_ERROR, elapsedMs: elapsed() };
    }
    if (result.error === CONTENT_SCRIPT_UNAVAILABLE_ERROR) {
      return { ok: false, error: API_CALL_PAGE_UNAVAILABLE_ERROR, elapsedMs: elapsed() };
    }
    if (result.ok) {
      return {
        ok: true,
        status: result.status,
        statusText: result.statusText || '',
        responseBody: result.responseBody == null ? '' : result.responseBody,
        elapsedMs: elapsed()
      };
    }
    return { ok: false, error: result.error || 'Request failed', elapsedMs: elapsed() };
  }, function (err) {
    finished = true;
    clearInterval(stopWatch);
    return {
      ok: false,
      error: API_CALL_PAGE_UNAVAILABLE_ERROR + ': ' + ((err && err.message) || String(err)),
      elapsedMs: elapsed()
    };
  });
}

/**
 * Describe an Expected_Status criterion for failure messages.
 * @param {object} [expected]
 * @returns {string}
 */
function describeApiCallExpected(expected) {
  if (expected === undefined || expected === null) return '2xx (200-299)';
  if (expected.kind === 'exact') return String(expected.value);
  if (expected.kind === 'range') return expected.min + '-' + expected.max;
  if (expected.kind === 'list') return (expected.items || []).join(', ');
  return JSON.stringify(expected);
}

/**
 * Evaluate the outcome of a sent request against the step's Expected_Status.
 *
 * @param {object} step - Compiled apiCall step
 * @param {object} response - Result of sendApiCallFromBackground / dispatchApiCallToPage
 * @returns {{ok: boolean, error?: string, response: object}}
 *   `response` is always retained, also on mismatch.
 */
function evaluateApiCallOutcome(step, response) {
  var res = response || {};
  if (!res.ok || res.status === undefined || res.status === null) {
    // Network failure, timeout, abort or unreachable page: no status recorded.
    return { ok: false, error: res.error || 'Network error: request failed', response: res };
  }
  var fn = _ncFn('evaluateApiCallStatus');
  var matched = fn(res.status, step ? step.status : undefined);
  if (matched) return { ok: true, response: res };
  return {
    ok: false,
    error: ('Unexpected status ' + res.status + ' ' + (res.statusText || '')).trim() +
      ', expected ' + describeApiCallExpected(step ? step.status : undefined),
    response: res
  };
}

/**
 * Look up a value at a JSON path (dot segments and [n] indexes, optional
 * leading "$").
 * @returns {{found: boolean, value?: *}}
 */
function lookupApiCallJsonPath(doc, path) {
  var p = String(path).replace(/^\$\.?/, '');
  var segments = [];
  p.replace(/\[(\d+)\]|([^.\[\]]+)/g, function (m, idx, name) {
    segments.push(idx !== undefined ? idx : name);
    return m;
  });
  var cur = doc;
  for (var i = 0; i < segments.length; i++) {
    if (cur === null || typeof cur !== 'object' ||
        !Object.prototype.hasOwnProperty.call(cur, segments[i])) {
      return { found: false };
    }
    cur = cur[segments[i]];
  }
  return { found: true, value: cur };
}

function emitApiCallInfo(message) {
  safeSendMessage({ type: 'LOG', stepIndex: null, action: 'apiCallInfo', ok: true, info: { message: message } });
}

/**
 * Evaluate an apiCall response, save requested values and return the verdict.
 *
 * Order: `saveStatus` is written whenever a status was received (before a
 * mismatch failure); the body (`save`) is written only after the status matched.
 * A save failure (invalid JSON, missing path) leaves the store unchanged for the
 * save key. Real values are stored even when the key equals a Secret_Name.
 * Values over 1,048,576 characters are truncated and a Run_Log entry is emitted.
 *
 * @param {object} step - Compiled apiCall step
 * @param {object} response - Result of sendApiCallFromBackground / dispatchApiCallToPage
 * @param {object} contextStore - runState.contextStore
 * @param {function(string)} [log] - Receives Run_Log messages (default: info LOG row)
 * @returns {{ok: boolean, error?: string, response: object}}
 */
function saveApiCallResult(step, response, contextStore, log) {
  var emit = typeof log === 'function' ? log : emitApiCallInfo;
  var outcome = evaluateApiCallOutcome(step, response);
  var res = outcome.response;
  if (!res.ok || res.status === undefined || res.status === null) return outcome;

  function store(key, value) {
    var t = _ncFn('truncateApiCallSavedValue')(value);
    if (t.truncated) {
      emit('Saved value for context key "' + key + '" was truncated to ' + t.value.length + ' characters');
    }
    contextStore[key] = t.value;
  }

  if (step.saveStatusKey) store(step.saveStatusKey, String(res.status));

  if (!outcome.ok) return outcome;

  if (step.saveKey) {
    var body = res.responseBody == null ? '' : String(res.responseBody);
    if (step.saveJsonPath) {
      var doc;
      try {
        doc = JSON.parse(body);
      } catch (e) {
        return { ok: false, error: 'Response body is not valid JSON, cannot save path "' + step.saveJsonPath + '"', response: res };
      }
      var found = lookupApiCallJsonPath(doc, step.saveJsonPath);
      if (!found.found) {
        return { ok: false, error: 'JSON path "' + step.saveJsonPath + '" not found in response body', response: res };
      }
      store(step.saveKey, typeof found.value === 'string' ? found.value : JSON.stringify(found.value));
    } else {
      store(step.saveKey, body);
    }
  }
  return outcome;
}

/**
 * Evaluate a conditional expression against the current params context.
 * Supports both param-based conditions and ctx-based conditions.
 *
 * @param {object} condition - The condition object { param?, path?, source?, key?, op, value? }
 * @param {object} params - The current params map
 * @param {object} [contextStore] - The per-run context store (key → value)
 * @returns {boolean} - Whether the condition is met
 */
function evaluateCondition(condition, params, contextStore) {
  var val;
  if (condition.source === 'ctx') {
    val = contextStore && contextStore.hasOwnProperty(condition.key) ? contextStore[condition.key] : undefined;
  } else if (condition.path && condition.path.length) {
    var cur = params;
    for (var i = 0; i < condition.path.length; i++) {
      if (cur == null) { cur = undefined; break; }
      cur = cur[condition.path[i]];
    }
    val = cur;
  } else {
    val = params ? params[condition.param] : undefined;
  }
  switch (condition.op) {
    case 'truthy':    return !!val;
    case 'falsy':     return !val;
    case 'equals':    return val === condition.value;
    case 'notEquals': return val !== condition.value;
    default:          return false;
  }
}

/**
 * Flatten test steps by expanding task actions inline, resolving parameters,
 * and skipping unchecked steps. Returns an array of resolved step messages
 * ready to be sent as EXECUTE_STEP to the runtime.
 *
 * @param {Array} testSteps - The test's steps array
 * @param {object} tasksMap - The spec's tasks map (key → { params?, steps[] })
 * @param {object} pageElements - The spec's pageElements map (key → descriptor)
 * @param {Set|Array} checkedIndexes - Set or array of top-level step indexes that are checked (included)
 * @returns {Array} - Ordered array of resolved EXECUTE_STEP message objects
 */
function flattenSteps(testSteps, tasksMap, pageElements, checkedIndexes, initialParams) {
  var checked;
  var checkedPaths = null;
  if (checkedIndexes && typeof checkedIndexes.has === 'function') {
    checked = checkedIndexes;
  } else if (Array.isArray(checkedIndexes)) {
    checked = {};
    checkedPaths = {};
    for (var ci = 0; ci < checkedIndexes.length; ci++) {
      if (typeof checkedIndexes[ci] === 'string') {
        checkedPaths[checkedIndexes[ci]] = true;
      } else {
        checked[checkedIndexes[ci]] = true;
      }
    }
    if (Object.keys(checkedPaths).length === 0) checkedPaths = null;
    checked.has = function (idx) { return this[idx] === true; };
  } else {
    // If no checked set provided, include all steps
    checked = { has: function () { return true; } };
  }

  var params = initialParams || {};
  var result = [];

  for (var i = 0; i < testSteps.length; i++) {
    if (!checked.has(i) && !(checkedPaths && hasSelectedPath(checkedPaths, String(i)))) {
      continue;
    }

    var step = testSteps[i];
    var expanded = expandStep(step, tasksMap, pageElements, params, [], checkedPaths, String(i));
    for (var j = 0; j < expanded.length; j++) {
      result.push(expanded[j]);
    }
  }

  return result;
}

function hasSelectedPath(checkedPaths, path) {
  if (!checkedPaths || checkedPaths[path]) return true;
  var prefix = path + '.';
  var keys = Object.keys(checkedPaths);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].indexOf(prefix) === 0) return true;
  }
  return false;
}

/**
 * Recursively expand a single step. If the step is a task action, expand
 * the task's steps inline with parameter resolution. Otherwise, build
 * the EXECUTE_STEP message with resolved values and element descriptors.
 *
 * @param {object} step - A single step object
 * @param {object} tasksMap - The spec's tasks map
 * @param {object} pageElements - The spec's pageElements map
 * @param {object} params - Current parameter context for template resolution
 * @returns {Array} - Array of resolved step message objects
 */
function expandStep(step, tasksMap, pageElements, params, taskPath, checkedPaths, sourcePath) {
  taskPath = taskPath || [];

  if (step.action === 'task') {
    return expandTaskStep(step, tasksMap, pageElements, params, taskPath, checkedPaths, sourcePath);
  }

  if (step.action === 'if') {
    // Context-based conditions must be deferred to execution time
    // because contextStore is not populated until steps actually run.
    if (step.condition.source === 'ctx') {
      return [{
        action: 'ctxIf', condition: step.condition, then: step.then,
        _tasksMap: tasksMap, _pageElements: pageElements, _params: params,
        _taskPath: taskPath, _condDepth: 0,
        _checkedPaths: checkedPaths, _sourcePath: sourcePath
      }];
    }
    // Param-based conditions are resolved now. Emit a visible "condition" marker
    // step so the execution log shows the branch decision, then the then-steps
    // (nested one level deeper) if the condition is met. The body keeps the same
    // taskPath so it stays inside the surrounding task; nesting under the
    // condition row itself is expressed via _condDepth.
    var conditionMet = evaluateCondition(step.condition, params);
    var result = [{ action: 'condition', condition: step.condition, taken: conditionMet, _taskPath: taskPath, _condDepth: 0 }];
    if (conditionMet) {
      for (var i = 0; i < step.then.length; i++) {
        var childPath = sourcePath + '.' + i;
        if (checkedPaths && !hasSelectedPath(checkedPaths, childPath)) continue;
        var expanded = expandStep(step.then[i], tasksMap, pageElements, params, taskPath, checkedPaths, childPath);
        for (var j = 0; j < expanded.length; j++) {
          var child = expanded[j];
          child._condDepth = (child._condDepth || 0) + 1;
          result.push(child);
        }
      }
    }
    return result;
  }

  // saveExpression steps are handled entirely in the background at execution time;
  // bypass buildStepMessage so that value resolution happens in runStepLoop
  // (where contextStore contains values saved by preceding steps).
  if (step.action === 'saveExpression') {
    if (checkedPaths && !checkedPaths[sourcePath]) return [];
    return [{ action: 'saveExpression', value: step.value, key: step.key, _taskPath: taskPath }];
  }

  // apiCall steps are resolved at execution time (resolveApiCallStep needs the
  // live context store), so the compiled step is carried through unchanged,
  // together with the task params needed to resolve {{paramName}} tokens.
  if (step.action === 'apiCall') {
    if (checkedPaths && !checkedPaths[sourcePath]) return [];
    var apiCallStep = Object.assign({}, step);
    apiCallStep._params = params || {};
    apiCallStep._taskPath = taskPath;
    return [apiCallStep];
  }

  // assertThat steps are resolved at execution time (resolveValue needs the
  // live context store), so the compiled step is carried through unchanged,
  // together with the task params needed to resolve {{paramName}} tokens.
  if (step.action === 'assertThat') {
    if (checkedPaths && !checkedPaths[sourcePath]) return [];
    var assertThatStep = Object.assign({}, step);
    assertThatStep._params = params || {};
    assertThatStep._taskPath = taskPath;
    return [assertThatStep];
  }

  if (checkedPaths && !checkedPaths[sourcePath]) return [];
  var msg = buildStepMessage(step, pageElements, params);
  msg._taskPath = taskPath;
  return [msg];
}

/**
 * Expand a task action step by looking up the task definition and
 * recursively expanding its child steps with merged parameters.
 *
 * @param {object} step - The task step { action: "task", name: string, params?: object }
 * @param {object} tasksMap - The spec's tasks map
 * @param {object} pageElements - The spec's pageElements map
 * @param {object} parentParams - Inherited params from an outer task context
 * @returns {Array} - Array of resolved step message objects
 */
function expandTaskStep(step, tasksMap, pageElements, parentParams, parentPath, checkedPaths, sourcePath) {
  parentPath = parentPath || [];
  var taskName = step.name;
  var taskDef = tasksMap[taskName];

  if (!taskDef) {
    console.warn('[tomation] Task "' + taskName + '" not found in tasks map');
    return [];
  }

  // Merge parent params with this invocation's params
  var mergedParams = {};
  var pk;
  if (parentParams) {
    var parentKeys = Object.keys(parentParams);
    for (var pi = 0; pi < parentKeys.length; pi++) {
      pk = parentKeys[pi];
      mergedParams[pk] = parentParams[pk];
    }
  }
  if (step.params) {
    var stepParamKeys = Object.keys(step.params);
    for (var si = 0; si < stepParamKeys.length; si++) {
      pk = stepParamKeys[si];
      // Resolve param values themselves (they may contain {{tokens}} from outer context)
      var resolvedParam = resolveValue(step.params[pk], parentParams, runState.contextStore);
      // If context resolution failed (key not saved yet), keep the original template
      // string so it can be resolved lazily at runtime via __needsCtxResolve
      if (resolvedParam && typeof resolvedParam === 'object' && resolvedParam.__ctxError) {
        mergedParams[pk] = step.params[pk];
      } else {
        mergedParams[pk] = resolvedParam;
      }
    }
  }

  var result = [];
  var taskSteps = taskDef.steps;

  // Display params for this task header show the actually-resolved values
  // (not the raw "{{token}}" strings from step.params), so nested task calls
  // that forward an outer param (e.g. setDate({ date })) show the real value.
  var displayParams = null;
  if (step.params) {
    displayParams = {};
    var displayKeys = Object.keys(step.params);
    for (var dpi = 0; dpi < displayKeys.length; dpi++) {
      displayParams[displayKeys[dpi]] = mergedParams[displayKeys[dpi]];
    }
  }

  // Extend the path with this task so child steps render nested under its header.
  var childPathNode = {
    name: step.name,
    label: taskDef.label || null,
    params: displayParams
  };
  // Carry the component marker (emitted by the compiler flattener as
  // isComponent/componentName on the task-shaped step) onto this taskPath node
  // so every expanded child step's path identifies its component group. Only
  // added when present, so plain POM task nodes stay marker-free.
  if (step.isComponent === true) {
    childPathNode.isComponent = true;
    if (typeof step.componentName === 'string') {
      childPathNode.componentName = step.componentName;
    }
  }
  var childPath = parentPath.concat([childPathNode]);

  for (var i = 0; i < taskSteps.length; i++) {
    var childStep = taskSteps[i];
    var childSourcePath = sourcePath + '.' + i;
    if (checkedPaths && !hasSelectedPath(checkedPaths, childSourcePath)) continue;
    var expanded = expandStep(childStep, tasksMap, pageElements, mergedParams, childPath, checkedPaths, childSourcePath);
    for (var j = 0; j < expanded.length; j++) {
      result.push(expanded[j]);
    }
  }

  return result;
}

/**
 * Build a single EXECUTE_STEP message object from a resolved step.
 * Attaches elementDescriptor and parentDescriptor when applicable.
 *
 * @param {object} step - The step object (non-task)
 * @param {object} pageElements - The spec's pageElements map
 * @param {object} params - Current params for template resolution
 * @returns {object} - The EXECUTE_STEP message object
 */
function buildStepMessage(step, pageElements, params) {
  var msg = {
    type: 'EXECUTE_STEP',
    action: step.action
  };

  // Resolve value field
  if (step.value !== undefined) {
    var resolvedVal = resolveValue(step.value, params, runState.contextStore);
    // If ctx resolution fails (key not saved yet), keep original for lazy resolution at runtime
    if (resolvedVal && typeof resolvedVal === 'object' && resolvedVal.__ctxError) {
      msg.value = step.value;
      msg.__needsCtxResolve = true;
    } else {
      msg.value = resolvedVal;
      // Check if the resolved value still contains {{ctx.X}} tokens (e.g., passed through params)
      if (typeof msg.value === 'string' && msg.value.indexOf('{{ctx.') !== -1) {
        msg.__needsCtxResolve = true;
      }
    }
  }

  // Copy over action-specific fields
  if (step.target !== undefined) {
    msg.target = step.target;
  }
  if (step.url !== undefined) {
    var resolvedUrl = resolveValue(step.url, params, runState.contextStore);
    if (resolvedUrl && typeof resolvedUrl === 'object' && resolvedUrl.__ctxError) {
      msg.url = step.url;
      msg.__needsCtxResolve = true;
    } else {
      msg.url = resolvedUrl;
      // Check if the resolved URL still contains {{ctx.X}} tokens
      if (typeof msg.url === 'string' && msg.url.indexOf('{{ctx.') !== -1) {
        msg.__needsCtxResolve = true;
      }
    }
  }
  if (step.ms !== undefined) {
    msg.ms = step.ms;
  }
  if (step.gone !== undefined) {
    msg.gone = step.gone;
  }
  if (step.description !== undefined) {
    msg.description = resolveValue(step.description, params, runState.contextStore);
  }
  if (step.name !== undefined) {
    msg.name = step.name;
  }
  if (step.contextKey !== undefined) {
    msg.contextKey = step.contextKey;
  }
  if (step.attributeName !== undefined) {
    msg.attributeName = step.attributeName;
  }
  if (step.key !== undefined) {
    msg.key = step.key;
  }
  if (step.accessor !== undefined) {
    msg.accessor = step.accessor;
  }

  // Attach element descriptors for steps with a target
  if (step.target && pageElements) {
    var descriptor = pageElements[step.target];
    if (descriptor) {
      if (step.accessor && step.accessor.type === 'tableCell') {
        // Clone so the shared pageElements entry is never mutated.
        descriptor = Object.assign({}, descriptor);
        descriptor.tableCell = {
          row: step.accessor.row,
          column: step.accessor.column
        };
        if (step.accessor.columnName !== undefined) {
          descriptor.tableCell.columnName = step.accessor.columnName;
        }
      }
      msg.elementDescriptor = descriptor;

      // If the descriptor has a childOf field, resolve the full ancestor chain
      // so the runtime can scope and tag every resolved ancestor (Req 3.1, 3.2).
      if (descriptor.childOf) {
        var parentChain = buildParentChain(descriptor.childOf, pageElements);
        if (parentChain.length > 0) {
          msg.parentChain = parentChain;
          // Back-compat aliases: the immediate parent = last entry of the chain,
          // preserved for the find-trace parent-resolution path and older consumers.
          var immediate = parentChain[parentChain.length - 1];
          msg.parentDescriptor = immediate.descriptor;
          msg.parentKey = immediate.key;
        }
      }

      // Component Object Model (task 6.2): a `scopeRoot` on the descriptor is the
      // compiled form of a `.childOf(el)` chain (flattener emits it as the raw
      // per-instance Root_Element reference — a string key such as `countryField`
      // or `Form__countryField`). It is kept DISTINCT from a static `childOf`
      // reference so existing static `childOf` resolution above is unaffected.
      //
      // The runtime (runtime.js, findElementWithParent) does the subtree-bounded
      // search, but it has no access to the pageElements map, so resolve the
      // string reference to the Root_Element descriptor here (the only place with
      // pageElements) and pass the resolved root along on the message. The runtime
      // then restricts the search to that root's subtree by reusing the existing
      // childOf-bounded candidate collection. Resolution mirrors the childOf path
      // (direct key, else by where.id) via findParentKey / findParentDescriptor.
      //
      // When the reference does not resolve to a known element the field is
      // simply omitted; the runtime then resolves document-wide exactly as the
      // flattener's document-scoped fallback intends (Req 2.5 / 9.3).
      if (descriptor.scopeRoot) {
        var scopeRootKey = findParentKey(descriptor.scopeRoot, pageElements);
        var scopeRootDescriptor = findParentDescriptor(descriptor.scopeRoot, pageElements);
        if (scopeRootKey && scopeRootDescriptor) {
          msg.scopeRoot = { key: scopeRootKey, descriptor: scopeRootDescriptor };
          var rootChain = buildParentChain(descriptor.scopeRoot, pageElements);
          if (rootChain.length > 1) {
            rootChain[rootChain.length - 1].scopeRoot = true;
            msg.parentChain = rootChain;
          }
        }
      }
    }
  }

  return msg;
}

/**
 * Find the parent element descriptor by childOf value.
 * childOf can reference either the `id` matcher value of another pageElement entry,
 * or the element key directly (for xpath/navigate elements without where.id).
 *
 * @param {string} childOfRef - The id value or element key referenced by childOf
 * @param {object} pageElements - The spec's pageElements map
 * @returns {object|null} - The parent element descriptor or null if not found
 */
function findParentDescriptor(childOfRef, pageElements) {
  // First try direct element key lookup
  if (pageElements[childOfRef]) {
    return pageElements[childOfRef];
  }
  // Fall back to searching by where.id value
  var keys = Object.keys(pageElements);
  for (var i = 0; i < keys.length; i++) {
    var entry = pageElements[keys[i]];
    if (entry.where && entry.where.id === childOfRef) {
      return entry;
    }
  }
  return null;
}

/**
 * Resolve the pageElements KEY of the parent referenced by a childOf value.
 * Mirrors findParentDescriptor's resolution order: a direct key reference
 * resolves to itself; otherwise the key of the entry whose where.id matches.
 *
 * @param {string} childOfRef - The id value or element key referenced by childOf
 * @param {object} pageElements - The spec's pageElements map
 * @returns {string|null} - The parent's element key, or null if not found
 */
function findParentKey(childOfRef, pageElements) {
  if (pageElements[childOfRef]) {
    return childOfRef;
  }
  var keys = Object.keys(pageElements);
  for (var i = 0; i < keys.length; i++) {
    var entry = pageElements[keys[i]];
    if (entry.where && entry.where.id === childOfRef) {
      return keys[i];
    }
  }
  return null;
}

/**
 * Resolve the full ancestor chain referenced by a childOf or scopeRoot value, ordered
 * root -> immediate parent. Reuses findParentKey / findParentDescriptor for
 * each hop; stops on a missing ancestor (no key or no descriptor) or a cycle
 * (a key already seen), so the result is always finite.
 *
 * @param {string} childOfRef - The id value or element key referenced by the target
 * @param {object} pageElements - The spec's pageElements map
 * @returns {Array<{key: string, descriptor: object}>} - Ancestors ordered root -> immediate parent
 */
function buildParentChain(childOfRef, pageElements) {
  var chain = [];              // { key, descriptor }, immediate parent first
  var seen = {};
  var ref = childOfRef;
  var isScopeRoot = false;
  while (ref) {
    var key = findParentKey(ref, pageElements);
    var descriptor = findParentDescriptor(ref, pageElements);
    if (!key || !descriptor || seen[key]) break;   // missing ancestor or cycle
    seen[key] = true;
    var ancestor = { key: key, descriptor: descriptor };
    if (isScopeRoot) ancestor.scopeRoot = true;
    chain.push(ancestor);
    isScopeRoot = !!descriptor.scopeRoot;
    ref = descriptor.scopeRoot || descriptor.childOf;
  }
  chain.reverse();            // root -> immediate parent for outermost-first scoping
  return chain;
}

// ---------------------------------------------------------------------------
// Speed Delay Infrastructure
// ---------------------------------------------------------------------------

/** Mapping of execution speed names to delay durations in milliseconds */
var SPEED_DELAYS = {
  'FAST': 150,
  'NORMAL': 800,
  'SLOW': 2000
};

/**
 * Return a Promise that resolves after the delay mapped to the given speed.
 * Unknown speed values default to 0ms (no delay).
 *
 * @param {string} speed - One of 'FAST', 'NORMAL', 'SLOW' (or any other value for default)
 * @returns {Promise} - Resolves after the mapped delay
 */
function applySpeedDelay(speed) {
  var delay = SPEED_DELAYS.hasOwnProperty(speed) ? SPEED_DELAYS[speed] : 0;
  return new Promise(function (resolve) {
    setTimeout(resolve, delay);
  });
}

// ---------------------------------------------------------------------------
// Run State Machine (Task 15)
// ---------------------------------------------------------------------------

/** Default configuration (v1 behavior when no config is provided) */
var DEFAULT_RUN_CONFIG = {
  allowContinueOnFailure: false,
  allowRetryOnFailure: false,
  executionSpeed: 'FAST'
};

/** Runtime state for the current test run */
var runState = {
  running: false,
  paused: false,
  stopRequested: false,
  lockedTabId: null,
  currentTestName: '',
  startedAt: null,
  steps: [],
  spec: null,
  stepIndex: 0,
  passCount: 0,
  failCount: 0,
  pauseResolve: null,
  awaitingAction: false,
  failedStepIndex: null,
  retryAttempt: 0,
  config: {
    allowContinueOnFailure: false,
    allowRetryOnFailure: false,
    executionSpeed: 'FAST'
  },
  tabStack: [],
  pendingTabSwitch: null,
  metaHostnames: null,
  contextStore: {},
  // Network-capture attribution tracking (Req 4.1, 4.3).
  // `executing` is true while a step is dispatched and not yet resolved;
  // `lastExecutedIndex` is the index of the most recently completed step (-1 = none).
  executing: false,
  lastExecutedIndex: -1,
  // Masked apiCall LOG payloads for persistence (see buildRunResultsRecord).
  apiCallRecords: []
};

// ---------------------------------------------------------------------------
// Tab Tracker — Pure Utility Functions
// ---------------------------------------------------------------------------

/**
 * Extract the lowercase hostname from a URL string.
 * Returns empty string for invalid or unparseable URLs.
 *
 * @param {string} url - A URL string to parse
 * @returns {string} The lowercase hostname, or '' if invalid
 */
function extractHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Check if a hostname matches any hostname extracted from metaUrls.
 * Comparison is case-insensitive.
 *
 * @param {string} hostname - The hostname to check (already lowercase)
 * @param {string[]} metaUrls - Array of URL strings from spec meta.urls
 * @returns {boolean} True if hostname matches at least one meta URL hostname
 */
function isMatchingHostname(hostname, metaUrls) {
  if (!hostname || !metaUrls || metaUrls.length === 0) return false;
  var target = hostname.toLowerCase();
  for (var i = 0; i < metaUrls.length; i++) {
    var metaHost = extractHostname(metaUrls[i]);
    if (metaHost && metaHost === target) return true;
  }
  return false;
}

/**
 * Reset run state to defaults.
 */
function resetRunState() {
  runState.running = false;
  runState.paused = false;
  runState.stopRequested = false;
  runState.lockedTabId = null;
  runState.currentTestName = '';
  runState.startedAt = null;
  runState.steps = [];
  runState.stepIndex = 0;
  runState.passCount = 0;
  runState.failCount = 0;
  runState.pauseResolve = null;
  runState.awaitingAction = false;
  runState.failedStepIndex = null;
  runState.retryAttempt = 0;
  runState.config = {
    allowContinueOnFailure: false,
    allowRetryOnFailure: false,
    executionSpeed: 'FAST'
  };
  runState.tabStack = [];
  runState.pendingTabSwitch = null;
  runState.metaHostnames = null;
  runState.contextStore = {};
  runState.dataStore = {};
  // Reset network-capture attribution tracking (Req 4.1, 4.3).
  runState.executing = false;
  runState.lastExecutedIndex = -1;
  runState.apiCallRecords = [];
  // Reset the per-run network-capture state alongside run state.
  resetNetworkState();
}

// ===========================================================================
// Network_Capture_Service (Task 3)
// ---------------------------------------------------------------------------
// Owns the chrome.debugger (CDP Network domain) attachment, the requestId
// correlation map, and the array of completed captured requests for the current
// run. Reads step attribution from the shared `runState` at request initiation
// and locks it. Hosted here in background.js in the existing ES5-ish style.
// ===========================================================================

/**
 * Per-run in-memory network-capture state (design's NetworkState shape).
 * Not persisted or messaged; it exists only for the duration of a run to drive
 * correlation (inFlight) and attribution.
 */
var networkState = {
  attached: false,          // whether chrome.debugger is currently attached (Req 2.1, 2.3)
  tabId: null,              // the debuggee tabId (mirrors runState.lockedTabId)
  inFlight: {},             // requestId -> partial CapturedRequest (correlation map, Req 4.1)
  captured: [],             // completed CapturedRequest records, in completion order (Req 5.7)
  attributionCounter: 0,    // monotonic seq to order requests by initiation (Req 5.7)
  onEventListener: null,    // bound chrome.debugger.onEvent handler
  onDetachListener: null    // bound chrome.debugger.onDetach handler
};

/**
 * Clear the per-run network-capture state back to its defaults.
 */
function resetNetworkState() {
  networkState.attached = false;
  networkState.tabId = null;
  networkState.inFlight = {};
  networkState.captured = [];
  networkState.attributionCounter = 0;
  networkState.onEventListener = null;
  networkState.onDetachListener = null;
}

/**
 * Return a copy of the completed captured requests (for assertRequest + persist).
 * @returns {Array} shallow copy of networkState.captured
 */
function getCapturedRequests() {
  return networkState.captured.slice();
}

/**
 * Emit a NETWORK_REQUEST panel message for a finalized captured request.
 * @param {object} rec - the completed CapturedRequest
 */
function emitNetworkRequest(rec) {
  safeSendMessage({ type: 'NETWORK_REQUEST', request: rec });
}

/**
 * Emit a capture-service log entry (Run_Log info row, not a step row).
 * Used for attach/attach-error/attached/detached/capture-ended lifecycle events
 * (Req 2.5, 2.6, 2.7).
 *
 * Per the design, these are emitted on the panel's existing LOG channel in a
 * LOG-shaped message so the Run_Log renders them as a distinct info row rather
 * than a step row: `stepIndex` is null (no step association) and a dedicated
 * `action: 'captureInfo'` marks the row as a capture-service info entry. The
 * `ok` flag reflects success (`false` only for an attach error). The `kind` and
 * `info` fields carry the specific lifecycle detail for display.
 *
 * @param {string} kind - lifecycle kind ('attached'|'attach-error'|'capture-ended'|'detached')
 * @param {object} info - contextual info (e.g. { tabId, reason })
 */
function emitCaptureLog(kind, info) {
  safeSendMessage({
    type: 'LOG',
    stepIndex: null,          // info row — not associated with any step
    action: 'captureInfo',    // distinct info-row marker (not a step action)
    ok: kind !== 'attach-error',
    kind: kind,               // lifecycle kind for the panel to render
    info: info || {}          // contextual detail (tabId, reason, ...)
  });
}

/**
 * Register the bound onEvent/onDetach debugger listeners.
 * Guarded so it never throws in the Node test environment (no api.debugger).
 */
function registerDebuggerListeners() {
  networkState.onEventListener = onDebuggerEvent;
  networkState.onDetachListener = onDebuggerDetach;
  if (api && api.debugger) {
    if (api.debugger.onEvent && api.debugger.onEvent.addListener) {
      api.debugger.onEvent.addListener(networkState.onEventListener);
    }
    if (api.debugger.onDetach && api.debugger.onDetach.addListener) {
      api.debugger.onDetach.addListener(networkState.onDetachListener);
    }
  }
}

/**
 * Remove the bound onEvent/onDetach debugger listeners.
 * Guarded so it never throws in the Node test environment (no api.debugger).
 */
function unregisterDebuggerListeners() {
  if (api && api.debugger) {
    if (networkState.onEventListener && api.debugger.onEvent && api.debugger.onEvent.removeListener) {
      api.debugger.onEvent.removeListener(networkState.onEventListener);
    }
    if (networkState.onDetachListener && api.debugger.onDetach && api.debugger.onDetach.removeListener) {
      api.debugger.onDetach.removeListener(networkState.onDetachListener);
    }
  }
  networkState.onEventListener = null;
  networkState.onDetachListener = null;
}

/**
 * Attach chrome.debugger to the tab and enable the Network domain (Req 2.1, 2.2, 2.5).
 * Attach failure is non-fatal: the run continues without capture (resolves false).
 *
 * @param {number} tabId - the Tab_Under_Test id
 * @returns {Promise<boolean>} true if attached + Network.enable succeeded
 */
function attachNetworkCapture(tabId) {
  networkState.tabId = tabId;
  if (!api.debugger || typeof api.debugger.attach !== "function") {
    emitCaptureLog("attach-error", { tabId: tabId, reason: "chrome.debugger unavailable (missing debugger permission or unsupported browser)" });
    return Promise.resolve(false);
  }
  var attachTimedOut = false;
  var timer = setTimeout(function () {
    attachTimedOut = true;
    emitCaptureLog('attach-error', { tabId: tabId, reason: 'Attach timed out after 5s' }); // Req 2.5
  }, 5000);

  return new Promise(function (resolve) {
    api.debugger.attach({ tabId: tabId }, '1.3', function () {
      clearTimeout(timer);
      if (attachTimedOut) { resolve(false); return; }
      if (api.runtime.lastError) {
        // includes "Another debugger is already attached" (Req 2.5)
        emitCaptureLog('attach-error', { tabId: tabId, reason: api.runtime.lastError.message });
        resolve(false); // continue run WITHOUT capture
        return;
      }
      api.debugger.sendCommand({ tabId: tabId }, 'Network.enable', {}, function () {
        networkState.attached = true;
        registerDebuggerListeners();
        emitCaptureLog('attached', { tabId: tabId }); // banner appears now (Req 3.1)
        resolve(true);
      });
    });
  });
}

/**
 * Single bound CDP onEvent listener. Ignores events for other tabs and
 * dispatches by method to build/finalize captured requests (Req 1.1, 1.3, 1.4,
 * 1.5, 4.1, 5.8). Correlation is strictly by requestId through networkState.inFlight.
 *
 * @param {object} source - CDP debuggee source ({ tabId })
 * @param {string} method - CDP event method
 * @param {object} params - CDP event params
 */
function onDebuggerEvent(source, method, params) {
  if (!source || source.tabId !== networkState.tabId) return;
  params = params || {};

  if (method === 'Network.requestWillBeSent') {
    var shouldCaptureFn = _ncFn('shouldCapture');
    // Filter to XHR/Fetch only; drop static assets (Req 1.2).
    if (shouldCaptureFn && !shouldCaptureFn(params.type)) return;

    // Lock attribution from the current run state at initiation (Req 4.1).
    var snapshot = {
      stepIndex: runState.stepIndex,
      stepsLength: runState.steps.length,
      executing: runState.executing,
      steps: runState.steps,
      lastExecutedIndex: runState.lastExecutedIndex
    };
    var resolveAttributionFn = _ncFn('resolveAttribution');
    var attribution = resolveAttributionFn
      ? resolveAttributionFn(snapshot)
      : { stepIndex: null, taskPath: null };

    var buildCapturedRequestFn = _ncFn('buildCapturedRequest');
    if (!buildCapturedRequestFn) return;
    var record = buildCapturedRequestFn(params, attribution, networkState.attributionCounter++);
    networkState.inFlight[params.requestId] = record;
    return;
  }

  if (method === 'Network.responseReceived') {
    var rr = networkState.inFlight[params.requestId];
    if (rr && params.response) {
      rr.status = params.response.status; // Req 1.3
    }
    return;
  }

  if (method === 'Network.loadingFinished') {
    var lf = networkState.inFlight[params.requestId];
    if (!lf) return;
    var requestId = params.requestId;
    api.debugger.sendCommand(
      { tabId: networkState.tabId },
      'Network.getResponseBody',
      { requestId: requestId },
      function (result) {
        if (api.runtime.lastError || !result) {
          // Body could not be read (Req 1.5).
          lf.responseBody = '';
          lf.responseBodyTruncated = false;
          lf.bodyUnavailable = true;
        } else {
          // Keep bytes as a raw string and cap it; no masking (Req 1.4, 11).
          // base64Encoded bodies are treated as raw and capped (decode optional).
          var capBodyFn = _ncFn('capBody');
          var raw = result.body == null ? '' : String(result.body);
          if (capBodyFn) {
            var capped = capBodyFn(raw);
            lf.responseBody = capped.value;
            lf.responseBodyTruncated = capped.truncated;
          } else {
            lf.responseBody = raw;
            lf.responseBodyTruncated = false;
          }
          lf.bodyUnavailable = false;
        }
        finalizeCapturedRequest(requestId);
      }
    );
    return;
  }

  if (method === 'Network.loadingFailed') {
    var failed = networkState.inFlight[params.requestId];
    if (!failed) return;
    failed.status = null;            // failed indicator (Req 5.8)
    failed.responseBody = '';
    failed.responseBodyTruncated = false;
    failed.bodyUnavailable = true;
    finalizeCapturedRequest(params.requestId);
    return;
  }
}

/**
 * Move an in-flight record to the completed captured list and emit it.
 * @param {string} requestId
 */
function finalizeCapturedRequest(requestId) {
  var record = networkState.inFlight[requestId];
  if (!record) return;
  networkState.captured.push(record);
  delete networkState.inFlight[requestId];
  emitNetworkRequest(record);
}

/**
 * Detach chrome.debugger from the tab (Req 2.3, 2.4, 3.2).
 * No-op (resolved) when not attached. Chrome removes the debugger banner on
 * detach, so no extra code is required for Req 3.2.
 *
 * @returns {Promise<void>}
 */
function detachNetworkCapture() {
  if (!networkState.attached) return Promise.resolve();
  unregisterDebuggerListeners();
  return new Promise(function (resolve) {
    api.debugger.detach({ tabId: networkState.tabId }, function () {
      // ignore lastError (tab may already be gone) — Req 2.6
      if (api.runtime.lastError) { /* intentionally ignored */ }
      networkState.attached = false;
      resolve();
    });
  });
}

/**
 * Handle an external chrome.debugger.onDetach (Req 2.6, 2.7).
 * Ignores non-matching tabs. On target_closed, logs capture-ended (no error);
 * otherwise logs a detached event with the reason. Prior captures are retained
 * and the run continues.
 *
 * @param {object} source - CDP debuggee source ({ tabId })
 * @param {string} reason - detach reason (e.g. 'target_closed')
 */
function onDebuggerDetach(source, reason) {
  if (!source || source.tabId !== networkState.tabId) return;
  networkState.attached = false;
  unregisterDebuggerListeners();
  if (reason === 'target_closed') {
    emitCaptureLog('capture-ended', { tabId: source.tabId }); // tab closed, no error (Req 2.6)
  } else {
    emitCaptureLog('detached', { tabId: source.tabId, reason: reason }); // external detach (Req 2.7)
  }
  // Run continues; requests captured before this point are retained.
}

// ---------------------------------------------------------------------------
// Tab Tracker — Lifecycle Functions
// ---------------------------------------------------------------------------

// Store references to listener functions so we can remove them
var _tabCreatedListener = null;
var _tabRemovedListener = null;
var _tabActivatedListener = null;

/**
 * Initialize the tab tracker for a new test run.
 * Registers chrome.tabs.onCreated, onRemoved, and onActivated listeners,
 * initializes tabStack with the current locked tab,
 * and computes metaHostnames from spec meta.urls.
 */
function initTabTracker() {
  // Initialize tab stack with the initial locked tab
  runState.tabStack = [runState.lockedTabId];

  // Compute metaHostnames set from spec meta.urls
  var urls = (runState.spec && runState.spec.meta && runState.spec.meta.urls) || [];
  var hostnameSet = {};
  for (var i = 0; i < urls.length; i++) {
    var h = extractHostname(urls[i]);
    if (h) hostnameSet[h] = true;
  }
  runState.metaHostnames = hostnameSet;

  // Register listeners (store references for removal)
  _tabCreatedListener = handleTabCreated;
  _tabRemovedListener = handleTabRemoved;
  _tabActivatedListener = handleTabActivated;
  if (api.tabs.onCreated) {
    api.tabs.onCreated.addListener(_tabCreatedListener);
  }
  if (api.tabs.onRemoved) {
    api.tabs.onRemoved.addListener(_tabRemovedListener);
  }
  if (api.tabs.onActivated) {
    api.tabs.onActivated.addListener(_tabActivatedListener);
  }
}

/**
 * Tear down the tab tracker when a test run ends.
 * Removes event listeners and clears tab tracking state.
 */
function teardownTabTracker() {
  if (_tabCreatedListener && api.tabs.onCreated) {
    api.tabs.onCreated.removeListener(_tabCreatedListener);
    _tabCreatedListener = null;
  }
  if (_tabRemovedListener && api.tabs.onRemoved) {
    api.tabs.onRemoved.removeListener(_tabRemovedListener);
    _tabRemovedListener = null;
  }
  if (_tabActivatedListener && api.tabs.onActivated) {
    api.tabs.onActivated.removeListener(_tabActivatedListener);
    _tabActivatedListener = null;
  }
  runState.tabStack = [];
  runState.pendingTabSwitch = null;
  runState.metaHostnames = null;
}

// ---------------------------------------------------------------------------
// Tab Tracker — Event Handlers
// ---------------------------------------------------------------------------

/**
 * Handle a newly created tab during a test run.
 * If the tab's hostname matches any hostname in meta.urls and no pending
 * switch is already active, sets up a pendingTabSwitch state and waits for
 * RUNTIME_READY from that tab (with a 10-second timeout).
 *
 * @param {object} tab - The chrome.tabs.Tab object for the new tab
 */
function handleTabCreated(tab) {
  // Only track tabs while a run is active
  if (!runState.running) return;

  // If a pending switch is already active, ignore this tab (first match wins)
  if (runState.pendingTabSwitch) return;

  // Check if the new tab was opened by the locked tab (e.g., target="_blank" click)
  // OR if we can already identify it as a matching hostname
  var hostname = extractHostname(tab.url || tab.pendingUrl || '');
  var isFromLockedTab = tab.openerTabId === runState.lockedTabId;
  var isMatchingUrl = hostname && runState.metaHostnames && runState.metaHostnames[hostname];

  // Only set up pending switch if:
  // 1. The tab was opened by the locked tab (most common case: link click), OR
  // 2. The URL is already known and matches meta.urls
  if (!isFromLockedTab && !isMatchingUrl) {
    return; // Unrelated tab — no state change
  }

  // Set pending tab switch state — step loop will await this promise
  var tabId = tab.id;
  var timeoutId = null;
  var resolveSwitch = null;

  var switchPromise = new Promise(function (resolve) {
    resolveSwitch = resolve;
  });

  timeoutId = setTimeout(function () {
    // Timeout: clear pending switch and resume on current tab
    console.warn('[Tab_Tracker] Timeout waiting for RUNTIME_READY from tab ' + tabId);
    runState.pendingTabSwitch = null;
    resolveSwitch();
  }, 10000);

  runState.pendingTabSwitch = {
    tabId: tabId,
    resolve: resolveSwitch,
    timeoutId: timeoutId,
    promise: switchPromise
  };
}

/**
 * Handle a tab being removed during a test run.
 * If the closed tab is the locked tab, performs fallback logic.
 *
 * @param {number} tabId - The ID of the removed tab
 */
function handleTabRemoved(tabId) {
  // Only handle during an active run
  if (!runState.running) return;

  // If the removed tab is not the locked tab, ignore
  if (tabId !== runState.lockedTabId) return;

  // Fallback logic — implemented in task 4
  fallbackToPreviousTab();
}

/**
 * Handle user switching to a different tab during a test run.
 * Re-activates the locked tab to prevent user from interfering.
 *
 * @param {object} activeInfo - { tabId, windowId }
 */
function handleTabActivated(activeInfo) {
  if (!runState.running) return;
  if (!runState.lockedTabId) return;

  // If the user activated a tab that isn't the locked tab, switch back
  if (activeInfo.tabId !== runState.lockedTabId) {
    // Don't fight if a pending tab switch is happening (we're about to switch anyway)
    if (runState.pendingTabSwitch) return;

    api.tabs.update(runState.lockedTabId, { active: true }).catch(function () {
      // Ignore errors (tab might have been closed)
    });
  }
}

/**
 * Switch execution to a new tab.
 * Pushes the current lockedTabId onto the tab stack, locks the new tab,
 * resolves the pendingTabSwitch promise so the step loop can resume,
 * and clears the timeout.
 *
 * @param {number} tabId - The new tab to switch to
 * @returns {Promise}
 */
function switchToTab(tabId) {
  // Push current locked tab onto stack
  runState.tabStack.push(runState.lockedTabId);

  // Clear the timeout since the switch succeeded
  if (runState.pendingTabSwitch && runState.pendingTabSwitch.timeoutId) {
    clearTimeout(runState.pendingTabSwitch.timeoutId);
  }

  // Capture the resolve function before clearing state
  var resolve = runState.pendingTabSwitch && runState.pendingTabSwitch.resolve;

  // Clear pending state
  runState.pendingTabSwitch = null;

  // Lock the new tab and resolve the wait promise
  return lockTab(tabId).then(function () {
    if (resolve) resolve();
  });
}

/**
 * Fall back to the previous tab when the locked tab is closed.
 * Pops from the tab stack. If the stack is non-empty, locks the new
 * top tab and resumes execution. If the stack is empty, fails the run
 * with a descriptive error.
 */
function fallbackToPreviousTab() {
  // The stack contains previous tabs; the locked tab is NOT in the stack
  if (runState.tabStack.length > 0) {
    var previousTab = runState.tabStack.pop();
    lockTab(previousTab);
  } else {
    // No fallback available — increment fail count and finish with failure
    runState.failCount++;
    console.warn('Active tab closed and no fallback tab available');
    finishRun();
  }
}

/**
 * Lock the active tab for the duration of the test run.
 * Stores the tabId and calls api.tabs.update to keep it active.
 *
 * @param {number} tabId - The tab to lock
 * @returns {Promise}
 */
function lockTab(tabId) {
  runState.lockedTabId = tabId;
  return api.tabs.update(tabId, { active: true });
}

/**
 * Unlock the active tab after a test run ends.
 * Clears the lockedTabId from run state.
 */
function unlockTab() {
  runState.lockedTabId = null;
}

/**
 * Send a single step to the runtime content script and return its response.
 *
 * This wrapper maintains the network-capture attribution tracking on runState:
 * it marks `runState.executing = true` right before the step begins execution
 * (so requests fired during the step are attributed to it, Req 4.1), and when
 * the step resolves/completes it clears `executing` and records the step's
 * index in `runState.lastExecutedIndex` (Req 4.3).
 *
 * @param {object} step - The resolved EXECUTE_STEP message
 * @param {number} stepIndex - The current step index
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
function sendStepToRuntime(step, stepIndex) {
  // A step begins execution now — attribute in-flight requests to it (Req 4.1).
  runState.executing = true;

  function onStepSettled() {
    // The step has resolved/completed — stop attributing to it and remember it
    // as the most recently executed step (Req 4.3).
    runState.executing = false;
    runState.lastExecutedIndex = stepIndex;
  }

  var result;
  try {
    result = dispatchStepToRuntime(step, stepIndex);
  } catch (err) {
    onStepSettled();
    throw err;
  }

  return Promise.resolve(result).then(
    function (value) { onStepSettled(); return value; },
    function (error) { onStepSettled(); throw error; }
  );
}

var CONTENT_SCRIPT_UNAVAILABLE_ERROR =
  'Content script not available on this tab. Reload the page and try again.';

/**
 * Send a message to the content script on the locked tab, tolerating a page
 * load in progress.
 *
 * A step can reload or navigate the page (a click that submits a form, a
 * "Save" that refreshes, ...). The next step is then sent while the old
 * document is gone and the new one has not injected the content script yet, so
 * `tabs.sendMessage` fails with "Could not establish connection". That is
 * expected during a load, not a failure of the test, so keep retrying until the
 * script answers.
 *
 * Gives up (resolving the "Content script not available" result) when:
 *   - the 10s budget is spent (same budget a Navigate step allows), or
 *   - the tab has been fully loaded ('complete') for 3s and the script still
 *     does not answer, i.e. it was genuinely never injected, or
 *   - the tab no longer exists, or the run was stopped.
 * The target tab is re-read on every attempt, so the retry follows a tab switch
 * (a step opened a new tab) or a fallback (the locked tab was closed).
 * Errors other than a missing connection are rethrown unchanged so the callers'
 * existing handling (e.g. "message channel closed") still applies. A message that
 * fails with a missing connection was never delivered, so retrying cannot run a
 * step twice.
 *
 * @param {object} msg - the message to deliver
 * @returns {Promise<object>} the content script's response, or
 *   { ok: false, error } when it never became available
 */
function sendMessageToLockedTab(msg) {
  var deadline = Date.now() + 10000;
  var completeSince = null;

  function notAvailable() {
    return { ok: false, error: CONTENT_SCRIPT_UNAVAILABLE_ERROR };
  }

  function pause(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // The tab being targeted can change while we retry: a step may have opened a
  // new tab (tab tracker switch) or closed the locked one (fallback to the
  // previous tab). The target is therefore re-read on every attempt, and the new
  // tab gets a fresh budget.
  function retargeted(fromTabId) {
    if (runState.lockedTabId === fromTabId) return false;
    deadline = Date.now() + 10000;
    completeSince = null;
    return true;
  }

  function attempt() {
    var tabId = runState.lockedTabId;
    return api.tabs.sendMessage(tabId, msg).catch(function (error) {
      var errMsg = (error && error.message) || '';
      if (errMsg.indexOf('Could not establish connection') === -1) {
        throw error;
      }
      if (runState.stopRequested) {
        return notAvailable();
      }

      // A new tab is opening: let the tab switch settle (the step loop does the
      // same before dispatching), then continue in whichever tab is now locked.
      var pending = runState.pendingTabSwitch && runState.pendingTabSwitch.promise;
      return Promise.resolve(pending).then(function () {
        if (retargeted(tabId)) return attempt();
        if (Date.now() >= deadline) return notAvailable();

        return Promise.resolve(api.tabs.get(tabId)).then(function (tab) {
          if (tab && tab.status === 'complete') {
            if (completeSince === null) {
              completeSince = Date.now();
            } else if (Date.now() - completeSince >= 3000) {
              return notAvailable();
            }
          } else {
            completeSince = null;
          }
          return pause(250).then(attempt);
        }, function () {
          // The tab is gone. If it was the locked tab the tracker falls back to
          // the previous tab; give that a moment to register, then follow it.
          return pause(300).then(function () {
            return retargeted(tabId) ? attempt() : notAvailable();
          });
        });
      });
    });
  }

  return attempt();
}

/**
 * Internal: build the EXECUTE_STEP message and send it to the runtime content
 * script, returning its response. Attribution tracking is handled by the
 * `sendStepToRuntime` wrapper above.
 *
 * @param {object} step - The resolved EXECUTE_STEP message
 * @param {number} stepIndex - The current step index
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
function dispatchStepToRuntime(step, stepIndex) {
  var msg = {};
  var keys = Object.keys(step);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] === '__needsCtxResolve' || keys[i] === '_condDepth' || keys[i] === '_taskPath' || keys[i] === '_checkedPaths' || keys[i] === '_sourcePath') continue;
    msg[keys[i]] = step[keys[i]];
  }
  msg.type = 'EXECUTE_STEP';
  msg.stepIndex = stepIndex;

  // Lazily resolve {{ctx.X}} placeholders that couldn't be resolved during flattening
  if (step.__needsCtxResolve) {
    if (msg.value && typeof msg.value === 'string' && msg.value.indexOf('{{ctx.') !== -1) {
      var resolved = resolveValue(msg.value, {}, runState.contextStore);
      if (resolved && typeof resolved === 'object' && resolved.__ctxError) {
        // Still unresolved — report as step failure
        emitLog(stepIndex, step, false, resolved.__ctxError);
        runState.failCount++;
        runState.stepIndex++;
        return Promise.resolve({ ok: false, error: resolved.__ctxError });
      }
      msg.value = resolved;
    }
    if (msg.url && typeof msg.url === 'string' && msg.url.indexOf('{{ctx.') !== -1) {
      var resolvedUrl = resolveValue(msg.url, {}, runState.contextStore);
      if (resolvedUrl && typeof resolvedUrl === 'object' && resolvedUrl.__ctxError) {
        emitLog(stepIndex, step, false, resolvedUrl.__ctxError);
        runState.failCount++;
        runState.stepIndex++;
        return Promise.resolve({ ok: false, error: resolvedUrl.__ctxError });
      }
      msg.url = resolvedUrl;
    }
  }

  return sendMessageToLockedTab(msg).catch(function (error) {
    var errMsg = (error && error.message) || '';
    if (errMsg.indexOf('message channel closed') !== -1) {
      // The content script on the locked tab was torn down before it could
      // call sendResponse — typically because the step itself opened a new
      // tab (target="_blank", window.open) or navigated the page away.
      // Give chrome.tabs.onCreated a moment to fire and register a pending
      // tab switch before deciding whether this was expected or a real failure.
      return waitForPendingTabSwitch().then(function (switched) {
        if (switched) {
          return { ok: true };
        }
        return { ok: false, error: 'Page navigated away or closed before the step could confirm its result.' };
      });
    }
    throw error;
  });
}

/**
 * Poll briefly for the tab tracker to register a pending tab switch.
 * Used after a "message channel closed" error to distinguish a step that
 * opened a new tab (expected) from an unexpected navigation/close.
 *
 * @returns {Promise<boolean>} resolves true if a pending tab switch appeared
 */
function waitForPendingTabSwitch() {
  var attemptsLeft = 5; // ~250ms total
  return new Promise(function (resolve) {
    (function poll() {
      if (runState.pendingTabSwitch) {
        return resolve(true);
      }
      if (attemptsLeft <= 0) {
        return resolve(false);
      }
      attemptsLeft--;
      setTimeout(poll, 50);
    })();
  });
}

/**
 * Extract context key references and their resolved values from a template string.
 * @param {string} template - Value containing {{ctx.X}} tokens
 * @param {object} contextStore - Current context store
 * @returns {Array<{key: string, value: string}>}
 */
function extractResolvedContext(template, contextStore) {
  var refs = [];
  var seen = {};
  template.replace(/\{\{ctx\.([^}]+)\}\}/g, function(match, keyName) {
    if (!seen[keyName]) {
      seen[keyName] = true;
      refs.push({
        key: keyName,
        value: contextStore.hasOwnProperty(keyName) ? contextStore[keyName] : null
      });
    }
    return match;
  });
  return refs;
}

/**
 * Emit a LOG message to the panel after a step completes.
 *
 * @param {number} stepIndex - The index of the completed step
 * @param {object} step - The step object (with action, target, value)
 * @param {boolean} ok - Whether the step passed
 * @param {string} [error] - Error message if the step failed
 * @param {object} [findTrace] - Structured find trace attached to element-not-found failures
 */
function emitLog(stepIndex, step, ok, error, findTrace) {
  // A step has completed — record it as the most recently executed step so
  // network requests fired between steps are attributed to it (Req 4.3). This
  // covers background-handled steps (navigate/wait/manual/upload/saveExpression)
  // that do not flow through the sendStepToRuntime wrapper.
  if (typeof stepIndex === 'number' && stepIndex >= 0) {
    runState.lastExecutedIndex = stepIndex;
  }

  safeSendMessage(buildLogMsg(stepIndex, step, ok, error, findTrace));
}

/**
 * Emit a LOG message like emitLog, but without swallowing synchronous send
 * errors. Where emitLog routes through safeSendMessage (which try/catches a
 * synchronous throw from runtime.sendMessage), emitLogStrict lets a synchronous
 * throw propagate to the caller so the caller can react (Req 9.4).
 *
 * @param {number} stepIndex - The index of the completed step
 * @param {object} step - The step object (with action, target, value)
 * @param {boolean} ok - Whether the step passed
 * @param {string} [error] - Error message if the step failed
 * @param {object} [findTrace] - Structured find trace attached to failures
 */
function emitLogStrict(stepIndex, step, ok, error, findTrace) {
  if (typeof stepIndex === 'number' && stepIndex >= 0) {
    runState.lastExecutedIndex = stepIndex;
  }

  var logMsg = buildLogMsg(stepIndex, step, ok, error, findTrace);
  // Deliberately NOT wrapped in try/catch: a synchronous throw from
  // runtime.sendMessage propagates to the caller (Req 9.4). The async
  // rejection is still handled so it does not surface as an unhandled rejection.
  var p = api.runtime.sendMessage(logMsg);
  if (p && typeof p.catch === 'function') {
    p.catch(function () { /* async delivery failure is non-fatal */ });
  }
}

/**
 * Build the LOG message payload for a completed step. Shared by emitLog and
 * emitLogStrict so both produce an identical message shape.
 *
 * @param {number} stepIndex - The index of the completed step
 * @param {object} step - The step object (with action, target, value)
 * @param {boolean} ok - Whether the step passed
 * @param {string} [error] - Error message if the step failed
 * @param {object} [findTrace] - Structured find trace attached to failures
 * @returns {object} the LOG message
 */
function buildLogMsg(stepIndex, step, ok, error, findTrace) {
  var logMsg = {
    type: 'LOG',
    stepIndex: stepIndex,
    action: step.action,
    target: step.target || null,
    value: step.value || null,
    ok: ok
  };

  // Resolve the display value at emission time.
  // 1) Object descriptors (dateHelper / runtimeTemplate) resolve to their
  //    concrete value so the run log shows e.g. the formatted date, not the raw
  //    descriptor object (which would render as "[object Object]").
  if (logMsg.value && typeof logMsg.value === 'object' && logMsg.value.type) {
    var resolvedDesc = resolveValue(logMsg.value, step.params || {}, runState.contextStore);
    logMsg.value = (resolvedDesc !== null && typeof resolvedDesc !== 'object') ? resolvedDesc : null;
  }
  // 2) Remaining {{ctx.X}} / {{paramName}} templates in a string value.
  else if (logMsg.value && typeof logMsg.value === 'string' && logMsg.value.indexOf('{{') !== -1) {
    var resolved = resolveValue(logMsg.value, {}, runState.contextStore);
    if (resolved && typeof resolved !== 'object') {
      logMsg.value = resolved;
    }
  }

  // Include action-specific fields
  if (step.url) {
    logMsg.url = step.url;
    // Resolve URL templates too
    if (typeof logMsg.url === 'string' && logMsg.url.indexOf('{{') !== -1) {
      var resolvedUrl = resolveValue(logMsg.url, {}, runState.contextStore);
      if (resolvedUrl && typeof resolvedUrl !== 'object') {
        logMsg.url = resolvedUrl;
      }
    }
  }
  if (step.ms != null) logMsg.ms = step.ms;
  if (step.description) logMsg.description = step.description;
  if (step.name) logMsg.name = step.name;
  if (step.params) logMsg.params = step.params;
  if (step.gone != null) logMsg.gone = step.gone;
  // Condition marker steps carry the evaluated condition and whether the branch was taken
  if (step.condition) logMsg.condition = step.condition;
  if (step.taken != null) logMsg.taken = step.taken;
  // Task path + conditional nesting depth (used to group/indent bodies under
  // their condition row). Forwarded for runtime-spliced steps not in the plan.
  if (step._taskPath) logMsg.taskPath = step._taskPath;
  if (step._condDepth != null) logMsg.taskDepth = (step._taskPath ? step._taskPath.length : 0) + step._condDepth;
  if (error) {
    logMsg.error = error;
  }
  if (findTrace) logMsg.findTrace = findTrace;
  // Table cell accessor: forwarded so the run log can show the targeted
  // row/column (column prefers columnName).
  if (step.accessor) logMsg.accessor = step.accessor;
  // AssertRequest validation metadata: forward the matcher criteria, the
  // expectation (exists/notMade/count), and the observed match count so the
  // run log can show exactly what was validated.
  if (step.action === 'assertRequest') {
    if (step.matcher) logMsg.matcher = step.matcher;
    if (step.expectation) logMsg.expectation = step.expectation;
    if (step._matchCount != null) logMsg.matchCount = step._matchCount;
  }
  // AssertThat resolved values: forward so the panel can render both sides
  // of the comparison (Req 4.1, 4.2, 4.3).
  if (step.action === 'assertThat') {
    if (step._resolvedActual != null) logMsg.resolvedActual = step._resolvedActual;
    if (step._resolvedExpected != null) logMsg.resolvedExpected = step._resolvedExpected;
  }
  // Include context data for successful save steps
  if (ok && (step.action === 'saveText' || step.action === 'saveValue' ||
             step.action === 'saveAttribute' || step.action === 'saveExpression')) {
    var ctxKey = step.contextKey || step.key;
    if (ctxKey) {
      logMsg.contextKey = ctxKey;
      logMsg.savedValue = runState.contextStore[ctxKey];
    }
  }
  // Include resolved context references for assert steps
  if (step.value && typeof step.value === 'string' && step.value.indexOf('{{ctx.') !== -1) {
    logMsg.resolvedContext = extractResolvedContext(step.value, runState.contextStore);
  }
  return logMsg;
}

/**
 * Emit the pass/fail outcome of an assertRequest step through emitLogStrict.
 * If displaying the outcome throws synchronously (the Run_Log display system
 * fails while showing the AssertRequest outcome), halt the run: detach network
 * capture, tear down tab tracking, unlock the tab, and clear the running flag
 * (Req 9.4).
 *
 * @param {number} currentIndex - The assertRequest step index
 * @param {object} step - The assertRequest step
 * @param {boolean} ok - Whether the assertion passed
 * @param {string} [message] - The failure message (when ok is false)
 */
function emitAssertOutcomeOrHalt(currentIndex, step, ok, message) {
  try {
    emitLogStrict(currentIndex, step, ok, ok ? undefined : message);
  } catch (e) {
    // The Run_Log display path failed synchronously — halt the run (Req 9.4).
    detachNetworkCapture();
    teardownTabTracker();
    unlockTab();
    runState.running = false;
  }
}

/**
 * Build and send the STEP_PLAN message to the panel.
 *
 * Each resolved step already carries its full task path (`_taskPath`) and any
 * conditional nesting depth (`_condDepth`), stamped during expandStep. Reading
 * them directly keeps the plan perfectly aligned with the resolved step order
 * (no re-walk, no desync between the plan and what actually runs).
 *
 * @param {Array} resolvedSteps - The flattened step array from flattenSteps()
 * @param {Array} originalSteps - The test's top-level steps array (unused; kept for signature compatibility)
 * @param {object} tasksMap - The spec's tasks map (unused; path comes from resolved steps)
 * @param {Array|Set} checkedSteps - Checked top-level step indices (unused; flattenSteps already applied checks)
 */
function emitStepPlan(resolvedSteps, originalSteps, tasksMap, checkedSteps) {
  var planSteps = [];
  for (var s = 0; s < resolvedSteps.length; s++) {
    var rs = resolvedSteps[s];
    var taskPath = rs._taskPath || [];
    var lastTask = taskPath.length > 0 ? taskPath[taskPath.length - 1] : null;
    // Resolve object descriptors (dateHelper / runtimeTemplate) for the queued
    // plan preview so the row shows a concrete value, not "[object Object]".
    var planValue = rs.value || null;
    if (planValue && typeof planValue === 'object' && planValue.type) {
      var rpv = resolveValue(planValue, rs._params || {}, runState.contextStore);
      planValue = (rpv !== null && typeof rpv !== 'object') ? rpv : null;
    }
    var entry = {
      action: rs.action,
      target: rs.target || null,
      value: planValue,
      url: rs.url || null,
      description: rs.description || null,
      ms: (rs.ms != null) ? rs.ms : null,
      taskName: lastTask ? lastTask.name : null,
      taskLabel: lastTask ? lastTask.label : null,
      taskParams: lastTask ? lastTask.params : null,
      taskPath: taskPath,
      // Base depth is the task nesting; conditional bodies add _condDepth so they
      // indent one level under their condition row.
      taskDepth: taskPath.length + (rs._condDepth || 0)
    };
    if (rs.gone != null) {
      entry.gone = rs.gone;
    }
    if (rs.contextKey != null) {
      entry.contextKey = rs.contextKey;
    }
    // Conditional rows: surface the condition and whether the branch was taken.
    // Note: ctxIf rows are placeholders resolved at runtime; normalize their
    // action to 'condition' so the panel renders them consistently.
    if (rs.action === 'ctxIf') {
      entry.action = 'condition';
    }
    if (rs.condition != null) {
      entry.condition = rs.condition;
    }
    if (rs.taken != null) {
      entry.taken = rs.taken;
    }
    // Table cell accessor: forwarded so the queued plan shows the row/column.
    if (rs.accessor != null) {
      entry.accessor = rs.accessor;
    }
    // apiCall: preview the method and the URL template exactly as declared
    // (tokens unresolved, Req 6.6).
    if (rs.action === 'apiCall') {
      entry.method = rs.method;
      entry.httpMethod = rs.method;
      entry.url = rs.url;
      entry.httpUrl = rs.url;
      entry.pageContext = !!rs.pageContext;
    }
    // assertThat: include the unresolved actual and expected so the panel can
    // show the queued step before it executes (Req 4.4).
    if (rs.action === 'assertThat') {
      entry.actual = rs.actual;
      entry.expected = rs.expected;
    }
    planSteps.push(entry);
  }

  safeSendMessage({ type: 'STEP_PLAN', steps: planSteps });
}

/**
 * Emit a final summary message to the panel.
 *
 * @param {string} type - 'RUN_COMPLETE' or 'RUN_STOPPED'
 * @param {number} total - Total steps attempted
 * @param {number} passed - Steps that passed
 * @param {number} failed - Steps that failed
 */
function emitSummary(type, total, passed, failed) {
  safeSendMessage({
    type: type,
    total: total,
    passed: passed,
    failed: failed
  });
}

// ---------------------------------------------------------------------------
// Data Resolution — resolves Fake descriptors to concrete values at test start
// ---------------------------------------------------------------------------

/**
 * Resolve all Fake placeholders in a test's data map to concrete values.
 * Called once at the start of each test run.
 *
 * @param {object} testData - The test's `data` field from compiled JSON
 *   Shape: { templateName: { __seed?: number, prop: value|FakeDescriptor, ... }, ... }
 * @param {object} [dataSeeds] - Override seeds from UI config
 *   Shape: { templateName: number|null } — number = use this seed, null = force random
 * @returns {object} Flat map of "templateName.propPath" → resolved value
 */
function resolveTestData(testData, dataSeeds) {
  var dataStore = {};
  if (!testData || typeof testData !== 'object') return dataStore;

  var templateNames = Object.keys(testData);
  for (var i = 0; i < templateNames.length; i++) {
    var tmplName = templateNames[i];
    var template = testData[tmplName];

    // Determine seed: config override > JSON __seed > random (no seed)
    var seed = undefined;
    if (dataSeeds && dataSeeds.hasOwnProperty(tmplName)) {
      // Config override: number = use seed, null = force random
      var overrideSeed = dataSeeds[tmplName];
      if (typeof overrideSeed === 'number') {
        seed = overrideSeed;
      }
      // null means force random — leave seed undefined
    } else if (template && template.__seed !== undefined) {
      seed = template.__seed;
    }

    // Activate seeded PRNG if seed is set
    if (seed !== undefined && typeof setSeededRandom === 'function' && typeof mulberry32 === 'function') {
      setSeededRandom(mulberry32(seed));
    }

    resolveTemplateRecursive(tmplName, template, dataStore);

    // Deactivate seeded PRNG after resolving this template
    if (seed !== undefined && typeof setSeededRandom === 'function') {
      setSeededRandom(null);
    }
  }

  // Resolve cross-Data references. A Data value that references another Data's
  // leaf (e.g. `driver: personData.lastName`) was compiled to a
  // `{{data.<name>.<path>}}` token and stored verbatim above. Replace each such
  // token with the already-resolved value of the referenced path so the two
  // share the SAME generated value. A fixpoint loop handles reference chains and
  // forward references (a ref to a Data resolved later in the map); a bounded
  // iteration count guards against reference cycles.
  resolveCrossDataReferences(dataStore);

  return dataStore;
}

/**
 * In-place resolution of `{{data.X.Y}}` tokens that appear as values in the flat
 * dataStore (cross-Data references). Each token is replaced with the stored
 * value at the referenced path. Runs to a fixpoint so chains (A→B→C) and forward
 * references resolve regardless of key order; capped at dataStore-size iterations
 * so a reference cycle degrades gracefully (leaves the unresolved token in place)
 * rather than looping forever.
 *
 * Only string values are considered. A value that is exactly one token resolves
 * to the referenced value with its original type preserved (e.g. a number stays
 * a number); a token embedded in a larger string is substituted as text.
 *
 * @param {object} dataStore - flat map of dotPath → value (mutated in place)
 */
function resolveCrossDataReferences(dataStore) {
  if (!dataStore || typeof dataStore !== 'object') return;
  var EXACT = /^\{\{data\.([^}]+)\}\}$/;
  var EMBEDDED = /\{\{data\.([^}]+)\}\}/g;
  var keys = Object.keys(dataStore);
  var maxPasses = keys.length + 1;

  for (var pass = 0; pass < maxPasses; pass++) {
    var changedAny = false;
    for (var ki = 0; ki < keys.length; ki++) {
      var key = keys[ki];
      var val = dataStore[key];

      // Runtime-template descriptor: concatenate its parts into a concrete
      // string. String parts may carry {{data.*}} tokens (cross-Data refs);
      // dateHelper parts resolve to a formatted date. A referenced data path
      // that is not yet resolved (still a token or another runtimeTemplate)
      // defers this descriptor to a later pass.
      if (val && typeof val === 'object' && val.type === 'runtimeTemplate') {
        var tmplParts = Array.isArray(val.parts) ? val.parts : [];
        var out = '';
        var ready = true;
        for (var pi = 0; pi < tmplParts.length; pi++) {
          var part = tmplParts[pi];
          if (typeof part === 'string') {
            // Resolve any {{data.X.Y}} tokens embedded in this string part.
            if (part.indexOf('{{data.') !== -1) {
              var partResolved = part.replace(/\{\{data\.([^}]+)\}\}/g, function (m, refPath) {
                if (dataStore.hasOwnProperty(refPath)) {
                  var rv = dataStore[refPath];
                  if (rv && typeof rv === 'object') {
                    // Referenced leaf not yet a concrete scalar (dateHelper /
                    // runtimeTemplate) — defer.
                    ready = false;
                    return m;
                  }
                  if (typeof rv === 'string' && rv.indexOf('{{data.') !== -1) {
                    ready = false; // still an unresolved token — defer
                    return m;
                  }
                  return String(rv);
                }
                ready = false; // unknown path (maybe resolved later) — defer
                return m;
              });
              out += partResolved;
            } else {
              out += part;
            }
          } else if (part && typeof part === 'object' && part.type === 'dateHelper') {
            out += String(resolveDateHelper(part));
          } else if (part && typeof part === 'object') {
            // Unknown descriptor part — contribute empty, do not block.
            out += '';
          } else {
            out += String(part);
          }
        }
        if (ready) {
          dataStore[key] = out;
          changedAny = true;
        }
        continue;
      }

      if (typeof val !== 'string') continue;
      if (val.indexOf('{{data.') === -1) continue;

      var exact = val.match(EXACT);
      if (exact) {
        var refPath = exact[1];
        // Only resolve when the referenced path exists AND is not itself still
        // an unresolved cross-data token (so chains settle in a later pass).
        if (dataStore.hasOwnProperty(refPath)) {
          var refVal = dataStore[refPath];
          if (!(typeof refVal === 'string' && refVal.indexOf('{{data.') !== -1)) {
            dataStore[key] = refVal; // preserve original type
            changedAny = true;
          }
        }
        continue;
      }

      // Embedded token(s) within a larger string → text substitution.
      var replaced = val.replace(EMBEDDED, function (match, refPath2) {
        if (dataStore.hasOwnProperty(refPath2)) {
          var rv = dataStore[refPath2];
          if (!(typeof rv === 'string' && rv.indexOf('{{data.') !== -1)) {
            return String(rv);
          }
        }
        return match; // leave unresolved for a later pass (or cycle)
      });
      if (replaced !== val) {
        dataStore[key] = replaced;
        changedAny = true;
      }
    }
    if (!changedAny) break;
  }
}

/**
 * Recursively resolve a template object, building dot-path keys.
 * Fake descriptors are resolved to concrete values via resolveFake().
 * Nested objects are traversed to build deeper dot-paths.
 * Static literals are stored as-is.
 *
 * @param {string} prefix - Current dot-path prefix (e.g., "patient" or "patient.address")
 * @param {object} obj - Current template node
 * @param {object} dataStore - Target flat map to populate
 */
function resolveTemplateRecursive(prefix, obj, dataStore) {
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    // Skip internal __seed metadata field
    if (key === '__seed') continue;
    var value = obj[key];
    var path = prefix + '.' + key;

    if (value && typeof value === 'object' && value.type === 'fake') {
      // Fake descriptor → resolve to concrete value
      dataStore[path] = resolveFake(value);
    } else if (value && typeof value === 'object' && value.type === 'dateHelper') {
      // Date-helper descriptor → store the descriptor itself as a single leaf
      // (do NOT recurse/explode it into .type/.kind/.offset/.format). The panel
      // renders it as its source expression (e.g. nextWeek('MM/DD/YYYY')), and
      // the step-substitution path resolves it to a concrete date on demand.
      dataStore[path] = value;
    } else if (value && typeof value === 'object' && value.type === 'runtimeTemplate') {
      // Runtime-template descriptor (a Data value composed from a template
      // literal, e.g. `${patientData.lastName}, ${patientData.firstName}`) →
      // store the descriptor as a single leaf. It is concatenated and resolved
      // (including any embedded {{data.*}} references) by
      // resolveCrossDataReferences once all plain leaves are in the store.
      dataStore[path] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      // Nested object → recurse
      resolveTemplateRecursive(path, value, dataStore);
    } else {
      // Static literal value
      dataStore[path] = value;
    }
  }
}

/**
 * Start a test run. Flattens steps, locks the tab, and begins the step loop.
 *
 * @param {number} tabId - The active tab id to lock
 * @param {object} test - The test object from the spec (has .name and .steps)
 * @param {object} spec - The full spec object (has .tasks, .pageElements)
 * @param {Array|Set} checkedSteps - The checked step indexes
 * @returns {Promise}
 */
function startRun(tabId, test, spec, checkedSteps, config) {
  resetRunState();

  if (config) {
    runState.config = config;
  }

  // Resolve test data (Fake descriptors → concrete values) before step execution
  if (test.data) {
    if (typeof resetSequenceCounters === 'function') resetSequenceCounters();
    var dataSeeds = (config && config.dataSeeds) || {};
    runState.dataStore = resolveTestData(test.data, dataSeeds);
    // Build effective seeds map to send to the panel
    var effectiveSeeds = {};
    var tmplNames = Object.keys(test.data);
    for (var si = 0; si < tmplNames.length; si++) {
      var tn = tmplNames[si];
      if (dataSeeds.hasOwnProperty(tn) && typeof dataSeeds[tn] === 'number') {
        effectiveSeeds[tn] = dataSeeds[tn];
      } else if (test.data[tn] && test.data[tn].__seed !== undefined) {
        effectiveSeeds[tn] = test.data[tn].__seed;
      }
    }
    safeSendMessage({ type: 'DATA_RESOLVED', data: runState.dataStore, seeds: effectiveSeeds });
  }

  var resolvedSteps = flattenSteps(
    test.steps,
    spec.tasks || {},
    spec.pageElements || {},
    checkedSteps
  );

  emitStepPlan(resolvedSteps, test.steps, spec.tasks || {}, checkedSteps);

  runState.running = true;
  runState.startedAt = new Date().toISOString();
  runState.contextStore = {};
  runState.currentTestName = test.name || '';
  runState.steps = resolvedSteps;
  runState.spec = spec;
  runState.stepIndex = 0;
  runState.passCount = 0;
  runState.failCount = 0;

  return lockTab(tabId).then(function () {
    initTabTracker();
    // Attach network capture to the locked tab as soon as the tab is locked
    // (Req 2.1, 2.2). Attach failure is non-fatal — the run continues without
    // captured requests — so we don't block the step loop on the result.
    attachNetworkCapture(runState.lockedTabId);
    return runStepLoop();
  });
}

/**
 * Execute steps sequentially. Halts on failure or stop request.
 * Checks pause state before each step. Inserts a speed delay before
 * dispatching each step to the runtime. On failure, enters
 * awaiting-action state if retry/skip is enabled; otherwise halts immediately.
 * Emits LOG after each step and a summary on completion.
 *
 * @returns {Promise}
 */
function runStepLoop() {
  if (runState.stepIndex >= runState.steps.length || runState.stopRequested) {
    // Natural completion (all steps done, not a stop) keeps network capture
    // attached for a short grace window so requests the LAST step fired are
    // still captured and attributed to it before teardown. A stop ends promptly.
    if (!runState.stopRequested) {
      return finishRunWithNetworkGrace();
    }
    return finishRun();
  }

  // If awaiting user action (retry/skip), do not advance
  if (runState.awaitingAction) {
    return Promise.resolve();
  }

  // If paused, wait for continueRun() to resolve the pause promise
  var waitForPause;
  if (runState.paused) {
    waitForPause = new Promise(function (resolve) {
      runState.pauseResolve = resolve;
    });
  } else {
    waitForPause = Promise.resolve();
  }

  return waitForPause.then(function () {
    // After unpausing, check if stop was requested while paused
    if (runState.stopRequested) {
      return finishRun();
    }

    // If a tab switch is pending, wait for it to complete before dispatching
    var waitForTabSwitch;
    if (runState.pendingTabSwitch && runState.pendingTabSwitch.promise) {
      waitForTabSwitch = runState.pendingTabSwitch.promise;
    } else {
      waitForTabSwitch = Promise.resolve();
    }

    return waitForTabSwitch.then(function () {
    // Check stop again after tab switch wait
    if (runState.stopRequested) {
      return finishRun();
    }

    var currentIndex = runState.stepIndex;
    var step = runState.steps[currentIndex];

    // Handle navigate steps in the background (don't send to runtime)
    if (step.action === 'navigate') {
      safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'navigate', url: step.url });
      return handleNavigateStep(step, currentIndex);
    }

    // Handle wait steps in the background (don't send to runtime)
    if (step.action === 'wait') {
      safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'wait', ms: step.ms });
      return handleWaitStep(step, currentIndex);
    }

    // Handle manual steps in the background (don't send to runtime)
    if (step.action === 'manual') {
      safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'manual', description: step.description });
      return handleManualStep(step, currentIndex);
    }

    // Handle upload steps in the background — fetch file, then send to runtime with data
    if (step.action === 'upload') {
      safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'upload', target: step.target, value: step.value });
      return handleUploadStep(step, currentIndex);
    }

    // Handle apiCall steps in the background (HTTP request, not a DOM step)
    if (step.action === 'apiCall') {
      return handleApiCallStep(step, currentIndex);
    }

    // Handle assertThat steps entirely in the background (no DOM, no content script)
    if (step.action === 'assertThat') {
      safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'assertThat' });
      return handleAssertThatStep(step, currentIndex);
    }

    // Handle saveExpression steps entirely in the background (no message sent to runtime)
    if (step.action === 'saveExpression') {
      var resolvedValue = resolveValue(step.value, {}, runState.contextStore);
      if (resolvedValue !== null && resolvedValue !== undefined) {
        if (typeof resolvedValue === 'object' && resolvedValue.__ctxError) {
          // Context key reference error within the expression
          emitLog(currentIndex, step, false, resolvedValue.__ctxError);
          runState.failCount++;
          // Check if retry/skip is enabled
          if (runState.config.allowRetryOnFailure || runState.config.allowContinueOnFailure) {
            runState.awaitingAction = true;
            runState.failedStepIndex = currentIndex;
            safeSendMessage({
              type: 'STEP_FAILED_AWAITING_ACTION',
              stepIndex: currentIndex,
              action: step.action,
              target: null,
              value: step.value || null,
              error: resolvedValue.__ctxError
            });
            return;
          }
          // Halt run on failure
          detachNetworkCapture(); // Req 2.4 (interrupted early exit)
          teardownTabTracker();
          unlockTab();
          runState.running = false;
          emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
          return;
        }
        runState.contextStore[step.key] = String(resolvedValue);
      } else {
        runState.contextStore[step.key] = '';
      }
      emitLog(currentIndex, step, true);
      runState.passCount++;
      runState.stepIndex++;
      return runStepLoop();
    }

    // Handle assertRequest steps entirely in the background (no message sent to
    // runtime — this is NOT a DOM step). Evaluate the matcher/expectation against
    // the captured request set, then emit a pass/fail LOG and advance or halt.
    // (Req 6.5, 6.12, 7.1, 7.2, 7.4, 7.5, 8.2, 8.3, 9.1, 9.2, 9.3)
    if (step.action === 'assertRequest') {
      safeSendMessage({ type: 'STEP_STARTING', stepIndex: currentIndex, action: 'assertRequest' });

      var evaluateAssertRequestFn = _ncFn('evaluateAssertRequest');
      var assertResult = evaluateAssertRequestFn
        ? evaluateAssertRequestFn(step, getCapturedRequests())
        : { ok: false, matchCount: 0, message: 'AssertRequest evaluation unavailable' };

      // Stash the observed match count so buildLogMsg can forward it to the panel
      // as validation metadata (shown in the AssertRequest log entry).
      step._matchCount = assertResult ? assertResult.matchCount : 0;

      if (assertResult && assertResult.ok) {
        // Pass — emit a passing LOG (halts the run if display fails, Req 9.4),
        // record the step as executed, and advance the loop (mirrors saveExpression).
        emitAssertOutcomeOrHalt(currentIndex, step, true);
        if (!runState.running) return; // display-failure halt (Req 9.4)
        runState.passCount++;
        runState.stepIndex++;
        return runStepLoop();
      }

      // Fail — emit a failing LOG with the failure message (halts on display
      // failure, Req 9.4), then halt the run using the standard early-exit sequence.
      var assertMessage = (assertResult && assertResult.message) || 'AssertRequest failed';
      emitAssertOutcomeOrHalt(currentIndex, step, false, assertMessage);
      runState.failCount++;
      if (!runState.running) return; // display-failure halt already tore down (Req 9.4)
      detachNetworkCapture(); // Req 2.4 (failed early exit)
      teardownTabTracker();
      unlockTab();
      runState.running = false;
      emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
      return;
    }

    // Handle condition marker steps (param-based if/When, resolved at flatten time).
    // These are non-executing log-only rows that show the branch decision.
    if (step.action === 'condition') {
      emitLog(currentIndex, step, true);
      runState.passCount++;
      runState.stepIndex++;
      return runStepLoop();
    }

    // Handle ctxIf steps: evaluate context-based condition at runtime, log the
    // decision, and splice in then-steps when the condition is met.
    if (step.action === 'ctxIf') {
      var ctxConditionMet = evaluateCondition(step.condition, step._params || {}, runState.contextStore);
      var ctxBaseDepth = step._condDepth || 0;
      var ctxTaskPath = step._taskPath || [];
      if (ctxConditionMet) {
        // Condition met: expand then-steps and splice them into the steps array,
        // nested one level deeper than the condition row.
        var ctxIfExpanded = [];
        for (var ci = 0; ci < step.then.length; ci++) {
          var ctxSourcePath = step._sourcePath + '.' + ci;
          if (step._checkedPaths && !hasSelectedPath(step._checkedPaths, ctxSourcePath)) continue;
          var ctxExpanded = expandStep(step.then[ci], step._tasksMap || {}, step._pageElements || {}, step._params || {}, ctxTaskPath, step._checkedPaths, ctxSourcePath);
          for (var cj = 0; cj < ctxExpanded.length; cj++) {
            var ctxChild = ctxExpanded[cj];
            ctxChild._condDepth = (ctxChild._condDepth || 0) + ctxBaseDepth + 1;
            ctxIfExpanded.push(ctxChild);
          }
        }
        // Insert expanded steps right after this ctxIf step
        var spliceArgs = [currentIndex + 1, 0].concat(ctxIfExpanded);
        Array.prototype.splice.apply(runState.steps, spliceArgs);
      }
      // Emit a visible "condition" log row showing whether the branch was taken.
      emitLog(currentIndex, { action: 'condition', condition: step.condition, taken: ctxConditionMet, _condDepth: ctxBaseDepth, _taskPath: ctxTaskPath }, true);
      runState.passCount++;
      // Advance past the ctxIf step (whether condition was met or not)
      runState.stepIndex++;
      return runStepLoop();
    }

    // Apply speed delay before dispatching step to runtime
    return applySpeedDelay(runState.config.executionSpeed).then(function () {
      // Check stop again after the delay
      if (runState.stopRequested) {
        return finishRun();
      }

      // Emit "step starting" to give the panel immediate feedback
      var startMsg = {
        type: 'STEP_STARTING',
        stepIndex: currentIndex,
        action: step.action
      };
      if (step.target) startMsg.target = step.target;
      if (step.value) startMsg.value = step.value;
      if (step.url) startMsg.url = step.url;
      if (step.ms != null) startMsg.ms = step.ms;
      if (step.description) startMsg.description = step.description;
      if (step.name) startMsg.name = step.name;
      if (step.params) startMsg.params = step.params;
      if (step.gone != null) startMsg.gone = step.gone;
      // Runtime-spliced conditional bodies carry their task path + nesting depth
      // so the run view can group and indent them under the condition row.
      if (step._taskPath) startMsg.taskPath = step._taskPath;
      if (step._condDepth != null) startMsg.taskDepth = (step._taskPath ? step._taskPath.length : 0) + step._condDepth;
      // Table cell accessor: forwarded so the in-progress row shows the row/column.
      if (step.accessor) startMsg.accessor = step.accessor;
      safeSendMessage(startMsg);

      return sendStepToRuntime(step, currentIndex).then(function (result) {
        if (runState.stopRequested) {
          return finishRun();
        }

        var ok = result && result.ok;
        var error = result && result.error;

        if (ok) {
          runState.passCount++;

          // Store savedValue in context store for DOM save actions
          if (step.action === 'saveText' || step.action === 'saveAttribute' || step.action === 'saveValue') {
            if (result.savedValue !== undefined) {
              runState.contextStore[step.contextKey] = result.savedValue;
            }
          }
        } else {
          runState.failCount++;
        }

        // Emit LOG for this step
        emitLog(currentIndex, step, !!ok, error || undefined, result && result.findTrace);

        if (!ok) {
          // Check if retry or skip is enabled
          var canRetry = runState.config.allowRetryOnFailure;
          var canSkip = runState.config.allowContinueOnFailure;

          if (canRetry || canSkip) {
            // Enter awaiting-action state — keep run alive, tab locked, pause loop
            runState.awaitingAction = true;
            runState.failedStepIndex = currentIndex;

            // Emit STEP_FAILED_AWAITING_ACTION to panel
            safeSendMessage({
              type: 'STEP_FAILED_AWAITING_ACTION',
              stepIndex: currentIndex,
              action: step.action,
              target: step.target || null,
              value: step.value || null,
              error: error || 'Step failed'
            });

            // Do NOT halt or unlock tab — just pause the loop
            return;
          }

          // v1 behavior: halt run on failure immediately
          detachNetworkCapture(); // Req 2.4 (failed early exit)
          teardownTabTracker();
          unlockTab();
          runState.running = false;
          emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
          return;
        }

        // Advance to next step
        runState.stepIndex++;
        // Yield to macrotask queue to allow chrome.tabs.onCreated to fire
        // before the next step is dispatched (handles target="_blank" tab opens)
        return new Promise(function (resolve) { setTimeout(resolve, 0); }).then(function () {
          return runStepLoop();
        });
      });
    });
    }); // end waitForTabSwitch.then
  });
}

/**
 * Handle an assertThat step entirely in the background (no DOM, no content script).
 * Resolves both actual and expected values, compares with exact string equality,
 * and emits LOG before advancing or entering the retry/skip/halt path.
 *
 * @param {object} step - Compiled assertThat step { action, actual, expected, _params, _taskPath }
 * @param {number} currentIndex - The current step index
 * @returns {Promise}
 */
function handleAssertThatStep(step, currentIndex) {
  var params = step._params || {};

  // Defensive guard: fail immediately if actual or expected is missing or empty.
  var missing = [];
  if (!step.actual || typeof step.actual !== 'string' || step.actual === '') missing.push('actual');
  if (!step.expected || typeof step.expected !== 'string' || step.expected === '') missing.push('expected');
  if (missing.length > 0) {
    var guardError = 'assertThat step is missing required field(s): ' + missing.join(', ');
    emitLog(currentIndex, step, false, guardError);
    runState.failCount++;
    if (runState.config.allowRetryOnFailure || runState.config.allowContinueOnFailure) {
      runState.awaitingAction = true;
      runState.failedStepIndex = currentIndex;
      safeSendMessage({
        type: 'STEP_FAILED_AWAITING_ACTION',
        stepIndex: currentIndex,
        action: step.action,
        target: null,
        value: null,
        error: guardError
      });
      return Promise.resolve();
    }
    detachNetworkCapture();
    teardownTabTracker();
    unlockTab();
    runState.running = false;
    emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
    return Promise.resolve();
  }

  // Resolve actual value
  var resolvedActual = resolveValue(step.actual, params, runState.contextStore, true);
  if (resolvedActual && typeof resolvedActual === 'object') {
    var actualError = resolvedActual.__ctxError || resolvedActual.__dataError || resolvedActual.__paramError || 'Token resolution failed';
    emitLog(currentIndex, step, false, actualError);
    runState.failCount++;
    if (runState.config.allowRetryOnFailure || runState.config.allowContinueOnFailure) {
      runState.awaitingAction = true;
      runState.failedStepIndex = currentIndex;
      safeSendMessage({
        type: 'STEP_FAILED_AWAITING_ACTION',
        stepIndex: currentIndex,
        action: step.action,
        target: null,
        value: null,
        error: actualError
      });
      return Promise.resolve();
    }
    detachNetworkCapture();
    teardownTabTracker();
    unlockTab();
    runState.running = false;
    emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
    return Promise.resolve();
  }

  // Resolve expected value
  var resolvedExpected = resolveValue(step.expected, params, runState.contextStore, true);
  if (resolvedExpected && typeof resolvedExpected === 'object') {
    var expectedError = resolvedExpected.__ctxError || resolvedExpected.__dataError || resolvedExpected.__paramError || 'Token resolution failed';
    emitLog(currentIndex, step, false, expectedError);
    runState.failCount++;
    if (runState.config.allowRetryOnFailure || runState.config.allowContinueOnFailure) {
      runState.awaitingAction = true;
      runState.failedStepIndex = currentIndex;
      safeSendMessage({
        type: 'STEP_FAILED_AWAITING_ACTION',
        stepIndex: currentIndex,
        action: step.action,
        target: null,
        value: null,
        error: expectedError
      });
      return Promise.resolve();
    }
    detachNetworkCapture();
    teardownTabTracker();
    unlockTab();
    runState.running = false;
    emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
    return Promise.resolve();
  }

  // Exact string comparison
  var passed = resolvedActual === resolvedExpected;

  // Stash resolved values on the step so buildLogMsg can forward them to the panel.
  step._resolvedActual = resolvedActual;
  step._resolvedExpected = resolvedExpected;

  if (passed) {
    emitLog(currentIndex, step, true);
    runState.passCount++;
    runState.stepIndex++;
    return new Promise(function (resolve) { setTimeout(resolve, 0); }).then(function () {
      return runStepLoop();
    });
  }

  // Failure path
  var failError = 'AssertThat failed: actual "' + resolvedActual + '" does not equal expected "' + resolvedExpected + '"';
  emitLog(currentIndex, step, false, failError);
  runState.failCount++;

  if (runState.config.allowRetryOnFailure || runState.config.allowContinueOnFailure) {
    runState.awaitingAction = true;
    runState.failedStepIndex = currentIndex;
    safeSendMessage({
      type: 'STEP_FAILED_AWAITING_ACTION',
      stepIndex: currentIndex,
      action: step.action,
      target: null,
      value: null,
      error: failError
    });
    return Promise.resolve();
  }

  detachNetworkCapture();
  teardownTabTracker();
  unlockTab();
  runState.running = false;
  emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
  return Promise.resolve();
}

var API_CALL_ERROR_MAX_CHARS = 500;

/**
 * Collect the real values of every sensitive header and secret-named JSON body
 * field of a resolved apiCall request, so they can be scrubbed from error text.
 *
 * @param {object} resolved - Output of resolveApiCallStep
 * @param {string[]} secretNames
 * @returns {string[]}
 */
function collectApiCallSecretValues(resolved, secretNames) {
  var values = [];
  if (!resolved) return values;
  var isSensitive = _ncFn('isSensitiveHeaderName');

  if (resolved.headers && isSensitive) {
    Object.keys(resolved.headers).forEach(function (name) {
      var v = resolved.headers[name];
      if (isSensitive(name, secretNames) && v != null && v !== '') values.push(String(v));
    });
  }

  function walk(node) {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === 'object') {
      Object.keys(node).forEach(function (k) {
        if (secretNames.indexOf(k) !== -1 && node[k] != null && node[k] !== '' && typeof node[k] !== 'object') {
          values.push(String(node[k]));
        }
        walk(node[k]);
      });
    }
  }
  if (secretNames.length > 0 && resolved.jsonBody !== undefined) walk(resolved.jsonBody);
  return values;
}

/**
 * Masked display fields shared by STEP_STARTING (headers/method/url/context).
 */
function buildApiCallDisplayBase(step, resolved, secretValues) {
  var secretNames = step.secretNames || [];
  var maskHeaders = _ncFn('maskApiCallHeaders');
  var maskStr = _ncFn('maskSecretsInString');
  var url = resolved ? resolved.url : step.url;
  var headers = resolved ? resolved.headers : step.headers;
  return {
    httpMethod: step.method,
    httpUrl: maskStr ? maskStr(url, secretValues) : url,
    pageContext: !!step.pageContext,
    headers: maskHeaders ? maskHeaders(headers || {}, secretNames) : {}
  };
}

/**
 * Wait while the run is paused; resolves immediately when it is not.
 * @returns {Promise}
 */
function waitWhileApiCallPaused() {
  if (!runState.paused) return Promise.resolve();
  return new Promise(function (resolve) {
    runState.pauseResolve = resolve;
  });
}

/**
 * Execute one apiCall attempt: resolve tokens, honor pause/stop, send (or
 * dispatch), evaluate and save. Never rejects.
 *
 * Resolves with { aborted: true } when the run was stopped before or during the
 * request (no LOG is produced for an aborted step), otherwise
 * { ok, error?, fields } where `fields` are the masked LOG/display fields.
 *
 * @param {object} step - Compiled apiCall step (with _params/_taskPath)
 * @param {number} currentIndex
 * @param {boolean} announce - Emit STEP_STARTING (false on retry)
 * @returns {Promise<object>}
 */
function runApiCallAttempt(step, currentIndex, announce) {
  var secretNames = step.secretNames || [];
  var maskStr = _ncFn('maskSecretsInString');
  var resolution = resolveApiCallStep(step, step._params || {}, runState.contextStore);
  var resolved = resolution.ok ? resolution.resolved : null;
  var secretValues = collectApiCallSecretValues(resolved, secretNames);
  var base = buildApiCallDisplayBase(step, resolved, secretValues);

  // The request is "executing" from here so page-context traffic is attributed to it.
  runState.executing = true;
  function settle() {
    runState.executing = false;
    runState.lastExecutedIndex = currentIndex;
  }

  if (announce) {
    var startMsg = { type: 'STEP_STARTING', stepIndex: currentIndex, action: 'apiCall' };
    Object.keys(base).forEach(function (k) { startMsg[k] = base[k]; });
    if (step._taskPath) startMsg.taskPath = step._taskPath;
    if (step._condDepth != null) startMsg.taskDepth = (step._taskPath ? step._taskPath.length : 0) + step._condDepth;
    safeSendMessage(startMsg);
  }

  function failure(errorText, response) {
    var masked = maskStr ? maskStr(errorText, secretValues) : String(errorText);
    var fields = {};
    Object.keys(base).forEach(function (k) { fields[k] = base[k]; });
    var res = response || {};
    if (res.ok && res.status !== undefined && res.status !== null) {
      fields.statusCode = res.status;
      fields.statusText = res.statusText || '';
    }
    fields.elapsedMs = Math.max(0, Math.round(res.elapsedMs || 0));
    fields.outcome = 'fail';
    attachApiCallBody(fields, res, secretNames);
    return { ok: false, error: masked.slice(0, API_CALL_ERROR_MAX_CHARS), fields: fields };
  }

  if (!resolution.ok) {
    settle();
    return Promise.resolve(failure(resolution.error, null));
  }

  return waitWhileApiCallPaused().then(function () {
    // Never send while paused or once stopped.
    if (runState.stopRequested) return { aborted: true };

    var sending = step.pageContext
      ? dispatchApiCallToPage(resolved, resolved.timeoutMs, currentIndex)
      : sendApiCallFromBackground(resolved, resolved.timeoutMs);

    return sending.then(function (response) {
      if (runState.stopRequested || (response && response.aborted)) return { aborted: true };

      var outcome = saveApiCallResult(step, response, runState.contextStore, function (message) {
        emitApiCallInfo(message);
      });
      if (!outcome.ok) return failure(outcome.error || 'apiCall failed', outcome.response || response);

      var fields = {};
      Object.keys(base).forEach(function (k) { fields[k] = base[k]; });
      fields.statusCode = response.status;
      fields.statusText = response.statusText || '';
      fields.elapsedMs = Math.max(0, Math.round(response.elapsedMs || 0));
      fields.outcome = 'pass';
      attachApiCallBody(fields, response, secretNames);
      var savedKey = step.saveKey || step.saveStatusKey;
      if (savedKey) {
        fields.contextKey = savedKey;
        fields.savedValue = secretNames.indexOf(savedKey) !== -1
          ? '***'
          : runState.contextStore[savedKey];
      }
      return { ok: true, fields: fields };
    });
  }).then(function (result) {
    settle();
    return result;
  }, function (err) {
    settle();
    return failure((err && err.message) || 'apiCall failed', null);
  });
}

/**
 * Attach the truncated (10,000 chars) and masked response body to the fields.
 */
function attachApiCallBody(fields, response, secretNames) {
  if (!response || response.responseBody === undefined || response.responseBody === null) return;
  var text = String(response.responseBody);
  var maskBody = _ncFn('maskApiCallBody');
  if (secretNames.length > 0 && maskBody) {
    try {
      text = JSON.stringify(maskBody(JSON.parse(text), secretNames));
    } catch (e) { /* not JSON: shown as received */ }
  }
  var truncate = _ncFn('truncateApiCallDisplayBody');
  var t = truncate ? truncate(text) : { text: text.slice(0, 10000), truncated: text.length > 10000 };
  fields.bodyPreview = t.text;
  fields.bodyTruncated = t.truncated;
}

/** Copy the masked apiCall fields onto a message. */
function mergeApiCallFields(msg, fields) {
  Object.keys(fields).forEach(function (k) { msg[k] = fields[k]; });
  return msg;
}

/**
 * Record a masked apiCall result for persistence and, unless `silent`, emit
 * exactly one LOG message for the step.
 */
function recordApiCallResult(currentIndex, step, ok, error, fields, silent) {
  if (typeof currentIndex === 'number' && currentIndex >= 0) {
    runState.lastExecutedIndex = currentIndex;
  }
  var logMsg = {
    type: 'LOG',
    stepIndex: currentIndex,
    action: 'apiCall',
    target: null,
    value: null,
    ok: !!ok
  };
  if (step._taskPath) logMsg.taskPath = step._taskPath;
  if (step._condDepth != null) logMsg.taskDepth = (step._taskPath ? step._taskPath.length : 0) + step._condDepth;
  if (error) logMsg.error = error;
  mergeApiCallFields(logMsg, fields);

  if (!runState.apiCallRecords) runState.apiCallRecords = [];
  var rec = Object.assign({}, logMsg);
  delete rec.type;
  rec._secretNames = step.secretNames || [];
  runState.apiCallRecords.push(rec);

  if (!silent) safeSendMessage(logMsg);
}

/**
 * Handle an apiCall step: apply the speed delay, emit one masked STEP_STARTING,
 * resolve/send/evaluate/save, emit one LOG, then advance or run the shared
 * retry/skip/halt failure handling.
 *
 * @param {object} step - Compiled apiCall step
 * @param {number} currentIndex
 * @returns {Promise}
 */
function handleApiCallStep(step, currentIndex) {
  return applySpeedDelay(runState.config.executionSpeed).then(function () {
    if (runState.stopRequested) return finishRun();

    // Do not start (or send) while paused; resumes as soon as continue is received.
    return waitWhileApiCallPaused().then(function () {
      if (runState.stopRequested) return finishRun();

      return runApiCallAttempt(step, currentIndex, true).then(function (result) {
        if (result.aborted || runState.stopRequested) return finishRun();

        var ok = !!result.ok;
        if (ok) { runState.passCount++; } else { runState.failCount++; }

        recordApiCallResult(currentIndex, step, ok, result.error, result.fields, false);

        if (!ok) {
          if (runState.config.allowRetryOnFailure || runState.config.allowContinueOnFailure) {
            runState.awaitingAction = true;
            runState.failedStepIndex = currentIndex;
            safeSendMessage({
              type: 'STEP_FAILED_AWAITING_ACTION',
              stepIndex: currentIndex,
              action: 'apiCall',
              target: null,
              value: null,
              error: result.error || 'Step failed'
            });
            return;
          }
          detachNetworkCapture();
          teardownTabTracker();
          unlockTab();
          runState.running = false;
          emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
          return;
        }

        runState.stepIndex++;
        return new Promise(function (resolve) { setTimeout(resolve, 0); }).then(function () {
          return runStepLoop();
        });
      });
    });
  });
}

/**
 * Handle a navigate step: update the tab URL, then wait for RUNTIME_READY
 * from the content script on the new page. Times out after 10 seconds.
 *
 * @param {object} step - The navigate step (has step.url)
 * @param {number} currentIndex - The current step index
 * @returns {Promise}
 */
function handleNavigateStep(step, currentIndex) {
  // Resolve relative URLs against the current page URL (not the extension URL)
  var navigateUrl = step.url;

  function doNavigate(resolvedUrl) {
    return api.tabs.update(runState.lockedTabId, { url: resolvedUrl }).then(function () {
      return new Promise(function (resolve, reject) {
        var timeoutId = null;
        var listener = null;

        listener = function (message, sender) {
          // Only accept RUNTIME_READY from the locked tab
          var fromTab = sender && sender.tab && sender.tab.id === runState.lockedTabId;
          if (message && message.type === 'RUNTIME_READY' && fromTab) {
            clearTimeout(timeoutId);
            api.runtime.onMessage.removeListener(listener);
            resolve();
          }
        };

        api.runtime.onMessage.addListener(listener);

        timeoutId = setTimeout(function () {
          api.runtime.onMessage.removeListener(listener);
          reject(new Error('Navigation timeout: RUNTIME_READY not received within 10 seconds'));
        }, 10000);
      });
    }).then(function () {
      // Navigation succeeded
      runState.passCount++;
      emitLog(currentIndex, step, true, undefined);
      runState.stepIndex++;
      return runStepLoop();
    }).catch(function (err) {
      // Navigation timed out or failed
      runState.failCount++;
      emitLog(currentIndex, step, false, err.message || 'Navigation failed');
      detachNetworkCapture(); // Req 2.4 (navigation-timeout early exit)
      teardownTabTracker();
      unlockTab();
      runState.running = false;
      emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
    });
  }

  // If URL is already absolute (starts with http/https), use directly
  if (/^https?:\/\//.test(navigateUrl)) {
    return doNavigate(navigateUrl);
  }

  // Otherwise resolve relative to the current tab's URL
  return api.tabs.get(runState.lockedTabId).then(function (tab) {
    var baseUrl = tab.url || '';
    try {
      var resolved = new URL(navigateUrl, baseUrl).href;
      return doNavigate(resolved);
    } catch (e) {
      // Fallback: use as-is if URL parsing fails
      return doNavigate(navigateUrl);
    }
  });
}

/**
 * Handle a wait step: pause execution for the specified milliseconds,
 * then emit LOG and advance to the next step.
 *
 * @param {object} step - The wait step (has step.ms)
 * @param {number} currentIndex - The current step index
 * @returns {Promise}
 */
function handleWaitStep(step, currentIndex) {
  return new Promise(function (resolve) {
    setTimeout(resolve, step.ms || 0);
  }).then(function () {
    if (runState.stopRequested) {
      return finishRun();
    }
    runState.passCount++;
    emitLog(currentIndex, step, true, undefined);
    runState.stepIndex++;
    return runStepLoop();
  });
}

/**
 * Handle a manual step: emit MANUAL_PAUSE to the panel with the step's description,
 * then pause execution until the panel sends CONTINUE. Once continued, emit LOG
 * and advance to the next step.
 *
 * @param {object} step - The manual step (has step.description)
 * @param {number} currentIndex - The current step index
 * @returns {Promise}
 */
function handleManualStep(step, currentIndex) {
  // Emit MANUAL_PAUSE to the panel
  safeSendMessage({
    type: 'MANUAL_PAUSE',
    description: step.description || ''
  });

  // Pause execution using the same mechanism as pauseRun
  runState.paused = true;
  return new Promise(function (resolve) {
    runState.pauseResolve = resolve;
  }).then(function () {
    if (runState.stopRequested) {
      return finishRun();
    }
    runState.passCount++;
    emitLog(currentIndex, step, true, undefined);
    runState.stepIndex++;
    return runStepLoop();
  });
}

/**
 * Handle an upload step: fetch the file from testFiles URL, then send to runtime
 * with the file data as a base64 string. The runtime creates a real File object.
 *
 * @param {object} step - The upload step { action: "upload", target: "...", value: "filename.pdf" }
 * @param {number} currentIndex - The current step index
 * @returns {Promise}
 */
function handleUploadStep(step, currentIndex) {
  var fileName = step.value || '';
  var testFilesBase = runState.spec && runState.spec.meta && runState.spec.meta.testFiles;

  // If no testFiles URL configured, fall back to sending just the filename (stub file)
  if (!testFilesBase) {
    // Send to runtime without file data — runtime will create an empty stub
    return sendUploadToRuntime(step, currentIndex, null, null);
  }

  // Build full URL and fetch the file
  var fileUrl = testFilesBase.replace(/\/$/, '') + '/' + fileName;

  return fetch(fileUrl).then(function (response) {
    if (!response.ok) {
      throw new Error('Failed to fetch test file: ' + response.status + ' ' + fileUrl);
    }
    return response.blob();
  }).then(function (blob) {
    // Convert blob to base64 for message passing
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve({ data: reader.result, type: blob.type });
      };
      reader.onerror = function () {
        reject(new Error('Failed to read file data'));
      };
      reader.readAsDataURL(blob);
    });
  }).then(function (fileInfo) {
    return sendUploadToRuntime(step, currentIndex, fileInfo.data, fileInfo.type);
  }).catch(function (err) {
    runState.failCount++;
    emitLog(currentIndex, step, false, err.message || 'Upload failed');
    detachNetworkCapture(); // Req 2.4 (failed early exit)
    unlockTab();
    runState.running = false;
    emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
  });
}

/**
 * Send the upload step to the runtime with optional file data.
 */
function sendUploadToRuntime(step, currentIndex, fileDataUrl, mimeType) {
  var msg = {
    type: 'EXECUTE_STEP',
    action: 'upload',
    stepIndex: currentIndex,
    target: step.target,
    value: step.value,
  };
  if (fileDataUrl) {
    msg.fileDataUrl = fileDataUrl;
    msg.mimeType = mimeType;
  }

  return sendMessageToLockedTab(msg).then(function (result) {
    if (runState.stopRequested) return finishRun();

    var ok = result && result.ok;
    var error = result && result.error;

    if (ok) { runState.passCount++; }
    else { runState.failCount++; }

    emitLog(currentIndex, step, !!ok, error || undefined, result && result.findTrace);

    if (!ok) {
      detachNetworkCapture(); // Req 2.4 (failed early exit)
      unlockTab();
      runState.running = false;
      emitSummary('RUN_COMPLETE', currentIndex + 1, runState.passCount, runState.failCount);
      return;
    }

    runState.stepIndex++;
    return runStepLoop();
  });
}

/**
 * Handle a RETRY_STEP message from the panel. Re-sends the failed step
 * to the runtime. On success, resumes the step loop from the next step.
 * On failure, keeps the run alive in awaitingAction state for unlimited retries.
 *
 * @param {object} msg - { type: 'RETRY_STEP', stepIndex: number }
 */
function handleRetryStep(msg) {
  if (!runState.awaitingAction) {
    console.warn('[tomation] RETRY_STEP received but not awaiting action — ignoring');
    return;
  }

  if (msg.stepIndex !== runState.failedStepIndex) {
    console.warn('[tomation] RETRY_STEP stepIndex mismatch — ignoring');
    return;
  }

  runState.retryAttempt++;

  var currentIndex = runState.failedStepIndex;
  var step = runState.steps[currentIndex];

  var isApiCallRetry = step.action === 'apiCall';
  var retryExecution = isApiCallRetry
    ? runApiCallAttempt(step, currentIndex, false)
    : sendStepToRuntime(step, currentIndex);

  retryExecution.then(function (result) {
    // A stop during an in-flight apiCall retry ends the run as stopped.
    if (isApiCallRetry && result && result.aborted) return finishRun();

    var ok = result && result.ok;
    var error = result && result.error;

    if (isApiCallRetry && result && result.fields) {
      recordApiCallResult(currentIndex, step, !!ok, error, result.fields, true);
    }

    if (ok) {
      runState.awaitingAction = false;
      runState.failedStepIndex = null;
      runState.passCount++;
      runState.stepIndex++;

      // Emit UPDATE_LOG_ENTRY for in-place update
      var logMsg = {
        type: 'UPDATE_LOG_ENTRY',
        stepIndex: currentIndex,
        ok: true,
        retryAttempt: runState.retryAttempt
      };
      if (isApiCallRetry && result.fields) mergeApiCallFields(logMsg, result.fields);
      safeSendMessage(logMsg);

      runState.retryAttempt = 0;

      // Resume step loop (yield to macrotask to allow message delivery)
      setTimeout(function () { runStepLoop(); }, 0);
    } else {
      // Re-emit STEP_FAILED_AWAITING_ACTION — keep run alive for unlimited retries
      var failedUpdateMsg = {
        type: 'UPDATE_LOG_ENTRY',
        stepIndex: currentIndex,
        ok: false,
        retryAttempt: runState.retryAttempt,
        error: error || 'Retry failed'
      };
      if (isApiCallRetry && result && result.fields) mergeApiCallFields(failedUpdateMsg, result.fields);
      safeSendMessage(failedUpdateMsg);

      safeSendMessage({
        type: 'STEP_FAILED_AWAITING_ACTION',
        stepIndex: currentIndex,
        retryAttempt: runState.retryAttempt,
        error: error || 'Retry failed'
      });
    }
  });
}

/**
 * Handle a SKIP_STEP message from the panel.
 * Advances past the failed step without modifying passCount and resumes the step loop.
 *
 * @param {object} msg - The SKIP_STEP message payload (must include stepIndex)
 */
function handleSkipStep(msg) {
  if (!runState.awaitingAction) {
    console.warn('[tomation] SKIP_STEP received but not awaiting action — ignoring');
    return;
  }

  if (msg.stepIndex !== runState.failedStepIndex) {
    console.warn('[tomation] SKIP_STEP stepIndex mismatch — ignoring');
    return;
  }

  runState.awaitingAction = false;
  runState.failedStepIndex = null;
  runState.stepIndex = msg.stepIndex + 1;

  // Yield to macrotask queue before resuming the step loop.
  // This ensures the SKIP_STEP message response is fully processed
  // before RUN_COMPLETE (or next STEP_STARTING) is dispatched to the panel.
  setTimeout(function () { runStepLoop(); }, 0);
}

/**
 * Build a RunResultsRecord for persistence from the current run state and the
 * captured network requests. Captured requests are passed through byte-for-byte
 * and UNMASKED — no transform/redaction is applied here (Req 11.4).
 *
 * @param {boolean} wasStopped - whether this run was stopped early (drives summary.stopped)
 * @returns {object} the RunResultsRecord to persist
 */
function buildRunResultsRecord(wasStopped) {
  // Derive hostname from the first spec meta URL, if available.
  var metaUrls = (runState.spec && runState.spec.meta && runState.spec.meta.urls) || [];
  var hostname = metaUrls.length > 0 ? extractHostname(metaUrls[0]) : '';

  // No specId field exists on spec.meta; persist null per design.
  var specId = (runState.spec && runState.spec.meta && runState.spec.meta.specId) || null;

  var summary = {
    total: runState.stepIndex,
    passed: runState.passCount,
    failed: runState.failCount
  };
  if (wasStopped) {
    summary.stopped = true;
  }

  var record = {
    runId: generateUUID(),
    hostname: hostname,
    specId: specId,
    runnableName: runState.currentTestName || '',
    startedAt: runState.startedAt || new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    summary: summary,
    // Unmasked, byte-for-byte captured requests (Req 11.4).
    capturedRequests: getCapturedRequests()
  };

  // apiCall results are persisted masked only (Req 7.3): headers and error text
  // pass through the shared masking helpers again so no real secret reaches storage.
  var apiRecords = runState.apiCallRecords || [];
  if (apiRecords.length > 0) {
    record.apiCalls = apiRecords.map(maskApiCallRecordForPersistence);
  }
  return record;
}

/**
 * Re-apply masking to a masked apiCall record before persistence (idempotent).
 * @param {object} rec
 * @returns {object}
 */
function maskApiCallRecordForPersistence(rec) {
  var out = Object.assign({}, rec);
  var secretNames = rec._secretNames || [];
  var maskHeaders = _ncFn('maskApiCallHeaders');
  if (out.headers && maskHeaders) out.headers = maskHeaders(out.headers, secretNames);
  delete out._secretNames;
  return out;
}

// Grace window (ms) after the last step completes: capture stays attached so
// the last step's network requests are recorded and attributed before teardown.
var NETWORK_GRACE_MS = 500;

/**
 * Keep network capture attached for a short grace window on natural completion
 * so requests fired by the LAST step are captured and attributed to it, then
 * finish the run. When capture is not attached (debugger unavailable or a
 * non-network run), finishes immediately.
 *
 * @returns {Promise} resolves once the run has finished
 */
function finishRunWithNetworkGrace() {
  if (!networkState.attached) {
    return finishRun();
  }
  return new Promise(function (resolve) {
    setTimeout(resolve, NETWORK_GRACE_MS);
  }).then(function () {
    return finishRun();
  });
}/**
 * Finish the run (either all steps done or stopped).
 * Unlocks tab, persists the run results, and emits the appropriate summary.
 *
 * Persistence is awaited: the summary is emitted only after the save settles so
 * the panel's RUN_COMPLETE (which clears networkCapturePending) follows persistence.
 * On persist failure the whole run is marked failed and RUN_PERSIST_FAILED is
 * emitted (Req 10.1, 10.2, 10.4).
 *
 * @returns {Promise} resolves once the summary has been emitted
 */
function finishRun() {
  // Detach network capture alongside tab teardown/unlock (Req 2.3, 2.4).
  detachNetworkCapture();
  teardownTabTracker();
  unlockTab();
  runState.running = false;

  var total = runState.stepIndex;
  var passed = runState.passCount;
  var failed = runState.failCount;

  // Capture whether this was a stop BEFORE clearing the flag so both the
  // summary emission and the persisted record agree.
  var wasStopped = runState.stopRequested;
  runState.stopRequested = false;

  // Defensive: in Node test environments storage.js may not be loaded, so the
  // storage globals may be undefined. Skip persistence and emit synchronously.
  if (typeof saveRunResults !== 'function') {
    if (wasStopped) {
      emitSummary('RUN_STOPPED', total, passed, failed);
    } else {
      emitSummary('RUN_COMPLETE', total, passed, failed);
    }
    return Promise.resolve();
  }

  var record = buildRunResultsRecord(wasStopped);

  return saveRunResults(record).then(function () {
    // Persistence succeeded — emit the normal summary.
    if (wasStopped) {
      emitSummary('RUN_STOPPED', total, passed, failed);
    } else {
      emitSummary('RUN_COMPLETE', total, passed, failed);
    }
  }).catch(function (err) {
    // Persistence failed — fail the whole run (Req 10.4).
    var errMessage = (err && err.message) || String(err);
    safeSendMessage({ type: 'RUN_PERSIST_FAILED', error: errMessage });
    // Signal run failure to the panel; persistFailed flags the failed run.
    safeSendMessage({
      type: 'RUN_COMPLETE',
      total: total,
      passed: passed,
      failed: failed,
      persistFailed: true
    });
  });
}

/**
 * Pause the current test run. Creates a promise that the step loop
 * will await before each step, blocking dispatch until continueRun() is called.
 *
 * @returns {Promise|undefined} - The pause promise (resolves when continued), or undefined if not running
 */
function pauseRun() {
  if (!runState.running) return undefined;
  runState.paused = true;
  var promise = new Promise(function (resolve) {
    runState.pauseResolve = resolve;
  });
  return promise;
}

/**
 * Continue after a pause. Resolves the pause promise to unblock the step loop
 * and resets the paused state.
 */
function continueRun() {
  if (runState.pauseResolve) {
    runState.pauseResolve();
    runState.pauseResolve = null;
  }
  runState.paused = false;
}

/**
 * Request the run to stop. The step loop will check this flag
 * and halt at the next iteration. If currently paused, also unblocks
 * the step loop so it can exit.
 */
function stopRun() {
  if (runState.running) {
    runState.stopRequested = true;
    if (runState.paused) {
      continueRun();
    }
  }
}

/**
 * Change the execution speed of the current run on the fly. The step loop reads
 * runState.config.executionSpeed before each step, so a change here takes effect
 * from the next step onward. Valid values: FAST, NORMAL, SLOW; others are ignored.
 *
 * @param {string} speed - One of FAST, NORMAL, SLOW
 */
function setSpeed(speed) {
  if (SPEED_DELAYS.hasOwnProperty(speed) && runState.config) {
    runState.config.executionSpeed = speed;
  }
}

// ---------------------------------------------------------------------------
// Bundled Spec Loader
// ---------------------------------------------------------------------------

/**
 * Load the bundled playground spec from the extension package.
 * Fetches the JSON file, parses it, and sends it to the panel.
 * On error, sends a BUNDLED_SPEC_ERROR message instead.
 */
function loadBundledSpec() {
  var specUrl = api.runtime.getURL('bundled/playground-tests.tomation.json');
  fetch(specUrl)
    .then(function(response) { return response.json(); })
    .then(function(spec) {
      safeSendMessage({
        type: 'BUNDLED_SPEC_LOADED',
        spec: spec,
        filename: 'playground-tests.tomation.json'
      });
    })
    .catch(function(err) {
      safeSendMessage({
        type: 'BUNDLED_SPEC_ERROR',
        error: err.message || 'Failed to load bundled spec'
      });
    });
}

// ---------------------------------------------------------------------------
// Skills File Loader
// ---------------------------------------------------------------------------

var skillsFileCache = null;

/**
 * Load the bundled tomation-ai.md skills file from the extension package.
 * Returns a Promise that resolves with the text content.
 * Caches the result after first load since the file is static within a build.
 */
function loadSkillsFile() {
  if (skillsFileCache !== null) {
    return Promise.resolve(skillsFileCache);
  }
  var skillsUrl = api.runtime.getURL('bundled/tomation-ai.md');
  return fetch(skillsUrl)
    .then(function(response) { return response.text(); })
    .then(function(text) {
      skillsFileCache = text;
      return text;
    });
}

// ---------------------------------------------------------------------------
// Tab URL Notifier
// ---------------------------------------------------------------------------

/**
 * Register persistent tab listeners that notify the panel of active tab URL changes.
 * Called once during initMessageRouter() to enable playground auto-detection.
 */
function initTabUrlNotifier() {
  if (api.tabs && api.tabs.onActivated) {
    api.tabs.onActivated.addListener(function(activeInfo) {
      api.tabs.get(activeInfo.tabId, function(tab) {
        if (tab && tab.url) {
          safeSendMessage({ type: 'TAB_URL_UPDATE', url: tab.url });
        }
      });
    });
  }
  if (api.tabs && api.tabs.onUpdated) {
    api.tabs.onUpdated.addListener(function(tabId, changeInfo, tab) {
      if (changeInfo.status === 'complete') {
        api.tabs.query({ active: true, currentWindow: true }, function(tabs) {
          if (tabs[0] && tabs[0].url) {
            safeSendMessage({ type: 'TAB_URL_UPDATE', url: tabs[0].url });
          }
        });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Inspector Injection Handlers
// ---------------------------------------------------------------------------

// URL schemes/hosts where content scripts and tabs.executeScript are never
// permitted, regardless of host permissions (Firefox: about:, view-source:,
// reader/PDF viewer, AMO; Chrome: chrome:, chrome web store, edge:). Used to
// return an actionable message instead of the opaque "Missing host permission".
function inspectRestrictedReason(url) {
  if (!url) {
    return 'The active tab has no accessible URL. Open a normal web page (http/https) and try again.';
  }
  var lower = String(url).toLowerCase();
  var blockedPrefixes = [
    'about:', 'moz-extension:', 'chrome:', 'chrome-extension:', 'edge:',
    'view-source:', 'resource:', 'file:', 'data:', 'javascript:'
  ];
  for (var i = 0; i < blockedPrefixes.length; i++) {
    if (lower.indexOf(blockedPrefixes[i]) === 0) {
      return 'This page (' + url + ') is a restricted browser page that extensions cannot access. Open a normal web page (http/https) and try again.';
    }
  }
  if (lower.indexOf('https://addons.mozilla.org') === 0 ||
      lower.indexOf('https://chromewebstore.google.com') === 0 ||
      lower.indexOf('https://chrome.google.com/webstore') === 0) {
    return 'The browser blocks extensions on its add-on/extension gallery (' + url + '). Open a different web page and try again.';
  }
  return null;
}

// Normalize an injection failure into a clearer, actionable message. Firefox's
// raw "Missing host permission for the tab" is opaque; add the likely cause.
function describeInjectError(err, url) {
  var raw = (err && err.message) ? err.message : String(err);
  if (/missing host permission/i.test(raw)) {
    var restricted = inspectRestrictedReason(url);
    if (restricted) return restricted;
    return 'Missing host permission for the tab (' + (url || 'unknown URL') +
      '). Reload the extension so the host permission takes effect, then reload the page and try again.';
  }
  return raw;
}

/**
 * Handle INJECT_INSPECTOR message: inject src/inspector.js into the active tab.
 * Prefers the MV2 tabs.executeScript path (Firefox) and the MV3 scripting path
 * (Chrome), and reports an actionable error on restricted pages / permission
 * gaps rather than the opaque "Missing host permission for the tab".
 */
function handleInjectInspector() {
  api.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    if (!tabs || !tabs[0]) {
      safeSendMessage({ type: 'INSPECTOR_INJECTED', success: false, error: 'No active tab found' });
      return;
    }
    var tab = tabs[0];
    var tabId = tab.id;
    var url = tab.url;

    var restricted = inspectRestrictedReason(url);
    if (restricted) {
      safeSendMessage({ type: 'INSPECTOR_INJECTED', success: false, error: restricted });
      return;
    }

    // Firefox MV2 exposes browser.tabs.executeScript; Chrome MV3 exposes
    // chrome.scripting.executeScript. Prefer the MV2 path when it exists so
    // Firefox never falls through to the MV3 shape.
    if (typeof browser !== 'undefined' && browser.tabs && browser.tabs.executeScript) {
      browser.tabs.executeScript(tabId, { file: 'src/inspector.js' }).then(function () {
        safeSendMessage({ type: 'INSPECTOR_INJECTED', success: true });
      }).catch(function (err) {
        safeSendMessage({ type: 'INSPECTOR_INJECTED', success: false, error: describeInjectError(err, url) });
      });
    } else if (chrome && chrome.scripting && chrome.scripting.executeScript) {
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        files: ['src/inspector.js']
      }).then(function () {
        safeSendMessage({ type: 'INSPECTOR_INJECTED', success: true });
      }).catch(function (err) {
        safeSendMessage({ type: 'INSPECTOR_INJECTED', success: false, error: describeInjectError(err, url) });
      });
    } else {
      safeSendMessage({ type: 'INSPECTOR_INJECTED', success: false, error: 'No script injection API available' });
    }
  });
}

/**
 * Handle REMOVE_INSPECTOR message: inject a cleanup snippet into the active tab
 * that calls the inspector's cleanup function to remove listeners and overlay.
 */
function handleRemoveInspector() {
  api.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    if (!tabs || !tabs[0]) return;
    var tabId = tabs[0].id;

    if (chrome && chrome.scripting && chrome.scripting.executeScript) {
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: function () {
          if (typeof __tomationInspectorCleanup === 'function') { __tomationInspectorCleanup(); }
        }
      }).catch(function () {});
    } else if (typeof browser !== 'undefined' && browser.tabs && browser.tabs.executeScript) {
      var cleanupCode = 'if (typeof __tomationInspectorCleanup === "function") { __tomationInspectorCleanup(); }';
      browser.tabs.executeScript(tabId, { code: cleanupCode }).catch(function () {});
    }
  });
}

/**
 * Handle GET_PAGE_HTML message: execute a script in the active tab to capture
 * the full page HTML (document.documentElement.outerHTML) and send a PAGE_HTML
 * response to the panel. Mirrors handleInjectInspector: restricted-page check,
 * MV2-first branch selection, and actionable error messages.
 */
function handleGetPageHtml() {
  api.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    if (!tabs || !tabs[0]) {
      safeSendMessage({ type: 'PAGE_HTML', error: 'No active tab found' });
      return;
    }
    var tab = tabs[0];
    var tabId = tab.id;
    var url = tab.url;

    var restricted = inspectRestrictedReason(url);
    if (restricted) {
      safeSendMessage({ type: 'PAGE_HTML', error: restricted });
      return;
    }

    if (typeof browser !== 'undefined' && browser.tabs && browser.tabs.executeScript) {
      // Firefox MV2: browser.tabs.executeScript with code
      browser.tabs.executeScript(tabId, { code: 'document.documentElement.outerHTML' }).then(function (results) {
        var html = results && results[0] ? results[0] : '';
        safeSendMessage({ type: 'PAGE_HTML', html: html });
      }).catch(function (err) {
        safeSendMessage({ type: 'PAGE_HTML', error: describeInjectError(err, url) });
      });
    } else if (chrome && chrome.scripting && chrome.scripting.executeScript) {
      // Chrome MV3: chrome.scripting.executeScript with func
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: function () { return document.documentElement.outerHTML; }
      }).then(function (results) {
        var html = results && results[0] && results[0].result ? results[0].result : '';
        safeSendMessage({ type: 'PAGE_HTML', html: html });
      }).catch(function (err) {
        safeSendMessage({ type: 'PAGE_HTML', error: describeInjectError(err, url) });
      });
    } else {
      safeSendMessage({ type: 'PAGE_HTML', error: 'No script execution API available' });
    }
  });
}

// ---------------------------------------------------------------------------
// AI Gateway — Provider Adapters (Task 5.4)
// ---------------------------------------------------------------------------

/**
 * Build an HTTP request object for the given AI provider.
 *
 * @param {object} aiConfig - { provider, endpointUrl, apiKey, model }
 * @param {string} systemPrompt - The system/instruction prompt
 * @param {string} userPrompt - The user message (HTML context)
 * @returns {object} - { url, headers, body } ready for fetch
 */
function buildProviderRequest(aiConfig, systemPrompt, userPrompt) {
  switch (aiConfig.provider) {
    case 'anthropic':
      return buildAnthropicRequest(aiConfig, systemPrompt, userPrompt);
    case 'gemini':
      return buildGeminiRequest(aiConfig, systemPrompt, userPrompt);
    case 'custom':
      return buildCustomRequest(aiConfig, systemPrompt, userPrompt);
    case 'openai':
    default:
      return buildOpenAIRequest(aiConfig, systemPrompt, userPrompt);
  }
}

/**
 * Build request for OpenAI-compatible API.
 */
function buildOpenAIRequest(config, systemPrompt, userPrompt) {
  return {
    url: config.endpointUrl,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + config.apiKey
    },
    body: JSON.stringify({
      model: config.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  };
}

/**
 * Build request for Anthropic API.
 */
function buildAnthropicRequest(config, systemPrompt, userPrompt) {
  return {
    url: config.endpointUrl,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: config.model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [
        { role: 'user', content: userPrompt }
      ]
    })
  };
}

/**
 * Build request for Google Gemini API.
 */
function buildGeminiRequest(config, systemPrompt, userPrompt) {
  var url = config.endpointUrl + '/models/' + config.model + ':generateContent?key=' + config.apiKey;
  return {
    url: url,
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      contents: [
        { role: 'user', parts: [{ text: userPrompt }] }
      ],
      systemInstruction: { parts: [{ text: systemPrompt }] }
    })
  };
}

/**
 * Build request for a custom OpenAI-compatible endpoint.
 */
function buildCustomRequest(config, systemPrompt, userPrompt) {
  return {
    url: config.endpointUrl,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + config.apiKey
    },
    body: JSON.stringify({
      model: config.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  };
}

/**
 * Parse the AI provider response JSON and extract the generated text.
 *
 * @param {string} provider - 'openai' | 'anthropic' | 'gemini' | 'custom'
 * @param {object} json - The parsed response body
 * @returns {string} - The text content from the response
 */
function parseProviderResponse(provider, json) {
  switch (provider) {
    case 'anthropic':
      return parseAnthropicResponse(json);
    case 'gemini':
      return parseGeminiResponse(json);
    case 'custom':
      return parseCustomResponse(json);
    case 'openai':
    default:
      return parseOpenAIResponse(json);
  }
}

/**
 * Extract text from OpenAI response format.
 */
function parseOpenAIResponse(json) {
  return json.choices[0].message.content;
}

/**
 * Extract text from Anthropic response format.
 */
function parseAnthropicResponse(json) {
  return json.content[0].text;
}

/**
 * Extract text from Google Gemini response format.
 */
function parseGeminiResponse(json) {
  return json.candidates[0].content.parts[0].text;
}

/**
 * Extract text from custom (OpenAI-compatible) response format.
 */
function parseCustomResponse(json) {
  return json.choices[0].message.content;
}

/**
 * Extract the first markdown code block from a string.
 * Looks for triple backtick fences with optional language tag.
 * Returns the inner content without fences.
 * If no code block is found, returns the full text.
 *
 * @param {string} text - The AI response text
 * @returns {string} - Extracted code or the full text
 */
function extractCodeBlock(text) {
  var match = text.match(/```(?:[a-zA-Z]*)\n?([\s\S]*?)```/);
  if (match && match[1]) {
    return match[1].trim();
  }
  return text;
}

/**
 * Extract a POM name from the generated code.
 * Looks for `export default` followed by an identifier, or a variable
 * assignment preceding the export.
 * Falls back to 'generated' if no name can be determined.
 *
 * @param {string} code - The generated POM code
 * @returns {string} - The derived POM name
 */
function extractPomName(code) {
  // Pattern: export default SomeName
  var defaultMatch = code.match(/export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
  if (defaultMatch && defaultMatch[1]) {
    return defaultMatch[1];
  }
  // Pattern: const/var/let SomeName = ... ; export default SomeName
  var constMatch = code.match(/(?:const|var|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=[\s\S]*?export\s+default\s+\1/);
  if (constMatch && constMatch[1]) {
    return constMatch[1];
  }
  return 'generated';
}

/**
 * Privacy-safe DOM sanitization.
 * Strips sensitive content from HTML before sending to the AI provider.
 * Preserves structure, tag names, attributes (names and non-sensitive values)
 * so the AI can still generate accurate POM selectors.
 *
 * What gets removed/redacted:
 * - Text content inside elements (replaced with placeholder)
 * - Input values, placeholder text with user data patterns
 * - Inline styles that may contain URLs (background-image, etc.)
 * - href/src/action URLs are reduced to path-only (no query params or fragments)
 * - data-* attribute values that look like user data (emails, long strings)
 * - Comments
 *
 * What is preserved:
 * - Tag structure and nesting
 * - Attribute names (class, id, name, type, role, aria-*, data-testid, etc.)
 * - Class names, IDs, name attributes, type attributes
 * - Structural attributes critical for selectors
 *
 * @param {string} html - Raw HTML string
 * @returns {string} - Sanitized HTML safe for AI consumption
 */
function sanitizeHtmlForPrivacy(html) {
  if (!html || typeof html !== 'string') return html;

  var sanitized = html;

  // Remove HTML comments
  sanitized = sanitized.replace(/<!--[\s\S]*?-->/g, '');

  // Remove <script> tag contents (keep the tag for structure)
  sanitized = sanitized.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)/gi, '$1/* redacted */$3');

  // Remove <style> tag contents
  sanitized = sanitized.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi, '$1/* redacted */$3');

  // Strip query strings and fragments from URLs in href, src, action attributes
  sanitized = sanitized.replace(/((?:href|src|action)\s*=\s*["'])([^"']*)(["'])/gi, function (match, prefix, url, suffix) {
    try {
      // Keep path only, remove query params and hash
      var cleaned = url.replace(/[?#].*$/, '');
      return prefix + cleaned + suffix;
    } catch (e) {
      return prefix + '[redacted-url]' + suffix;
    }
  });

  // Redact input value attributes (may contain user-entered data)
  sanitized = sanitized.replace(/(\svalue\s*=\s*["'])([^"']*)(["'])/gi, '$1[redacted]$3');

  // Redact inline style url() references (background-image, etc.)
  sanitized = sanitized.replace(/url\s*\([^)]*\)/gi, 'url([redacted])');

  // Redact data-* attribute values that look like personal data (emails, long strings > 50 chars)
  sanitized = sanitized.replace(/(data-(?!testid|test-id|cy|qa|automation)[a-z-]+\s*=\s*["'])([^"']*)(["'])/gi, function (match, prefix, value, suffix) {
    // Keep short structural values (booleans, numbers, short identifiers)
    if (value.length <= 30 && !/[@]/.test(value) && !/\d{4,}/.test(value)) {
      return match;
    }
    return prefix + '[redacted]' + suffix;
  });

  // Redact text content that looks like personal data but preserve short structural text
  // Replace text nodes that contain email-like patterns
  sanitized = sanitized.replace(/>([^<]*[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}[^<]*)</g, '>[redacted-email]<');

  // Replace text nodes that look like phone numbers
  sanitized = sanitized.replace(/>([^<]*\+?[\d\s\-().]{7,}[^<]*)</g, function (match, text) {
    // Only redact if it's primarily a phone number (not other content with incidental digits)
    if (/^\s*\+?[\d\s\-().]{7,}\s*$/.test(text)) {
      return '>[redacted-phone]<';
    }
    return match;
  });

  return sanitized;
}

/**
 * Handle GENERATE_POM message: load skills, construct prompt, call AI provider,
 * parse response, and send result back to the panel.
 *
 * @param {object} message - { type, htmlContext, contextMode, aiConfig }
 */
function handleGeneratePom(message) {
  var htmlContext = sanitizeHtmlForPrivacy(message.htmlContext);
  var aiConfig = message.aiConfig;

  loadSkillsFile().then(function (skillsContent) {
    var systemPrompt = skillsContent + '\n\nGenerate a .pom.ts file for the following HTML. Export a default object with element descriptors using the is.TAG.where(matcher).as(label) pattern.\n\nBeyond just mapping visible elements, analyze the page semantics and generate useful Task functions that represent common user workflows on this component. For example:\n- If you see a login form, generate a `login(username, password)` Task that fills fields and submits\n- If you see a list with delete buttons, generate `deleteItem(name)` and `getItemCount()` Tasks\n- If you see a navigation menu, generate `navigateTo(section)` Task\n- If you see a search input, generate `search(query)` Task\n- If you see a modal/dialog, generate `confirm()` and `dismiss()` Tasks\n- If you see a table, generate `getRowByColumn(column, value)` Task\n- If you see pagination, generate `goToPage(n)` and `nextPage()` Tasks\n\nThink about what a QA engineer would want to do with this component and provide those high-level actions as Tasks. Each Task should combine multiple element interactions into a single meaningful operation.';
    var userPrompt = htmlContext;

    var request = buildProviderRequest(aiConfig, systemPrompt, userPrompt);

    var controller = new AbortController();
    var timeoutId = setTimeout(function () {
      controller.abort();
    }, 60000);

    fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: controller.signal
    }).then(function (response) {
      clearTimeout(timeoutId);
      if (!response.ok) {
        return response.text().then(function (errText) {
          safeSendMessage({
            type: 'POM_GENERATION_ERROR',
            provider: aiConfig.provider,
            status: response.status,
            error: errText
          });
        });
      }
      return response.json().then(function (json) {
        var text = parseProviderResponse(aiConfig.provider, json);
        var code = extractCodeBlock(text);
        var pomName = extractPomName(code);
        safeSendMessage({
          type: 'POM_GENERATED',
          code: code,
          pomName: pomName
        });
      });
    }).catch(function (err) {
      clearTimeout(timeoutId);
      if (err.name === 'AbortError') {
        safeSendMessage({ type: 'POM_GENERATION_TIMEOUT' });
      } else {
        safeSendMessage({
          type: 'POM_GENERATION_ERROR',
          provider: aiConfig.provider,
          error: err.message || String(err)
        });
      }
    });
  }).catch(function (err) {
    safeSendMessage({
      type: 'POM_GENERATION_ERROR',
      provider: aiConfig.provider,
      error: 'Failed to load skills file: ' + (err.message || String(err))
    });
  });
}

// ---------------------------------------------------------------------------
// Message Router (Task 15.5)
// ---------------------------------------------------------------------------

/**
 * Handle messages from the panel (RUN_TEST, PAUSE, CONTINUE, STOP)
 * and from content scripts (STEP_RESULT, RUNTIME_READY).
 *
 * @param {object} message - The incoming message
 * @param {object} sender - The message sender info
 * @param {function} sendResponse - Callback to send a response (unused for async)
 */
function handleMessage(message, sender, sendResponse) {
  if (!message || !message.type) return;

  switch (message.type) {
    case 'RUN_TEST':
      handleRunTest(message);
      break;
    case 'RUN_AUTOMATION':
      handleRunAutomation(message);
      break;
    case 'PAUSE':
      pauseRun();
      break;
    case 'CONTINUE':
      continueRun();
      break;
    case 'STOP':
      stopRun();
      break;
    case 'SET_SPEED':
      setSpeed(message.speed);
      break;
    case 'RETRY_STEP':
      handleRetryStep(message);
      break;
    case 'SKIP_STEP':
      handleSkipStep(message);
      break;
    case 'GET_CONTEXT':
      safeSendMessage({ type: 'CONTEXT_STATE', store: runState.contextStore || {}, savedKeys: Object.keys(runState.contextStore || {}) });
      break;
    case 'RUNTIME_READY':
      // If a tab switch is pending and the sender matches the expected tab, complete the switch
      if (runState.pendingTabSwitch && sender && sender.tab && sender.tab.id === runState.pendingTabSwitch.tabId) {
        switchToTab(sender.tab.id);
      }
      // If no pending switch but RUNTIME_READY comes from a different tab with matching hostname,
      // this handles the case where onCreated fired before the URL was known
      else if (runState.running && !runState.pendingTabSwitch && sender && sender.tab && sender.tab.id !== runState.lockedTabId) {
        var readyHostname = extractHostname(sender.tab.url || '');
        if (readyHostname && runState.metaHostnames && runState.metaHostnames[readyHostname]) {
          // Matching tab sent RUNTIME_READY — set up and immediately resolve a tab switch
          switchToTab(sender.tab.id);
        }
      }
      break;
    case 'LOAD_BUNDLED_SPEC':
      loadBundledSpec();
      break;
    case 'INJECT_INSPECTOR':
      handleInjectInspector();
      break;
    case 'REMOVE_INSPECTOR':
      handleRemoveInspector();
      break;
    case 'NODE_SELECTED':
      safeSendMessage(message);
      break;
    case 'INSPECT_CANCELLED':
      safeSendMessage(message);
      break;
    case 'GET_PAGE_HTML':
      handleGetPageHtml();
      break;
    case 'GENERATE_POM':
      handleGeneratePom(message);
      break;
    // STEP_RESULT is handled inline by sendStepToRuntime via its own listener.
    // RUNTIME_READY for navigation is handled inline by handleNavigateStep.
    // The case above only handles tab-switch resolution for newly created tabs.
  }
}

/**
 * Handle the RUN_TEST message from the panel.
 * Queries the active tab, looks up the project by hostname, finds the test
 * by index, and starts the run.
 *
 * @param {object} message - { type: 'RUN_TEST', testIndex: number, checkedSteps: Array }
 */
function handleRunTest(message) {
  var testIndex = message.testIndex;
  var checkedSteps = message.checkedSteps;
  var config = message.config || {
    allowContinueOnFailure: false,
    allowRetryOnFailure: false,
    executionSpeed: 'FAST'
  };

  api.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
    if (!tabs || tabs.length === 0) return;

    var tab = tabs[0];
    var url = new URL(tab.url);
    var hostname = url.hostname;

    return getProject(hostname).then(function (project) {
      if (!project || !project.specs || project.specs.length === 0) return;

      // Find the test across all specs in the project
      var foundTest = null;
      var foundSpec = null;
      var globalIndex = 0;

      for (var s = 0; s < project.specs.length; s++) {
        var spec = project.specs[s].spec;
        if (!spec || !spec.tests) continue;

        for (var t = 0; t < spec.tests.length; t++) {
          if (globalIndex === testIndex) {
            foundTest = spec.tests[t];
            foundSpec = spec;
            break;
          }
          globalIndex++;
        }
        if (foundTest) break;
      }

      if (foundTest && foundSpec) {
        startRun(tab.id, foundTest, foundSpec, checkedSteps, config);
      }
    });
  });
}

/**
 * Handle the RUN_AUTOMATION message from the panel.
 * Queries the active tab, looks up the project by hostname, finds the automation
 * by index, and starts the automation run with user-provided params.
 *
 * @param {object} message - { type: 'RUN_AUTOMATION', automationIndex: number, params: object, checkedSteps: Array, config: object }
 */
function handleRunAutomation(message) {
  var automationIndex = message.automationIndex;
  var params = message.params || {};
  var checkedSteps = message.checkedSteps;
  var config = message.config || {
    allowContinueOnFailure: false,
    allowRetryOnFailure: false,
    executionSpeed: 'FAST'
  };

  api.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
    if (!tabs || tabs.length === 0) return;

    var tab = tabs[0];
    var url = new URL(tab.url);
    var hostname = url.hostname;

    return getProject(hostname).then(function (project) {
      if (!project || !project.specs || project.specs.length === 0) return;

      // Find the automation across all specs in the project
      var foundAutomation = null;
      var foundSpec = null;
      var globalIndex = 0;

      for (var s = 0; s < project.specs.length; s++) {
        var spec = project.specs[s].spec;
        if (!spec || !spec.automations) continue;

        for (var a = 0; a < spec.automations.length; a++) {
          if (globalIndex === automationIndex) {
            foundAutomation = spec.automations[a];
            foundSpec = spec;
            break;
          }
          globalIndex++;
        }
        if (foundAutomation) break;
      }

      if (foundAutomation && foundSpec) {
        startAutomationRun(tab.id, foundAutomation, foundSpec, checkedSteps, config, params);
      }
    });
  });
}

/**
 * Start an Automation run. Identical to startRun but seeds the context store
 * with user-provided params so that {{paramName}} placeholders resolve correctly
 * during step flattening.
 *
 * @param {number} tabId - The tab to run in
 * @param {object} automation - The automation object { name, params, steps }
 * @param {object} spec - The full spec object
 * @param {Array} checkedSteps - Checked step indices
 * @param {object} config - Run configuration
 * @param {object} params - User-provided param values (e.g., { email: "...", count: 5 })
 * @returns {Promise}
 */
function startAutomationRun(tabId, automation, spec, checkedSteps, config, params) {
  resetRunState();

  if (config) {
    runState.config = config;
  }

  // Seed context store with user-provided params so {{paramName}} resolves at runtime
  runState.contextStore = {};
  var paramKeys = Object.keys(params);
  for (var i = 0; i < paramKeys.length; i++) {
    runState.contextStore[paramKeys[i]] = String(params[paramKeys[i]]);
  }

  // Resolve Automation data (Fake descriptors, date helpers, cross-Data refs,
  // composed runtimeTemplate values) into the flat dataStore BEFORE step
  // execution — identical to startRun. Without this, an Automation that declares
  // `Data({ date: nextWeek(...) })` leaves {{data.*}} tokens unresolved at run
  // time (the step shows the raw/unresolved value). This is separate from the
  // user-provided automation PARAMS seeded above.
  if (automation.data) {
    if (typeof resetSequenceCounters === 'function') resetSequenceCounters();
    var dataSeeds = (config && config.dataSeeds) || {};
    runState.dataStore = resolveTestData(automation.data, dataSeeds);
    // Build effective seeds map to send to the panel (mirrors startRun).
    var effectiveSeeds = {};
    var tmplNames = Object.keys(automation.data);
    for (var si = 0; si < tmplNames.length; si++) {
      var tn = tmplNames[si];
      if (dataSeeds.hasOwnProperty(tn) && typeof dataSeeds[tn] === 'number') {
        effectiveSeeds[tn] = dataSeeds[tn];
      } else if (automation.data[tn] && automation.data[tn].__seed !== undefined) {
        effectiveSeeds[tn] = automation.data[tn].__seed;
      }
    }
    safeSendMessage({ type: 'DATA_RESOLVED', data: runState.dataStore, seeds: effectiveSeeds });
  }

  var resolvedSteps = flattenSteps(
    automation.steps,
    spec.tasks || {},
    spec.pageElements || {},
    checkedSteps,
    params
  );

  emitStepPlan(resolvedSteps, automation.steps, spec.tasks || {}, checkedSteps);

  runState.running = true;
  runState.startedAt = new Date().toISOString();
  runState.currentTestName = automation.name || '';
  runState.steps = resolvedSteps;
  runState.spec = spec;
  runState.stepIndex = 0;
  runState.passCount = 0;
  runState.failCount = 0;

  return lockTab(tabId).then(function () {
    initTabTracker();
    // Attach network capture to the locked tab as soon as the tab is locked
    // (Req 2.1, 2.2). Attach failure is non-fatal — the run continues without
    // captured requests — so we don't block the step loop on the result.
    attachNetworkCapture(runState.lockedTabId);
    return runStepLoop();
  });
}

/**
 * Send STATE_SYNC to a newly connected panel port.
 *
 * @param {object} port - The connected port
 */
function handlePanelConnect(port) {
  if (port.name === 'panel') {
    port.postMessage({
      type: 'STATE_SYNC',
      running: runState.running,
      paused: runState.paused,
      lockedTabId: runState.lockedTabId
    });
  }
}

/**
 * Initialize the message router listeners.
 * Called once when the background script loads.
 */
function initMessageRouter() {
  api.runtime.onMessage.addListener(handleMessage);
  api.runtime.onConnect.addListener(handlePanelConnect);
  initTabUrlNotifier();
}

// Initialize the router (only in extension context, not in Node test context)
if (typeof module === 'undefined' || !module.exports) {
  initMessageRouter();
}

// Export for testing in Node.js
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    generateRandom: generateRandom,
    resolveValue: resolveValue,
    resolveApiCallStep: resolveApiCallStep,
    buildApiCallRequestInit: buildApiCallRequestInit,
    sendApiCallFromBackground: sendApiCallFromBackground,
    dispatchApiCallToPage: dispatchApiCallToPage,
    evaluateApiCallOutcome: evaluateApiCallOutcome,
    saveApiCallResult: saveApiCallResult,
    handleApiCallStep: handleApiCallStep,
    runApiCallAttempt: runApiCallAttempt,
    handleAssertThatStep: handleAssertThatStep,
    collectApiCallSecretValues: collectApiCallSecretValues,
    resolveTestData: resolveTestData,
    sendMessageToLockedTab: sendMessageToLockedTab,
    resolveCrossDataReferences: resolveCrossDataReferences,
    evaluateCondition: evaluateCondition,
    flattenSteps: flattenSteps,
    expandStep: expandStep,
    expandTaskStep: expandTaskStep,
    buildStepMessage: buildStepMessage,
    findParentDescriptor: findParentDescriptor,
    findParentKey: findParentKey,
    buildParentChain: buildParentChain,
    safeSendMessage: safeSendMessage,
    SPEED_DELAYS: SPEED_DELAYS,
    applySpeedDelay: applySpeedDelay,
    DEFAULT_RUN_CONFIG: DEFAULT_RUN_CONFIG,
    runState: runState,
    resetRunState: resetRunState,
    extractHostname: extractHostname,
    isMatchingHostname: isMatchingHostname,
    networkState: networkState,
    resetNetworkState: resetNetworkState,
    getCapturedRequests: getCapturedRequests,
    attachNetworkCapture: attachNetworkCapture,
    detachNetworkCapture: detachNetworkCapture,
    onDebuggerEvent: onDebuggerEvent,
    onDebuggerDetach: onDebuggerDetach,
    finalizeCapturedRequest: finalizeCapturedRequest,
    registerDebuggerListeners: registerDebuggerListeners,
    unregisterDebuggerListeners: unregisterDebuggerListeners,
    emitNetworkRequest: emitNetworkRequest,
    emitCaptureLog: emitCaptureLog,
    lockTab: lockTab,
    unlockTab: unlockTab,
    sendStepToRuntime: sendStepToRuntime,
    emitLog: emitLog,
    emitLogStrict: emitLogStrict,
    buildLogMsg: buildLogMsg,
    emitAssertOutcomeOrHalt: emitAssertOutcomeOrHalt,
    emitSummary: emitSummary,
    startRun: startRun,
    startAutomationRun: startAutomationRun,
    runStepLoop: runStepLoop,
    finishRun: finishRun,
    buildRunResultsRecord: buildRunResultsRecord,
    stopRun: stopRun,
    setSpeed: setSpeed,
    pauseRun: pauseRun,
    continueRun: continueRun,
    handleNavigateStep: handleNavigateStep,
    handleWaitStep: handleWaitStep,
    handleManualStep: handleManualStep,
    handleRetryStep: handleRetryStep,
    handleMessage: handleMessage,
    handleRunTest: handleRunTest,
    handleRunAutomation: handleRunAutomation,
    handlePanelConnect: handlePanelConnect,
    initMessageRouter: initMessageRouter,
    loadBundledSpec: loadBundledSpec,
    loadSkillsFile: loadSkillsFile,
    skillsFileCache: skillsFileCache,
    handleInjectInspector: handleInjectInspector,
    handleRemoveInspector: handleRemoveInspector,
    handleGetPageHtml: handleGetPageHtml,
    handleGeneratePom: handleGeneratePom,
    buildProviderRequest: buildProviderRequest,
    parseProviderResponse: parseProviderResponse,
    extractCodeBlock: extractCodeBlock,
    extractPomName: extractPomName,
    initTabUrlNotifier: initTabUrlNotifier
  };
}

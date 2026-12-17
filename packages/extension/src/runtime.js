// runtime.js — content script / DOM executor
var api = typeof browser !== 'undefined' ? browser : chrome;

// Inject highlight CSS into the page so data-tomation-active elements are visible
(function injectHighlightStyles() {
  var style = document.createElement('style');
  style.textContent = '[data-tomation-active="true"] { outline: 2px solid #5e6ad2 !important; outline-offset: 2px; box-shadow: 0 0 0 4px rgba(94, 106, 210, 0.2) !important; transition: outline 0.15s ease, box-shadow 0.15s ease; }';
  (document.head || document.documentElement).appendChild(style);
})();

// Inject hover-highlight overlay CSS. The hover highlight is drawn as a separate
// absolutely-positioned overlay element (see the hover-overlay manager below)
// rather than an outline/box-shadow on the target itself. Drawing an overlay is
// independent of the target's size and border box and is not clipped by an
// ancestor's `overflow: hidden`, so it stays visible for thin elements (e.g.
// table cells) and content inside scroll/overflow containers.
(function injectHoverStyles() {
  var style = document.createElement('style');
  style.textContent =
    '.tomation-hover-overlay {' +
      'position: absolute;' +
      'z-index: 2147483646;' +
      'pointer-events: none;' +
      'box-sizing: border-box;' +
      'border: 2px solid #f5a623;' +
      'background: rgba(245, 166, 35, 0.22);' +
      'box-shadow: 0 0 0 2px rgba(245, 166, 35, 0.35), 0 0 12px 2px rgba(245, 166, 35, 0.45);' +
      'border-radius: 2px;' +
      'transition: opacity 0.12s ease;' +
    '}';
  (document.head || document.documentElement).appendChild(style);
})();

// --- Hover-highlight overlay manager -------------------------------------
// Draws one overlay <div> per highlighted element, positioned over the element
// via getBoundingClientRect(). Overlays are appended to <body> so they are not
// clipped by the target's ancestors, and repositioned on scroll/resize while any
// highlight is active. Cleared together with the data-tomation-hover attributes.

var hoverOverlays = [];        // { overlay: HTMLDivElement, target: Element }
var hoverReflowBound = false;  // whether scroll/resize listeners are attached

/**
 * Position a single overlay over its target's current bounding rect. Hides the
 * overlay (opacity 0) when the target has no layout box (e.g. display:none).
 *
 * @param {{overlay: HTMLElement, target: Element}} pair
 */
function positionHoverOverlay(pair) {
  var target = pair.target;
  var overlay = pair.overlay;
  if (!target || !target.getBoundingClientRect) return;
  var rect = target.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    overlay.style.opacity = '0';
    return;
  }
  overlay.style.opacity = '1';
  var scrollX = window.pageXOffset || document.documentElement.scrollLeft || 0;
  var scrollY = window.pageYOffset || document.documentElement.scrollTop || 0;
  overlay.style.top = (rect.top + scrollY) + 'px';
  overlay.style.left = (rect.left + scrollX) + 'px';
  overlay.style.width = rect.width + 'px';
  overlay.style.height = rect.height + 'px';
}

/**
 * Reposition every active overlay. Bound to scroll (capture) and resize while
 * any hover highlight is active so overlays track the target as the page moves.
 */
function reflowHoverOverlays() {
  for (var i = 0; i < hoverOverlays.length; i++) {
    positionHoverOverlay(hoverOverlays[i]);
  }
}

/**
 * Create and position an overlay <div> over the given element, tracking it for
 * later repositioning and cleanup. Attaches scroll/resize listeners lazily the
 * first time an overlay exists.
 *
 * @param {Element} el
 */
function addHoverOverlay(el) {
  var overlay = document.createElement('div');
  overlay.className = 'tomation-hover-overlay';
  overlay.setAttribute('data-tomation-hover-overlay', 'true');
  (document.body || document.documentElement).appendChild(overlay);
  var pair = { overlay: overlay, target: el };
  hoverOverlays.push(pair);
  positionHoverOverlay(pair);

  if (!hoverReflowBound) {
    window.addEventListener('scroll', reflowHoverOverlays, true);
    window.addEventListener('resize', reflowHoverOverlays, true);
    hoverReflowBound = true;
  }
}

/**
 * Remove every hover overlay from the DOM and detach the scroll/resize
 * listeners. Safe to call when there are no overlays.
 */
function clearHoverOverlays() {
  for (var i = 0; i < hoverOverlays.length; i++) {
    var overlay = hoverOverlays[i].overlay;
    if (overlay && overlay.parentNode) {
      overlay.parentNode.removeChild(overlay);
    }
  }
  hoverOverlays = [];
  if (hoverReflowBound) {
    window.removeEventListener('scroll', reflowHoverOverlays, true);
    window.removeEventListener('resize', reflowHoverOverlays, true);
    hoverReflowBound = false;
  }
}

/**
 * Apply the hover highlight to a resolved list of elements: tag each with
 * data-tomation-hover (bookkeeping for the clear query), draw an overlay over
 * each, and scroll the first into view when off-screen. Shared by all three
 * hover-highlight entry points.
 *
 * @param {Array<Element>} elements
 * @returns {{type: string, found: number, hiddenByAncestor: boolean}}
 */
function applyHoverHighlight(elements) {
  // Clear any highlight from a previous request so overlays never stack when the
  // same key is re-highlighted without an intervening HOVER_CLEAR.
  handleHoverClear();
  for (var i = 0; i < elements.length; i++) {
    elements[i].setAttribute('data-tomation-hover', 'true');
    addHoverOverlay(elements[i]);
  }
  if (!isInViewport(elements[0])) {
    elements[0].scrollIntoView({ block: 'nearest' });
    reflowHoverOverlays();
  }
  return { type: 'HOVER_RESULT', found: elements.length, hiddenByAncestor: detectHiddenAncestor(elements[0]) };
}

var TIMEOUT_5sec = 5000;
/**
 * Check if a single DOM element matches all conditions in the `where` object.
 * All keys are evaluated as AND conditions.
 */
function matchesWhere(el, where, parentNode) {
  var keys = Object.keys(where);
  for (var i = 0; i < keys.length; i++) {
    if (!evaluateWhereKey(el, keys[i], where[keys[i]], parentNode).passed) return false;
  }
  return true;
}

// Sentinel for "actual value could not be observed" (Req 2.7).
var UNAVAILABLE = { __unavailable: true };

/**
 * Evaluate a single where-key against an element, returning both the pass/fail
 * decision (identical to matchesWhere's per-key decision) and the observed
 * actual value for the failure-time breakdown.
 *
 * @param {Element} el - candidate element
 * @param {string} key - the where-matcher key
 * @param {*} value - the expected value from the descriptor
 * @param {Element|null} parentNode - childOf parent if present, null otherwise
 * @returns {{ passed: boolean, actual: * }} actual is the observed value, or the
 *          UNAVAILABLE sentinel when it could not be read (Req 2.7).
 */
function evaluateWhereKey(el, key, value, parentNode) {
  switch (key) {
    case 'id':
      return { passed: el.id === value, actual: el.id };
    case 'textIs':
      // Match uses trim(); actual reports raw untrimmed text (Req 2.5).
      return { passed: el.textContent.trim() === value, actual: el.textContent };
    case 'textContains':
      return { passed: el.textContent.indexOf(value) !== -1, actual: el.textContent };
    case 'classIncludes':
      return { passed: el.className.split(' ').indexOf(value) !== -1, actual: el.className };
    case 'placeholder': {
      var placeholder = el.getAttribute('placeholder');
      return {
        passed: placeholder === value,
        actual: (placeholder === null || placeholder === undefined) ? UNAVAILABLE : placeholder
      };
    }
    case 'name': {
      var name = el.getAttribute('name');
      return {
        passed: name === value,
        actual: (name === null || name === undefined) ? UNAVAILABLE : name
      };
    }
    case 'type': {
      var type = el.getAttribute('type');
      return {
        passed: type === value,
        actual: (type === null || type === undefined) ? UNAVAILABLE : type
      };
    }
    case 'value':
      return {
        passed: el.value !== undefined && el.value === value,
        actual: el.value === undefined ? UNAVAILABLE : el.value
      };
    case 'ariaLabel': {
      var ariaLabel = el.getAttribute('aria-label');
      return {
        passed: ariaLabel === value,
        actual: (ariaLabel === null || ariaLabel === undefined) ? UNAVAILABLE : ariaLabel
      };
    }
    case 'role': {
      var role = el.getAttribute('role');
      return {
        passed: role === value,
        actual: (role === null || role === undefined) ? UNAVAILABLE : role
      };
    }
    case 'title': {
      var title = el.getAttribute('title');
      return {
        passed: title === value,
        actual: (title === null || title === undefined) ? UNAVAILABLE : title
      };
    }
    case 'hrefContains': {
      var href = el.getAttribute('href');
      return {
        passed: href !== null && href.indexOf(value) !== -1,
        actual: (href === null || href === undefined) ? UNAVAILABLE : href
      };
    }
    case 'isDisabled':
      return {
        passed: el.disabled === true,
        actual: (el.disabled === null || el.disabled === undefined) ? UNAVAILABLE : el.disabled
      };
    case 'dataAttr': {
      var dataVal = el.getAttribute('data-' + value.name);
      return {
        passed: dataVal === value.value,
        actual: (dataVal === null || dataVal === undefined) ? UNAVAILABLE : dataVal
      };
    }
    case 'isNthElement':
      // Position among the filtered candidate list is resolved by the iterating
      // loop, not per-element (Req 4.3). A single element cannot know its index
      // into the Filtered_List, so treat this as a non-failing no-op here and let
      // the finder loop count passing candidates and pick the n-th (Req 4.4).
      return { passed: true, actual: UNAVAILABLE };
    case 'closestLabel':
      // passed delegates to existing matcher; actual sub-record filled by task 3.
      return { passed: matchClosestLabel(el, value, parentNode), actual: null };
    default:
      // Unknown key: matchesWhere treats it as a no-op (does not fail the match).
      return { passed: true, actual: UNAVAILABLE };
  }
}

/**
 * Coerce a value to a string and truncate it to a maximum of 256 characters
 * (Req 2.4). Returns the (possibly truncated) string.
 *
 * @param {*} v - the value to coerce and truncate
 * @returns {string} the string coerced from v, sliced to at most 256 chars
 */
function truncate256(v) {
  var s = String(v);
  return s.length > 256 ? s.slice(0, 256) : s;
}

/**
 * Failure-time single pass over a candidate snapshot. Runs ONCE after the poll
 * window elapses (Req 8.2). Evaluates every `where` key against every candidate
 * synchronously (no await/yield) and designates at most one Near_Miss_Candidate
 * — the candidate satisfying the greatest number of Where_Matchers, ties keep
 * the first encountered (Req 2.3, 8.5).
 *
 * @param {NodeList|Array<Element>} candidates - snapshot from root.querySelectorAll(tag)
 * @param {object} where - the descriptor's where conditions
 * @param {Element|null} parentNode - childOf parent if present, null otherwise
 * @returns {{ nearMiss: object|null, candidateCount: number }}
 */
function buildWhereBreakdown(candidates, where, parentNode) {
  var candidateCount = candidates.length;

  // Zero candidates: empty breakdown, no Near_Miss (Req 2.2, 8.3).
  if (candidateCount === 0) {
    return { nearMiss: null, candidateCount: 0 };
  }

  var keys = Object.keys(where);
  var bestEl = null;
  var bestResults = null;
  var bestPassCount = -1;

  // Filtered_List size: candidates passing the OTHER where conditions
  // (isNthElement is a no-op in matchesWhere, so this counts how many candidates
  // passed everything except the requested list position). Used to report
  // isNthElement's observed value so the author sees whether the requested index
  // was out of range (Req 5.2).
  var filteredCount = 0;
  if (where.isNthElement !== undefined) {
    for (var fc = 0; fc < candidateCount; fc++) {
      if (matchesWhere(candidates[fc], where, parentNode)) {
        filteredCount++;
      }
    }
  }

  for (var c = 0; c < candidateCount; c++) {
    var el = candidates[c];
    var results = [];
    var passCount = 0;
    for (var k = 0; k < keys.length; k++) {
      var result = evaluateWhereKey(el, keys[k], where[keys[k]], parentNode);
      results.push(result);
      if (result.passed) passCount++;
    }
    // Greatest pass count wins; ties keep the FIRST encountered (Req 2.3, 8.5).
    if (passCount > bestPassCount) {
      bestPassCount = passCount;
      bestEl = el;
      bestResults = results;
    }
  }

  // Build the whereBreakdown for the Near_Miss_Candidate (Req 2.4, 2.6, 2.7).
  var whereBreakdown = [];
  var passed = [];
  var firstFailed = null;
  var fullMatch = true;

  for (var j = 0; j < keys.length; j++) {
    var key = keys[j];
    var r = bestResults[j];
    var entry = {
      key: key,
      expected: truncate256(where[key]),
      passed: r.passed
    };
    if (key === 'isNthElement') {
      // isNthElement is resolved by the iterating loop, not per-element, so
      // evaluateWhereKey reports it as a no-op (passed/UNAVAILABLE). Special-case
      // it here: report the requested position as expected, the Filtered_List
      // size as actual, and mark it passed only when the list holds at least n
      // candidates (Req 5.1, 5.2).
      var n = where[key];
      entry.expected = truncate256(n);
      entry.actual = truncate256(filteredCount);
      entry.passed = filteredCount >= n;
      r = { passed: entry.passed, actual: filteredCount };
    } else if (r.actual === UNAVAILABLE) {
      // Keep the matcher entry; record that the actual value was unavailable (Req 2.7).
      entry.actual = null;
      entry.actualUnavailable = true;
    } else {
      // Truncate observed value; text* actuals are already raw/untrimmed (Req 2.5).
      entry.actual = truncate256(r.actual);
    }
    whereBreakdown.push(entry);

    if (r.passed) {
      passed.push(key);
    } else {
      fullMatch = false;
      if (firstFailed === null) firstFailed = key;
    }
  }

  var nearMiss = {
    element: bestEl,
    whereBreakdown: whereBreakdown,
    passed: passed,
    firstFailed: firstFailed,
    // fullMatch true => matchesWhere would return true; consumers must not assume
    // a failing entry exists (Req 3.3).
    fullMatch: fullMatch,
    closestLabel: null
  };

  // Instrument the closestLabel strategies ONLY when the Near_Miss_Candidate has
  // a FAILING closestLabel matcher (Req 5.1). This runs only here, at failure
  // time, mirroring matchClosestLabel without changing matching semantics.
  if (where.closestLabel !== undefined) {
    var clIdx = keys.indexOf('closestLabel');
    if (clIdx !== -1 && !bestResults[clIdx].passed) {
      nearMiss.closestLabel = traceClosestLabel(bestEl, where.closestLabel, parentNode);
    }
  }

  return { nearMiss: nearMiss, candidateCount: candidateCount };
}

/**
 * Search a subtree for an element matching the given tag and text content.
 *
 * @param {Element} root - The root element to search within
 * @param {string} tag - The uppercase tag name to match
 * @param {string} text - The expected trimmed textContent
 * @returns {boolean}
 */
function searchSubtreeForLabel(root, tag, text) {
  var candidates = root.getElementsByTagName(tag);
  for (var i = 0; i < candidates.length; i++) {
    if (candidates[i].textContent.trim() === text) {
      return true;
    }
  }
  return false;
}

/**
 * Compute the DOM-tree distance between two attached elements.
 *
 * Distance = (hops from `a` up to the nearest common ancestor) +
 *            (hops from `b` up to the nearest common ancestor).
 * The nearest common ancestor (NCA) is the first element in `a`'s ancestor
 * chain (a, a.parentElement, ...) that is an ancestor-or-self of `b`
 * (`ancestor.contains(b)` — `contains` includes self). If no common ancestor
 * is found (should not happen for attached nodes), returns Infinity so the
 * candidate loses any minimum comparison.
 *
 * @param {Element} a
 * @param {Element} b
 * @returns {number}
 */
function domTreeDistance(a, b) {
  var aHops = 0;
  var ancestor = a;
  while (ancestor) {
    if (ancestor.contains(b)) {
      // ancestor is the NCA; count hops from b up to ancestor.
      var bHops = 0;
      var node = b;
      while (node && node !== ancestor) {
        bHops++;
        node = node.parentElement;
      }
      return aHops + bHops;
    }
    aHops++;
    ancestor = ancestor.parentElement;
  }
  return Infinity;
}

/**
 * Collect candidate label elements matching the spec tag within the search
 * scope: the parent subtree when childOf-bounded, otherwise the whole document.
 *
 * @param {{ tag: string }} spec - label specification (raw tag used as today)
 * @param {Element|null} parentNode - childOf parent if present, null otherwise
 * @returns {HTMLCollection|NodeList} live/static collection of candidates
 */
function collectLabelCandidates(spec, parentNode) {
  var root = parentNode || document;
  return root.getElementsByTagName(spec.tag);
}

/**
 * Determine if the label element closest to the target (by DOM-tree distance)
 * matches the spec. Explicit associations take precedence over distance.
 *
 * Algorithm:
 *  1. Explicit association wins:
 *     - If `el.id` is set and a `<spec.tag for="el.id">` exists, the association
 *       is authoritative: pass iff ANY such label's trimmed textContent === text.
 *       A `for=` label that mismatches text returns false (no distance fallback).
 *     - Else if `el` has `aria-labelledby` and the referenced element exists with
 *       matching tag, that association is authoritative: pass iff its trimmed
 *       textContent === text; a tag/text mismatch returns false.
 *  2. Otherwise pick the single closest candidate by DOM-tree distance (document
 *     order tiebreak) within scope; pass iff its trimmed textContent === text.
 *
 * @param {Element} el - target element
 * @param {{ tag: string, text: string }} spec - label specification
 * @param {Element|null} parentNode - childOf parent if present, null otherwise
 * @returns {boolean}
 */
function matchClosestLabel(el, spec, parentNode) {
  var tag = spec.tag.toUpperCase();
  var text = spec.text;

  // 1. Explicit association wins — `for=` attribute.
  if (el.id) {
    var forLabels = document.querySelectorAll(spec.tag + '[for="' + el.id + '"]');
    if (forLabels.length > 0) {
      for (var i = 0; i < forLabels.length; i++) {
        if (forLabels[i].tagName === tag && forLabels[i].textContent.trim() === text) {
          return true;
        }
      }
      // A `for=` association exists but no matching text — authoritative, fail.
      return false;
    }
  }

  // 1b. Explicit association wins — aria-labelledby.
  var labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    var refEl = document.getElementById(labelledBy);
    if (refEl && refEl.tagName === tag) {
      // Referenced element exists with matching tag — authoritative.
      return refEl.textContent.trim() === text;
    }
  }

  // 2. Closest-by-distance within scope.
  var candidates = collectLabelCandidates(spec, parentNode);
  if (candidates.length === 0) {
    return false;
  }

  var best = null;
  var bestDistance = Infinity;
  for (var ci = 0; ci < candidates.length; ci++) {
    var cand = candidates[ci];
    var dist = domTreeDistance(el, cand);
    if (dist < bestDistance) {
      bestDistance = dist;
      best = cand;
    } else if (dist === bestDistance && best) {
      // Tiebreak: earliest document order wins — keep current best unless the
      // candidate precedes it in the document.
      var rel = best.compareDocumentPosition(cand);
      if (rel & 2 /* DOCUMENT_POSITION_PRECEDING */) {
        best = cand;
      }
    }
  }

  if (!best) {
    return false;
  }

  return best.textContent.trim() === text;
}

/**
 * Failure-time instrumented variant of matchClosestLabel (Req 5.1-5.5). Runs
 * ONLY during the failure pass when the Near_Miss_Candidate has a failing
 * `closestLabel` matcher. It mirrors matchClosestLabel's decision EXACTLY
 * (explicit-wins-then-distance) but, instead of returning a boolean, records
 * WHICH method decided, the candidate count, and the chosen label's text and
 * DOM-tree distance.
 *
 * Return shape:
 * {
 *   labelTag: string,              // spec.tag (Req 5.2)
 *   labelText: string|null,        // expected text, truncated 256; null when absent (Req 5.3)
 *   labelTextAbsent: boolean,      // present+true when spec.text is undefined/null (Req 5.3)
 *   bounded: boolean,              // true when parentNode provided (childOf-bounded, Req 5.4)
 *   method: 'explicit-for'|'explicit-aria'|'closest-distance'|'no-candidates',
 *   candidateCount: number,        // number of spec.tag candidates in scope
 *   chosen: {                      // the label the matcher actually evaluated
 *     text: string|null,           // trimmed + truncated 256; null when none
 *     distance: number|null,       // DOM-tree distance; null for explicit/none
 *   } | null,                      // null when no-candidates and no explicit target
 *   matched: boolean               // whether the matcher passed
 * }
 *
 * @param {Element} el - target element
 * @param {{ tag: string, text: string }} spec - label specification
 * @param {Element|null} parentNode - childOf parent if present, null otherwise
 * @returns {object} closestLabel sub-record
 */
function traceClosestLabel(el, spec, parentNode) {
  var tag = spec.tag.toUpperCase();
  var text = spec.text;

  var record = {
    labelTag: spec.tag,
    bounded: !!parentNode,
    method: null,
    candidateCount: 0,
    chosen: null,
    matched: false
  };

  // Record expected label text, truncated to 256 chars; flag absence (Req 5.2, 5.3).
  if (text === undefined || text === null) {
    record.labelText = null;
    record.labelTextAbsent = true;
  } else {
    record.labelText = truncate256(text);
  }

  // 1. Explicit association wins — `for=` attribute.
  if (el.id) {
    var forLabels = document.querySelectorAll(spec.tag + '[for="' + el.id + '"]');
    if (forLabels.length > 0) {
      record.method = 'explicit-for';
      var forMatched = false;
      var forChosen = null;
      for (var i = 0; i < forLabels.length; i++) {
        if (forLabels[i].tagName === tag) {
          if (forChosen === null) {
            forChosen = forLabels[i];
          }
          if (forLabels[i].textContent.trim() === text) {
            forMatched = true;
            forChosen = forLabels[i];
            break;
          }
        }
      }
      record.chosen = {
        text: forChosen ? truncate256(forChosen.textContent.trim()) : null,
        distance: null
      };
      record.matched = forMatched;
      return record;
    }
  }

  // 1b. Explicit association wins — aria-labelledby.
  var labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    var refEl = document.getElementById(labelledBy);
    if (refEl && refEl.tagName === tag) {
      record.method = 'explicit-aria';
      record.chosen = {
        text: truncate256(refEl.textContent.trim()),
        distance: null
      };
      record.matched = refEl.textContent.trim() === text;
      return record;
    }
  }

  // 2. Closest-by-distance within scope.
  var candidates = collectLabelCandidates(spec, parentNode);
  record.candidateCount = candidates.length;

  if (candidates.length === 0) {
    record.method = 'no-candidates';
    record.chosen = null;
    record.matched = false;
    return record;
  }

  record.method = 'closest-distance';
  var best = null;
  var bestDistance = Infinity;
  for (var ci = 0; ci < candidates.length; ci++) {
    var cand = candidates[ci];
    var dist = domTreeDistance(el, cand);
    if (dist < bestDistance) {
      bestDistance = dist;
      best = cand;
    } else if (dist === bestDistance && best) {
      var rel = best.compareDocumentPosition(cand);
      if (rel & 2 /* DOCUMENT_POSITION_PRECEDING */) {
        best = cand;
      }
    }
  }

  if (best) {
    record.chosen = {
      text: truncate256(best.textContent.trim()),
      distance: bestDistance
    };
    record.matched = best.textContent.trim() === text;
  } else {
    record.chosen = null;
    record.matched = false;
  }

  return record;
}

/**
 * Find a DOM element matching the given descriptor.
 * Polls using requestAnimationFrame for up to 5 seconds.
 *
 * When the descriptor contains an `xpath` field, uses document.evaluate()
 * with XPathResult.FIRST_ORDERED_NODE_TYPE to locate the element, bypassing
 * the normal tag+where polling logic.
 *
 * @param {object} descriptor - Element descriptor with `tag` and `where` properties, or `xpath` for XPath lookup
 * @param {Element|Document} [parentNode] - Optional parent node to scope the search
 * @returns {Promise<Element>} Resolves with the found element or rejects after timeout
 */
function findElement(descriptor, parentNode, options) {
  var root = parentNode || document;
  var requireVisible = options && options.requireVisible === true;
  // noWait: do a single lookup pass and reject immediately when nothing matches,
  // instead of polling for up to TIMEOUT_5sec for the element to appear. Used by
  // assertNotExists, which polls for the element to DISAPPEAR and must not also
  // wait for it to appear.
  var noWait = options && options.noWait === true;

  function isEligible(node) {
    return !requireVisible || !detectHiddenAncestor(node);
  }

  // XPath-based element lookup — bypass normal tag+where logic
  if (descriptor.xpath) {
    return new Promise(function (resolve, reject) {
      var startTime = Date.now();

      function poll() {
        var result = document.evaluate(
          descriptor.xpath,
          root,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null
        );
        for (var i = 0; i < result.snapshotLength; i++) {
          var node = result.snapshotItem(i);
          if (isEligible(node)) {
            resolve(node);
            return;
          }
        }
        if (noWait || Date.now() - startTime >= TIMEOUT_5sec) {
          var elapsedMs = Date.now() - startTime;
          var trace = {
            strategy: 'xpath',
            expression: descriptor.xpath,
            elapsedMs: Math.max(0, Math.min(5000, elapsedMs)),
            configuredWaitMs: TIMEOUT_5sec
          };
          try {
            var snap = document.evaluate(
              descriptor.xpath,
              root,
              null,
              XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
              null
            );
            var len = snap.snapshotLength;
            trace.matchedNodeCount = len;
            trace.outcome = len === 0 ? 'none' : (len === 1 ? 'one' : 'many');
          } catch (e) {
            trace.outcome = 'invalid';
            trace.invalid = true;
          }
          var err = new Error('Element not found: XPath ' + descriptor.xpath);
          err.findTrace = trace;
          reject(err);
          return;
        }
        requestAnimationFrame(poll);
      }

      poll();
    });
  }

  // Normal tag+where polling logic
  var tag = descriptor.tag;
  var where = descriptor.where;

  return new Promise(function (resolve, reject) {
    var startTime = Date.now();
    var maxSeenCandidates = 0;
    // Position among the Filtered_List, 1-based (Req 4.1). null => first-match
    // default behavior (Req 4.5).
    var nthTarget = (where && typeof where.isNthElement === 'number')
      ? where.isNthElement
      : null;

    function poll() {
      var candidates = root.querySelectorAll(tag);
      maxSeenCandidates = Math.max(maxSeenCandidates, candidates.length);
      // Running 1-based count of candidates passing the other where conditions
      // (isNthElement is a no-op in matchesWhere, so this counts the Filtered_List).
      var matchIndex = 0;
      for (var i = 0; i < candidates.length; i++) {
        if (matchesWhere(candidates[i], where, root === document ? null : root) && isEligible(candidates[i])) {
          matchIndex++;
          // Resolve the first passing candidate when no position is requested,
          // or the candidate whose running count equals the requested index.
          if (nthTarget === null || matchIndex === nthTarget) {
            resolve(candidates[i]);
            return;
          }
        }
      }
      if (noWait || Date.now() - startTime >= TIMEOUT_5sec) {
        // One final synchronous breakdown pass over the current snapshot (Req 8.2).
        // Reuse the `candidates` computed at the top of this poll() invocation —
        // do NOT issue an extra querySelectorAll.
        var bd = buildWhereBreakdown(candidates, where, root === document ? null : root);
        var elapsedMs = Date.now() - startTime;

        // Classify absence — exactly one value (Req 3.6).
        var absence;
        if (bd.nearMiss && bd.nearMiss.fullMatch) {
          absence = 'appeared-after-timeout'; // Req 3.3
        } else if (maxSeenCandidates > 0 || bd.candidateCount > 0) {
          absence = 'present-unmatched'; // Req 3.2
        } else {
          absence = 'absent-full-window'; // Req 3.1
        }

        var trace = {
          strategy: 'tag-where',
          tag: tag,
          candidateCount: bd.candidateCount,
          whereBreakdown: bd.nearMiss ? bd.nearMiss.whereBreakdown : [],
          passedMatchers: bd.nearMiss ? bd.nearMiss.passed : [],
          failedMatcher: bd.nearMiss ? bd.nearMiss.firstFailed : null,
          closestLabel: bd.nearMiss ? bd.nearMiss.closestLabel : null,
          absence: absence,
          finalFrameCandidateCount: bd.candidateCount,
          elapsedMs: Math.max(0, Math.min(5000, elapsedMs))
        };

        // Still reject — no retroactive success. Preserve the human-readable
        // error string exactly, carry the trace on err.findTrace (Req 3.4, 8.4).
        var err = new Error('Element not found: ' + tag + ' with conditions ' + JSON.stringify(where));
        err.findTrace = trace;
        reject(err);
        return;
      }
      requestAnimationFrame(poll);
    }

    poll();
  });
}

/**
 * Tag a resolved element with its element key so the panel can find it later
 * for hover highlighting. Idempotent: setAttribute overwrites any prior value,
 * leaving exactly one tomation-key attribute (Req 1.4). Independent of the
 * data-tomation-active Action_Highlight (Req 2.3). Not removed on step
 * completion (Req 1.6). No-ops for empty/missing keys (Req 1.2).
 *
 * @param {Element} el
 * @param {string} key - the step's raw Element_Key (message.target)
 */
function tagElementKey(el, key) {
  if (typeof key === 'string' && key.length > 0) {
    el.setAttribute('tomation-key', key);
  }
}

/**
 * Highlight an element by adding the data-tomation-active attribute.
 * Called before executing each step's action.
 *
 * @param {Element} el - The DOM element to highlight
 */
function highlightElement(el) {
  el.setAttribute('data-tomation-active', 'true');
}

/**
 * Remove highlighting from an element by removing the data-tomation-active attribute.
 * Called after each step completes (regardless of outcome).
 *
 * @param {Element} el - The DOM element to unhighlight
 */
function unhighlightElement(el) {
  el.removeAttribute('data-tomation-active');
}

/**
 * Build a `[tomation-key="…"]` attribute selector for the given key.
 * Uses CSS.escape when available; otherwise falls back to escaping the
 * characters that could break a double-quoted attribute selector (" and \)
 * so the resulting selector is always valid.
 *
 * @param {string} key
 * @returns {string}
 */
function hoverSelectorFor(key) {
  var esc = (window.CSS && CSS.escape) ? CSS.escape(key) : key.replace(/["\\]/g, '\\$&');
  return '[tomation-key="' + esc + '"]';
}

/**
 * Serialize one normalized cell selector ({ tag?, index }) into a stable token
 * for use in a cell-specific element key. Includes the tag (when present) and
 * the index so distinct rows/columns produce distinct tokens.
 *
 * @param {{tag?: string, index?: (number|string)}} sel
 * @returns {string}
 */
function cellSelectorToken(sel) {
  sel = sel || {};
  var tag = sel.tag != null ? String(sel.tag) : '';
  var index = sel.index != null ? String(sel.index) : '';
  return tag + ':' + index;
}

/**
 * Build a cell-specific element key by suffixing the base table key with the
 * accessor's row/column selectors. Deterministic and identical on the tagging
 * side (during step execution) and the hover side (panel highlight), so a hover
 * matches exactly the one cell that was tagged. Returns the base key unchanged
 * when there is no tableCell accessor.
 *
 * Example: "Tables__table" + { row: {index: 2}, column: {index: 3} }
 *          → "Tables__table@cell(:2,:3)"
 *
 * @param {string} baseKey
 * @param {{type?: string, row?: object, column?: object}} [accessor]
 * @returns {string}
 */
function cellKeyFor(baseKey, accessor) {
  if (!accessor || accessor.type !== 'tableCell') {
    return baseKey;
  }
  return baseKey + '@cell(' + cellSelectorToken(accessor.row) + ',' + cellSelectorToken(accessor.column) + ')';
}


/**
 * Return true when the element is fully within the viewport.
 * Reads getBoundingClientRect and window dimensions defensively, falling
 * back to documentElement client dimensions.
 *
 * @param {Element} el
 * @returns {boolean}
 */
function isInViewport(el) {
  var r = el.getBoundingClientRect();
  var vh = window.innerHeight || document.documentElement.clientHeight;
  var vw = window.innerWidth || document.documentElement.clientWidth;
  return r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw;
}

/**
 * Walk from `el` up through its ancestors, returning true when an ancestor
 * prevents `el` from being rendered/visible: display:none,
 * visibility:hidden (or collapse), or opacity:0. Geometry is checked only on
 * the matched element because ancestor rectangles can be zero while their
 * descendants remain visible.
 *
 * Read-only / observational only: uses getComputedStyle and
 * getBoundingClientRect exclusively and NEVER writes styles or attributes
 * (Req 5.4).
 *
 * @param {Element} el - the matched element to inspect
 * @returns {boolean}
 */
function detectHiddenAncestor(el) {
  if (!el || el.nodeType !== 1) {
    return false;
  }
  var elementStyle = window.getComputedStyle(el);
  if (elementStyle.display === 'none' ||
      elementStyle.visibility === 'hidden' ||
      elementStyle.visibility === 'collapse' ||
      parseFloat(elementStyle.opacity) === 0) {
    return true;
  }

  // A zero-sized element has no interaction box. Skip this check when the
  // environment does not provide layout metrics (for example jsdom).
  var elementRect = el.getBoundingClientRect();
  var hasElementLayout = elementRect.width > 0 || elementRect.height > 0;
  if (hasElementLayout && (elementRect.width === 0 || elementRect.height === 0)) {
    return true;
  }

  var node = el.parentElement;
  while (node && node.nodeType === 1) {
    var cs = window.getComputedStyle(node);
    if (cs.display === 'none') {
      return true;
    }
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') {
      return true;
    }
    if (parseFloat(cs.opacity) === 0) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * Highlight the element(s) tagged with the given element key for panel hover.
 * On zero matches, touches nothing and reports found: 0. Otherwise sets
 * data-tomation-hover="true" on every match and scrolls the first match into
 * view only when it is off-screen.
 *
 * When a table-cell `accessor` is supplied, the lookup targets the cell-specific
 * key (base key + row/column suffix) that the runtime stamped on the resolved
 * cell during execution — see cellKeyFor. That key is unique per cell, so the
 * hover highlights exactly the one targeted cell rather than the whole table or
 * every cell that shares the base table key.
 *
 * @param {string} key - the base element key to hover-highlight
 * @param {{type: string, row?: object, column?: object}} [accessor] - optional table-cell accessor
 * @returns {{type: string, found: number, hiddenByAncestor: boolean}}
 */
function handleHoverHighlight(key, accessor) {
  var lookupKey = cellKeyFor(key, accessor);
  var matches = document.querySelectorAll(hoverSelectorFor(lookupKey));
  if (matches.length === 0) {
    return { type: 'HOVER_RESULT', found: 0 };
  }
  return applyHoverHighlight(matches);
}

/**
 * Highlight all elements matched by the given XPath expression for panel hover.
 * Used by the find-trace disclosure to highlight a resolved parent element when
 * the child could not be found. On zero matches (or an invalid expression),
 * touches nothing and reports found: 0. Otherwise sets data-tomation-hover="true"
 * on every matched element node and scrolls the first match into view only when
 * it is off-screen.
 *
 * @param {string} xpath - the XPath expression to resolve and hover-highlight
 * @returns {{type: string, found: number, hiddenByAncestor: boolean}}
 */
function handleHoverHighlightXPath(xpath) {
  var els = [];
  try {
    var result = document.evaluate(
      xpath,
      document,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null
    );
    for (var i = 0; i < result.snapshotLength; i++) {
      var node = result.snapshotItem(i);
      // Only element nodes can carry an attribute / be scrolled into view.
      if (node && node.nodeType === 1) {
        els.push(node);
      }
    }
  } catch (e) {
    return { type: 'HOVER_RESULT', found: 0 };
  }
  if (els.length === 0) {
    return { type: 'HOVER_RESULT', found: 0 };
  }
  return applyHoverHighlight(els);
}

/**
 * Highlight all elements matching a spec element descriptor (tag+where or
 * xpath) for panel hover. Used by the ElementInfoCard so the panel can
 * highlight any spec-defined element — including a childOf parent that was
 * never tagged with tomation-key — using the same matching semantics as the
 * finder (matchesWhere / document.evaluate). This is an instantaneous query,
 * not a polling wait: it reports whatever matches the current DOM.
 *
 * On zero matches (or an invalid/empty descriptor), touches nothing and
 * reports found: 0. Otherwise sets data-tomation-hover="true" on every match
 * and scrolls the first match into view only when it is off-screen.
 *
 * @param {{tag?: string, where?: object, xpath?: string}} descriptor
 * @returns {{type: string, found: number, hiddenByAncestor: boolean}}
 */
function handleHoverHighlightDescriptor(descriptor) {
  var els = [];
  if (!descriptor) {
    return { type: 'HOVER_RESULT', found: 0 };
  }

  if (descriptor.xpath) {
    try {
      var result = document.evaluate(
        descriptor.xpath,
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null
      );
      for (var i = 0; i < result.snapshotLength; i++) {
        var node = result.snapshotItem(i);
        if (node && node.nodeType === 1) {
          els.push(node);
        }
      }
    } catch (e) {
      return { type: 'HOVER_RESULT', found: 0 };
    }
  } else if (descriptor.tag) {
    var candidates = document.querySelectorAll(descriptor.tag);
    var where = descriptor.where || {};
    // Position among the Filtered_List, 1-based (Req 4.1). null => collect every
    // passing candidate (no position requested).
    var nthTarget = (typeof where.isNthElement === 'number')
      ? where.isNthElement
      : null;
    // Running 1-based count of candidates passing the other where conditions
    // (isNthElement is a no-op in matchesWhere, so this counts the Filtered_List).
    // Mirrors the finder poll loop so highlight matches the finder's choice.
    var matchIndex = 0;
    for (var k = 0; k < candidates.length; k++) {
      if (matchesWhere(candidates[k], where, null)) {
        matchIndex++;
        if (nthTarget === null) {
          els.push(candidates[k]);
        } else if (matchIndex === nthTarget) {
          // Collect ONLY the n-th passing element (Req 4.1); if the
          // Filtered_List has fewer than n members, none matches (Req 4.2).
          els.push(candidates[k]);
          break;
        }
      }
    }
  } else {
    return { type: 'HOVER_RESULT', found: 0 };
  }

  // The descriptor may carry `navigate` hops: the element the finder acts on (and
  // the one a childOf ancestor scopes into) is the NAVIGATED element, so highlight
  // that rather than the anchor. An anchor whose hops fail contributes nothing.
  if (descriptor.navigate && descriptor.navigate.length > 0) {
    var navigated = [];
    for (var n = 0; n < els.length; n++) {
      var nav = applyNavigateSteps(els[n], descriptor.navigate);
      if (nav.ok !== false && nav.element) navigated.push(nav.element);
    }
    els = navigated;
  }

  if (els.length === 0) {
    return { type: 'HOVER_RESULT', found: 0 };
  }
  return applyHoverHighlight(els);
}

/**
 * Clear hover highlighting from every element that has it, leaving zero
 * data-tomation-hover elements. Does not touch data-tomation-active.
 *
 * @returns {{ok: boolean}}
 */
function handleHoverClear() {
  var hovered = document.querySelectorAll('[data-tomation-hover]');
  for (var i = 0; i < hovered.length; i++) {
    hovered[i].removeAttribute('data-tomation-hover');
  }
  clearHoverOverlays();
  return { ok: true };
}

/**
 * Pick an element from a candidate NodeList/array by a normalized selector index.
 * @param {Array|NodeList} candidates
 * @param {number|'first'|'last'} index
 * @returns {number} chosen 0-based index (may be out of range; caller checks)
 */
function selectorIndexToOffset(candidates, index) {
  if (index === 'first') return 0;
  if (index === 'last') return candidates.length - 1;
  return index - 1; // 1-based → 0-based
}

/**
 * Resolve a table cell relative to a resolved <table> (or table-like) anchor.
 * @param {Element} table - resolved anchor element
 * @param {{row: {tag?: string, index}, column: {tag?: string, index}}} spec
 * @returns {{ok: true, element: Element} | {ok: false, error: string}}
 */
function resolveTableCell(table, spec) {
  var rowSel = spec.row || {};
  var colSel = spec.column || {};

  var rows = table.querySelectorAll(rowSel.tag || 'tr');
  if (!rows || rows.length === 0) {
    return { ok: false, error: 'Table has no rows' };
  }
  var rowOffset = selectorIndexToOffset(rows, rowSel.index);
  if (rowOffset < 0 || rowOffset >= rows.length) {
    return { ok: false, error: 'Row ' + rowSel.index + ' not found (table has ' + rows.length + ' rows)' };
  }
  var row = rows[rowOffset];

  var cellSelector = colSel.tag ? (':scope > ' + colSel.tag) : ':scope > th, :scope > td';
  var cells = row.querySelectorAll(cellSelector);
  var colOffset = selectorIndexToOffset(cells, colSel.index);
  if (colOffset < 0 || colOffset >= cells.length) {
    return { ok: false, error: 'Column ' + colSel.index + ' not found (row has ' + cells.length + ' cells)' };
  }
  return { ok: true, element: cells[colOffset] };
}

/**
 * Apply a sequence of navigation steps starting from an anchor element.
 * Traverses the DOM synchronously following each step in order.
 *
 * @param {Element} anchor - The resolved anchor DOM element
 * @param {Array<{step: string, index?: number}>} steps - Parsed navigate steps
 * @returns {{ok: boolean, element?: Element, error?: string, failedHopIndex?: number, failedHopType?: string}}
 */
function applyNavigateSteps(anchor, steps) {
  var current = anchor;
  for (var i = 0; i < steps.length; i++) {
    var s = steps[i];
    var next = null;
    switch (s.step) {
      case 'parent':      next = current.parentElement; break;
      case 'child':       next = current.children[s.index - 1]; break;
      case 'firstChild':  next = current.firstElementChild; break;
      case 'lastChild':   next = current.lastElementChild; break;
      case 'nextSibling': next = current.nextElementSibling; break;
      case 'prevSibling': next = current.previousElementSibling; break;
      case 'sibling':
        var parent = current.parentElement;
        if (!parent) {
          // Human message stays 1-based; machine fields use the zero-based loop index i.
          return { ok: false, error: 'Navigation failed at step ' + (i + 1) + ' (sibling[' + s.index + ']): no parent element', failedHopIndex: i, failedHopType: s.step };
        }
        next = parent.children[s.index - 1];
        break;
    }
    if (!next) {
      var token = s.step + (s.index !== undefined ? '[' + s.index + ']' : '');
      // Human message stays 1-based; machine fields use the zero-based loop index i.
      return { ok: false, error: 'Navigation failed at step ' + (i + 1) + ' (' + token + '): element is null', failedHopIndex: i, failedHopType: s.step };
    }
    current = next;
  }
  return { ok: true, element: current };
}

/**
 * Component Object Model (task 6.2): resolve a Component_Instance's Root_Element
 * IMMEDIATELY (no polling / no wait-for-element), so a `scopeRoot` locator can be
 * bounded to that root's subtree by reusing the existing childOf-bounded search.
 *
 * `stepMessage.scopeRoot` carries the root descriptor the background resolved from
 * the per-instance `scopeRoot` reference. This performs a single synchronous pass
 * over the current DOM using the SAME matching semantics as the finder
 * (`matchesWhere` for tag+where, `document.evaluate` for xpath, 1-based
 * `isNthElement` position among the Filtered_List), mirroring the instantaneous
 * hover-descriptor query — it does NOT reuse the 5s polling finder, because the
 * requirement is that an unresolvable root fails immediately with no retry.
 *
 * @param {{tag?: string, where?: object, xpath?: string}} descriptor - root descriptor
 * @param {Element|Document} [parentNode] - ancestor scope for the root lookup
 * @returns {Element|null} the resolved Root_Element, or null when none matches now
 */
function resolveScopeRootElement(descriptor, parentNode) {
  if (!descriptor) return null;
  var root = parentNode || document;

  // Resolve the root ANCHOR (by xpath or tag+where), then apply the root
  // descriptor's own `navigate` hops if present — exactly as the parent-scoped
  // paths do (findElementWithParent applies a parent's navigate before scoping
  // the child search into it). A Component Root_Element may be defined with
  // `.navigate(...)` (e.g. reached by hopping from a nearby anchor), so the
  // scopeRoot must bind to the NAVIGATED element, not the raw anchor.
  var anchor = null;

  if (descriptor.xpath) {
    try {
      var result = document.evaluate(
        descriptor.xpath,
        root,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null
      );
      for (var i = 0; i < result.snapshotLength; i++) {
        var node = result.snapshotItem(i);
        if (node && node.nodeType === 1) {
          anchor = node;
          break;
        }
      }
    } catch (e) {
      return null;
    }
  } else if (descriptor.tag) {
    var candidates = root.querySelectorAll(descriptor.tag);
    var where = descriptor.where || {};
    var nthTarget = (typeof where.isNthElement === 'number') ? where.isNthElement : null;
    var matchIndex = 0;
    for (var k = 0; k < candidates.length; k++) {
      if (matchesWhere(candidates[k], where, root === document ? null : root)) {
        matchIndex++;
        if (nthTarget === null || matchIndex === nthTarget) {
          anchor = candidates[k];
          break;
        }
      }
    }
  }

  if (!anchor) return null;

  // Apply the root's navigate hops (if any). A failed hop means the root cannot
  // be resolved right now → null, which the caller surfaces via the existing
  // locator-not-found path (no retry / wait-for-element).
  if (descriptor.navigate && descriptor.navigate.length > 0) {
    var navResult = applyNavigateSteps(anchor, descriptor.navigate);
    if (navResult.ok === false) return null;
    return navResult.element;
  }

  return anchor;
}

/**
 * Find an element, optionally scoped to a parent element.
 * If stepMessage.parentDescriptor is present, first locates the parent,
 * then searches for the child within the parent's subtree.
 *
 * @param {object} stepMessage - The EXECUTE_STEP message containing elementDescriptor and optional parentDescriptor
 * @returns {Promise<{ok: boolean, element?: Element, error?: string}>}
 */
function findElementWithParent(stepMessage) {
  var elementDescriptor = stepMessage.elementDescriptor;
  var parentDescriptor = stepMessage.parentDescriptor;
  var navigateSteps = elementDescriptor && elementDescriptor.navigate;
  var action = stepMessage.action;
  var finderOptions = {
    requireVisible: ['click', 'type', 'typePassword', 'select', 'pressKey', 'upload'].indexOf(action) !== -1,
    // assertNotExists polls for disappearance itself; the finder must not wait.
    noWait: action === 'assertNotExists'
  };

  // Synthesize a trace with an empty ordered step sequence (Req 1.7) for the
  // cases where no findElement trace was produced before failing (e.g. a
  // navigate-hop failure after the anchor resolved).
  function emptyTrace() {
    return { steps: [] };
  }

  // Helper to apply navigate steps after anchor is found.
  // Reaching this point means findElement resolved the anchor to exactly one
  // element, so anchorResolved is true whenever navigate hops are attempted.
  // (If the anchor fails to resolve, findElement rejects and this helper is
  // never called, so no hops are attempted — the anchorResolved:false case.)
  function applyNavigation(element) {
    var current = element;
    if (navigateSteps && navigateSteps.length > 0) {
      var navResult = applyNavigateSteps(current, navigateSteps);
      if (navResult.ok === false) {
        navResult.anchorResolved = true;
        return navResult;
      }
      current = navResult.element;
    }
    // Table cell resolution: after the anchor (and any navigate) resolves, if a
    // tableCell accessor is present, resolve the cell and use it as the final
    // target. Failures route through the same not-found trace path as navigate.
    if (elementDescriptor && elementDescriptor.tableCell) {
      var cellResult = resolveTableCell(current, elementDescriptor.tableCell);
      if (cellResult.ok === false) {
        return { ok: false, error: cellResult.error, anchorResolved: true };
      }
      current = cellResult.element;
    }
    return { ok: true, element: current };
  }

  // Find the element's ANCHOR within `scope`. For steps that require a visible
  // element (click/type/select/...) AND whose descriptor carries `navigate`, the
  // element the step acts on is the NAVIGATED element, not the anchor. The anchor
  // is only a reference point (it may legitimately be hidden, e.g. a visually
  // hidden <input> whose visible label is reached via navigate), so visibility is
  // checked on the navigated result instead: the anchor is located without the
  // visibility requirement, the hops are applied, and the lookup is retried
  // (same 100ms/5s polling as the finder) until the navigated element is visible.
  // Every other case behaves exactly as before. The returned element is still the
  // ANCHOR so the existing `.then(applyNavigation)` call sites are unchanged.
  function findAnchor(scope) {
    var needsNavigatedVisibility =
      finderOptions.requireVisible && navigateSteps && navigateSteps.length > 0;
    if (!needsNavigatedVisibility) {
      return findElement(elementDescriptor, scope, finderOptions);
    }
    var anchorOptions = Object.assign({}, finderOptions, { requireVisible: false });
    var startedAt = Date.now();
    return new Promise(function (resolve, reject) {
      function attempt() {
        findElement(elementDescriptor, scope, anchorOptions).then(function (anchorEl) {
          var nav = applyNavigateSteps(anchorEl, navigateSteps);
          // A failed hop is reported by applyNavigation with the usual navigate trace.
          if (nav.ok === false) { resolve(anchorEl); return; }
          if (detectHiddenAncestor(nav.element)) {
            if (Date.now() - startedAt < TIMEOUT_5sec) {
              setTimeout(attempt, 100);
              return;
            }
            var hidden = new Error(' (navigated element is not visible)');
            hidden.findTrace = { steps: [] };
            reject(hidden);
            return;
          }
          resolve(anchorEl);
        }, reject);
      }
      attempt();
    });
  }

  // --------------------------------------------------------------------------
  // scopeRoot path (Component Object Model, Req 4.1–4.5, 5.4).
  //
  // When the compiled step carries a `scopeRoot` (the per-instance Root_Element
  // descriptor the background resolved from a `.childOf(el)` chain), restrict the
  // search to that root's subtree by reusing the EXISTING childOf-bounded
  // candidate collection — `findElement(elementDescriptor, rootElement)` runs the
  // same `root.querySelectorAll(tag)` + matchesWhere loop the parent-scoped path
  // uses, so nothing outside the root subtree is ever matched (Req 4.1, 4.2, 4.3)
  // and no new matching code is introduced.
  //
  // The Root_Element is resolved IMMEDIATELY (resolveScopeRootElement, no polling):
  // if it cannot be resolved right now the step fails immediately through the
  // existing locator-not-found path with NO retry / wait-for-element (Req 4.5).
  // A locator without a scopeRoot falls through to the ordinary paths below and
  // resolves against the document root exactly as today (Req 4.4). Highlighting is
  // untouched: this only changes which element the finder resolves.
  if (stepMessage.scopeRoot && stepMessage.scopeRoot.descriptor &&
      !(stepMessage.parentChain && stepMessage.parentChain.length)) {
    var rootElement = resolveScopeRootElement(stepMessage.scopeRoot.descriptor);
    if (!rootElement) {
      // Root unresolvable now: surface immediately via the locator-not-found path
      // (no retry). Mirror the parent-resolution-failure trace shape.
      var rootPreservedError = 'Component root element not found: ' + stepMessage.target;
      var rootTrace = emptyTrace();
      rootTrace.scope = 'scope-root';
      rootTrace.action = action;
      rootTrace.error = rootPreservedError;
      rootTrace.parent = {
        resolved: false,
        key: stepMessage.scopeRoot.key
      };
      return Promise.resolve({ ok: false, error: rootPreservedError, findTrace: rootTrace });
    }

    // Tag the resolved root with its instance key so the panel can hover-highlight
    // the exact root the finder scoped to (no-ops on a missing key). Mirrors the
    // parent-scoped path; highlighting of the target itself is unchanged.
    tagElementKey(rootElement, stepMessage.scopeRoot.key);

    return findAnchor(rootElement)
      .then(function (element) {
        return applyNavigation(element);
      })
      .then(function (result) {
        if (result && result.ok === false) {
          var navTrace = emptyTrace();
          navTrace.scope = 'scope-root';
          navTrace.action = action;
          navTrace.error = 'Element not found: ' + stepMessage.target;
          navTrace.navigate = {
            anchorResolved: result.anchorResolved === true,
            failedHopIndex: result.failedHopIndex,
            failedHopType: result.failedHopType,
            hopCount: navigateSteps ? navigateSteps.length : 0
          };
          return { ok: false, error: navTrace.error, findTrace: navTrace };
        }
        return result;
      })
      .catch(function (error) {
        // Root resolved, but the target was not found within its subtree.
        var preservedError = 'Element with parent ' + getElementXPath(rootElement) + ' not found: ' + stepMessage.target + error.message;
        var trace = (error && error.findTrace) || emptyTrace();
        trace.scope = 'scope-root';
        trace.action = action;
        trace.error = preservedError;
        trace.parent = {
          resolved: true,
          identifier: getElementXPath(rootElement),
          key: stepMessage.scopeRoot.key,
          scopedToParent: true
        };
        return { ok: false, error: preservedError, findTrace: trace };
      });
  }

  if (!parentDescriptor && !(stepMessage.parentChain && stepMessage.parentChain.length >= 1)) {
    return findAnchor(document)
      .then(function (element) {
        return applyNavigation(element);
      })
      .then(function (result) {
        // Anchor resolved but a navigate hop failed: build the cross-cutting
        // trace here (findElement produced no trace on the success path).
        if (result && result.ok === false) {
          var navTrace = emptyTrace();
          navTrace.scope = 'whole-document';               // Req 1.3
          navTrace.action = action;                        // Req 11.3
          navTrace.error = 'Element not found: ' + stepMessage.target; // Req 1.6
          navTrace.navigate = {
            anchorResolved: result.anchorResolved === true, // Req 6.3
            failedHopIndex: result.failedHopIndex,          // zero-based (Req 6.1, 6.2)
            failedHopType: result.failedHopType,            // Req 6.2
            hopCount: navigateSteps ? navigateSteps.length : 0
          };
          return { ok: false, error: navTrace.error, findTrace: navTrace };
        }
        return result;
      })
      .catch(function (err) {
        // findElement rejected (anchor / tag+where / xpath resolution failed).
        var trace = (err && err.findTrace) || emptyTrace(); // Req 1.1, 1.2, 1.7
        trace.scope = 'whole-document';                     // Req 1.3
        trace.action = action;                              // Req 11.3
        trace.error = 'Element not found: ' + stepMessage.target; // Req 1.6
        // When navigate hops were declared but the anchor never resolved, record
        // that no hops were attempted (Req 6.4).
        if (navigateSteps && navigateSteps.length > 0 && !trace.navigate) {
          trace.navigate = {
            anchorResolved: false,
            hopCount: navigateSteps.length
          };
        }
        return { ok: false, error: trace.error, findTrace: trace };
      });
  }

  function getElementXPath(element) {
    if (!element) return '';
    if (element.id) {
        return `//*[@id="${element.id}"]`;
    }
    if (element === document.body) {
        return '/html/body';
    }

    let index = 1;
    let sibling = element.previousElementSibling;
    
    while (sibling) {
        if (sibling.nodeName === element.nodeName) {
            index++;
        }
        sibling = sibling.previousElementSibling;
    }

    const tagName = element.nodeName.toLowerCase();
    const parentPath = getElementXPath(element.parentElement);
    return `${parentPath}/${tagName}[${index}]`;
  }

  // --------------------------------------------------------------------------
  // parentChain path (Req 3): resolve and tag EVERY ancestor.
  //
  // When the compiled step carries an ordered `parentChain` (root → immediate
  // parent), resolve the chain iteratively, scoping each ancestor to the
  // previous ancestor's subtree, and tag each resolved ancestor with its own
  // Element_Key. The child is then searched inside the innermost resolved
  // ancestor. When `parentChain` is absent, we fall through to the existing
  // single-`parentDescriptor` path below (older compiled specs), unchanged.
  // --------------------------------------------------------------------------
  var parentChain = stepMessage.parentChain;
  if (parentChain && parentChain.length >= 1) {
    // Derive the failed-ancestor identifier the same way the single-parent
    // path does (Req 4.2 back-compat), from the failed ancestor's descriptor.
    function ancestorDescriptorId(ancestorDescriptor) {
      return ancestorDescriptor && ancestorDescriptor.where && ancestorDescriptor.where.id
        ? ancestorDescriptor.where.id
        : 'unknown';
    }

    // Build the parent-resolution FAILURE outcome for a given ancestor.
    // Records BOTH descriptorId (back-compat) AND key (the failed ancestor's
    // raw Element_Key — additive field for card matching per Req 7). `navResult`
    // is supplied when a navigate hop failed after the anchor resolved.
    function parentChainFailure(ancestor, navResult) {
      var ancestorId = ancestorDescriptorId(ancestor.descriptor);
      var preservedError = 'Parent element not found: ' + ancestorId;
      var trace = emptyTrace();
      trace.scope = 'whole-document';
      trace.action = action;
      trace.error = preservedError;
      var parentOutcome = {
        resolved: false,                 // Req 4.1, 4.2
        descriptorId: ancestorId,        // back-compat
        key: ancestor.key                // additive: failed ancestor's Element_Key (Req 7)
      };
      if (navResult) {
        // Preserve the navigate-failure error string shape used by the
        // single-parent path.
        preservedError = 'Parent element not found: ' + ancestorId + ' (navigate ' + navResult.error + ')';
        trace.error = preservedError;
        parentOutcome.navigate = {
          anchorResolved: true,                     // parent anchor resolved
          failedHopIndex: navResult.failedHopIndex, // zero-based
          failedHopType: navResult.failedHopType,
          hopCount: (ancestor.descriptor && ancestor.descriptor.navigate)
            ? ancestor.descriptor.navigate.length
            : 0
        };
      }
      trace.parent = parentOutcome;
      return { ok: false, error: preservedError, findTrace: trace };
    }

    // Resolve the ancestor chain root → immediate parent, scoping each level to
    // the previous and tagging each resolved ancestor with its own key.
    // Returns { ok:true, scope } on success, or a failure result (from
    // parentChainFailure) that short-circuits the remaining ancestors.
    var chainPromise = Promise.resolve({ ok: true, scope: document });
    parentChain.forEach(function (ancestor) {
      chainPromise = chainPromise.then(function (state) {
        if (!state.ok) return state; // short-circuit on an earlier failure
        if (ancestor.scopeRoot) {
          var root = resolveScopeRootElement(ancestor.descriptor, state.scope);
          if (!root) {
            var error = 'Component root element not found: ' + stepMessage.target;
            var trace = emptyTrace();
            trace.scope = 'scope-root';
            trace.action = action;
            trace.error = error;
            trace.parent = { resolved: false, key: ancestor.key };
            return { ok: false, error: error, findTrace: trace };
          }
          tagElementKey(root, ancestor.key);
          return { ok: true, scope: root };
        }
        return findElement(ancestor.descriptor, state.scope, finderOptions)
          .then(function (anchor) {
            // Navigate-then-scope preserved per ancestor (Req 6.6).
            var navSteps = ancestor.descriptor && ancestor.descriptor.navigate;
            var scopeEl = anchor;
            if (navSteps && navSteps.length > 0) {
              var nav = applyNavigateSteps(anchor, navSteps);
              if (nav.ok === false) {
                return parentChainFailure(ancestor, nav); // Req 3.4
              }
              scopeEl = nav.element;
            }
            // Tag this resolved ancestor with its own key (Req 3.1–3.3, 3.8).
            // No-ops on empty/missing key; overwrites → exactly one tomation-key.
            tagElementKey(scopeEl, ancestor.key);
            return { ok: true, scope: scopeEl }; // scope next level inward (Req 6.5)
          })
          .catch(function () {
            return parentChainFailure(ancestor); // Req 3.4
          });
      });
    });

    // The immediate (last) chain entry drives the child-not-found parent
    // find-trace, preserving element-find-trace behavior.
    var immediate = parentChain[parentChain.length - 1];
    var immediateDescriptor = immediate.descriptor;
    var targetHasScopeRoot = !!(stepMessage.scopeRoot && immediate.scopeRoot);

    return chainPromise.then(function (state) {
      // A parent-resolution failure short-circuited the chain: return it as-is.
      if (!state.ok) return state;

      var finalScope = state.scope;
      return findAnchor(finalScope)
        .then(function (element) {
          return applyNavigation(element);
        })
        .then(function (result) {
          // Child resolved but a navigate hop failed.
          if (result && result.ok === false) {
            var navTrace = emptyTrace();
            navTrace.scope = targetHasScopeRoot ? 'scope-root' : 'parent-scoped';
            navTrace.action = action;
            navTrace.error = 'Element not found: ' + stepMessage.target;
            navTrace.navigate = {
              anchorResolved: result.anchorResolved === true,
              failedHopIndex: result.failedHopIndex,
              failedHopType: result.failedHopType,
              hopCount: navigateSteps ? navigateSteps.length : 0
            };
            return { ok: false, error: navTrace.error, findTrace: navTrace };
          }
          return result;
        })
        .catch(function (error) {
          // Innermost parent resolved, but the child was not found within the
          // final scope element's subtree. Base identifier/matchCount on the
          // immediate (last) parentChain entry's descriptor and finalScope.
          var preservedError = 'Element with parent ' + getElementXPath(finalScope) + ' not found: ' + stepMessage.target + error.message;
          var trace = (error && error.findTrace) || emptyTrace();
          trace.scope = targetHasScopeRoot ? 'scope-root' : 'parent-scoped';
          trace.action = action;
          trace.error = preservedError;

          if (targetHasScopeRoot) {
            trace.parent = {
              resolved: true,
              identifier: getElementXPath(finalScope),
              key: immediate.key,
              scopedToParent: true
            };
            return { ok: false, error: preservedError, findTrace: trace };
          }

          var matchCount = 0;
          if (immediateDescriptor && immediateDescriptor.tag) {
            var parentCandidates = document.querySelectorAll(immediateDescriptor.tag);
            for (var i = 0; i < parentCandidates.length; i++) {
              if (matchesWhere(parentCandidates[i], immediateDescriptor.where || {}, null)) {
                matchCount++;
              }
            }
          }

          trace.parent = {
            resolved: true,                        // Req 4.1
            identifier: getElementXPath(finalScope), // Req 4.4
            matchCount: matchCount,                // Req 4.5
            scopedToParent: true                   // Req 4.3
          };
          return { ok: false, error: preservedError, findTrace: trace };
        });
    });
  }

  // Identifier used for the parent descriptor when the parent fails to resolve
  // (Req 4.2). Mirrors the id used in the preserved human error string below.
  var parentDescriptorId = parentDescriptor.where && parentDescriptor.where.id
    ? parentDescriptor.where.id
    : 'unknown';

  return findElement(parentDescriptor, document, finderOptions)
    .then(function (parentAnchor) {
      // Navigate-then-scope: parent descriptors may carry their own navigate
      // hops. When present, apply them to the parent anchor and scope the
      // child search to the navigated result rather than the raw anchor.
      var parentNavSteps = parentDescriptor.navigate;
      var scopeElement = parentAnchor;
      if (parentNavSteps && parentNavSteps.length > 0) {
        var navResult = applyNavigateSteps(parentAnchor, parentNavSteps);
        if (navResult.ok === false) {
          // A parent navigate hop failed: the step fails at the parent-
          // resolution stage. There is no document-wide fallback.
          var preservedNavError = 'Parent element not found: ' + parentDescriptorId + ' (navigate ' + navResult.error + ')';
          var navTrace = emptyTrace();
          navTrace.scope = 'whole-document';
          navTrace.action = action;
          navTrace.error = preservedNavError;
          navTrace.parent = {
            resolved: false,                            // Req 4.1, 4.2
            descriptorId: parentDescriptorId,
            navigate: {
              anchorResolved: true,                     // parent anchor resolved
              failedHopIndex: navResult.failedHopIndex, // zero-based
              failedHopType: navResult.failedHopType,
              hopCount: parentNavSteps.length
            }
          };
          return { ok: false, error: preservedNavError, findTrace: navTrace };
        }
        scopeElement = navResult.element;
      }

      // Tag the resolved parent (the element the child search is scoped to) with
      // its own element key so the panel can hover-highlight the exact parent
      // instance the finder used — not every element matching the parent
      // descriptor. Runs whether the child later succeeds or fails. No-ops when
      // the parent key is unknown (Req: parent tomation-key for precise hover).
      tagElementKey(scopeElement, stepMessage.parentKey);

      return findAnchor(scopeElement)
        .then(function (element) {
          return applyNavigation(element);
        })
        .catch(function (error) {
          // Parent resolved (and navigated), but the child was not found
          // within the scope element's subtree.
          var preservedError = 'Element with parent ' + getElementXPath(scopeElement) + ' not found: ' + stepMessage.target + error.message;
          var trace = (error && error.findTrace) || emptyTrace(); // Req 1.7
          trace.scope = 'parent-scoped';                            // Req 1.3, 4.3
          trace.action = action;                                    // Req 11.3
          trace.error = preservedError;                             // Req 1.6, 4.3

          // Failure-only count of matching parent elements (Req 4.5). Not run
          // during matching — only here, once, on child failure. Counts anchor
          // matches by parentDescriptor.tag/where across the document.
          var matchCount = 0;
          if (parentDescriptor.tag) {
            var parentCandidates = document.querySelectorAll(parentDescriptor.tag);
            for (var i = 0; i < parentCandidates.length; i++) {
              if (matchesWhere(parentCandidates[i], parentDescriptor.where || {}, null)) {
                matchCount++;
              }
            }
          }

          trace.parent = {
            resolved: true,                            // Req 4.1
            identifier: getElementXPath(scopeElement), // Req 4.4
            matchCount: matchCount,                    // Req 4.5
            scopedToParent: true                       // Req 4.3
          };
          return { ok: false, error: preservedError, findTrace: trace };
        });
    })
    .catch(function () {
      // Parent element failed to resolve — no child pass occurred.
      var preservedError = 'Parent element not found: ' + parentDescriptorId;
      var trace = emptyTrace();               // Req 1.7 (no child pass, empty steps)
      trace.scope = 'whole-document';         // Req 1.3 (parent search is document-wide)
      trace.action = action;                  // Req 11.3
      trace.error = preservedError;           // Req 1.6, 4.2
      trace.parent = {
        resolved: false,                      // Req 4.1
        descriptorId: parentDescriptorId      // Req 4.2
      };
      return { ok: false, error: preservedError, findTrace: trace };
    });
}

/**
 * Execute an action for a given step on the resolved element.
 * Dispatches to the correct handler based on step.action.
 *
 * @param {object} step - The step object with action, value, elementDescriptor, etc.
 * @param {Element|null} element - The resolved DOM element (may be null for some actions)
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
function executeAction(step, element) {
  var action = step.action;

  switch (action) {
    case 'click':
      return handleClick(element);

    case 'type':
      return handleType(element, step.value);

    case 'typePassword':
      return handleType(element, step.value);

    case 'select':
      return handleSelect(element, step.value);

    case 'assertExists':
      return handleAssertExists();

    case 'assertNotExists':
      return handleAssertNotExists(element);

    case 'assertHasText':
      return handleAssertHasText(element, step.value);

    case 'waitFor':
      return handleWaitFor(step);

    case 'navigate':
    case 'wait':
    case 'task':
    case 'manual':
      // These actions are handled by the background script, not the runtime
      return Promise.resolve({ ok: true });

    case 'upload':
      return handleUpload(element, step);

    case 'pressKey':
      return handlePressKey(element, step.key, step.options);

    case 'saveText':
      return Promise.resolve({ ok: true, savedValue: element.textContent.trim() });

    case 'saveAttribute':
      var attrVal = element.getAttribute(step.attributeName);
      if (attrVal === null) {
        return Promise.resolve({ ok: false, error: 'Attribute "' + step.attributeName + '" not found on element' });
      }
      return Promise.resolve({ ok: true, savedValue: attrVal });

    case 'saveValue':
      return Promise.resolve({ ok: true, savedValue: element.value || '' });

    default:
      return Promise.resolve({ ok: false, error: 'Unknown action: ' + action });
  }
}

/**
 * Handle click action — dispatch a MouseEvent on the element.
 */
function handleClick(element) {
  try {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return Promise.resolve({ ok: true });
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'Click failed: ' + e.message });
  }
}

/**
 * Handle type action — set element value and dispatch input + change events.
 */
function handleType(element, value) {
  try {
    element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return Promise.resolve({ ok: true });
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'Type failed: ' + e.message });
  }
}

/**
 * Handle select action — set select element value and dispatch change event.
 */
function handleSelect(element, value) {
  try {
    element.value = value;
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return Promise.resolve({ ok: true });
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'Select failed: ' + e.message });
  }
}

/**
 * Handle assertExists — element was already found by the finder, so always ok.
 */
function handleAssertExists() {
  return Promise.resolve({ ok: true });
}

/**
 * Handle assertNotExists — if element was found, the assertion fails.
 */
function handleAssertNotExists(element) {
  if (element) {
    return Promise.resolve({ ok: false, error: 'Element exists but should not' });
  }
  return Promise.resolve({ ok: true });
}

/**
 * Normalize an element's visible text for containment matching.
 *
 * Uses innerText (which reflects rendered, visible text) when available and
 * falls back to textContent. All runs of whitespace — spaces, tabs, newlines,
 * and non-breaking spaces introduced by indented or multi-element markup — are
 * collapsed to a single space, and outer whitespace is trimmed. This lets an
 * assertion match visible text regardless of how the HTML is laid out.
 *
 * @param {Element} element
 * @returns {string}
 */
function getCleanText(element) {
  var rawText = element.innerText || element.textContent || '';
  return rawText.replace(/\s+/g, ' ').trim();
}

/**
 * Handle assertHasText — check if the element's normalized visible text
 * contains the (normalized) expected value.
 */
function handleAssertHasText(element, value) {
  var actual = getCleanText(element);
  var expected = String(value).replace(/\s+/g, ' ').trim();

  if (actual.indexOf(expected) !== -1) {
    return Promise.resolve({ ok: true });
  }
  return Promise.resolve({
    ok: false,
    error: 'Element text does not contain: "' + expected + '" (actual: "' + actual + '")'
  });
}

/**
 * Handle waitFor — poll until element appears (gone=false) or disappears (gone=true).
 * Polls every 100ms with a 5-second timeout.
 */
function handleWaitFor(step) {
  var gone = step.gone;
  var descriptor = step.elementDescriptor;

  return new Promise(function (resolve) {
    var startTime = Date.now();

    function poll() {
      var candidates = document.querySelectorAll(descriptor.tag);
      var found = false;
      for (var i = 0; i < candidates.length; i++) {
        if (matchesWhere(candidates[i], descriptor.where)) {
          found = true;
          break;
        }
      }

      if (!gone && found) {
        // Waiting for element to appear, and it appeared
        resolve({ ok: true });
        return;
      }

      if (gone && !found) {
        // Waiting for element to disappear, and it's gone
        resolve({ ok: true });
        return;
      }

      if (Date.now() - startTime >= TIMEOUT_5sec) {
        if (!gone) {
          resolve({ ok: false, error: 'Timed out waiting for element to appear' });
        } else {
          resolve({ ok: false, error: 'Timed out waiting for element to disappear' });
        }
        return;
      }

      requestAnimationFrame(poll);
    }

    poll();
  });
}

// ---------------------------------------------------------------------------
// Upload handler
// ---------------------------------------------------------------------------

/**
 * Handle upload action — set a file on an input[type="file"] element.
 * If fileDataUrl is provided (fetched by background from testFiles URL),
 * creates a real File with actual content. Otherwise creates an empty stub.
 */
function handleUpload(element, message) {
  try {
    if (element.tagName !== 'INPUT' || element.type !== 'file') {
      return Promise.resolve({ ok: false, error: 'Upload target must be an input[type="file"] element' });
    }
    var fileName = (message.value || '').split('/').pop() || 'file';
    var mimeType = message.mimeType || 'application/octet-stream';

    if (message.fileDataUrl) {
      // Convert data URL to blob, then to File
      return fetch(message.fileDataUrl).then(function (res) {
        return res.blob();
      }).then(function (blob) {
        var file = new File([blob], fileName, { type: mimeType });
        var dt = new DataTransfer();
        dt.items.add(file);
        element.files = dt.files;
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      }).catch(function (err) {
        return { ok: false, error: 'Upload failed: ' + err.message };
      });
    }

    // Fallback: create empty stub file
    var file = new File([''], fileName, { type: mimeType });
    var dt = new DataTransfer();
    dt.items.add(file);
    element.files = dt.files;
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return Promise.resolve({ ok: true });
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'Upload failed: ' + e.message });
  }
}

// ---------------------------------------------------------------------------
// PressKey handler
// ---------------------------------------------------------------------------

/**
 * Handle pressKey action — dispatch keyboard events on the target element.
 * @param {Element} element - DOM element to receive the key event
 * @param {string} key - Key value (e.g., 'Enter', 'Tab', 'ArrowUp', 'a')
 * @param {object} options - Modifier keys: { alt, ctrl, meta, shift }
 */
function handlePressKey(element, key, options) {
  try {
    var opts = options || {};
    var eventInit = {
      key: key,
      code: deriveKeyCode(key),
      bubbles: true,
      cancelable: true,
      altKey: !!opts.alt,
      ctrlKey: !!opts.ctrl,
      metaKey: !!opts.meta,
      shiftKey: !!opts.shift,
    };
    element.dispatchEvent(new KeyboardEvent('keydown', eventInit));
    element.dispatchEvent(new KeyboardEvent('keyup', eventInit));
    // For printable characters, also dispatch keypress
    if (key.length === 1) {
      element.dispatchEvent(new KeyboardEvent('keypress', eventInit));
    }
    return Promise.resolve({ ok: true });
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'PressKey failed: ' + e.message });
  }
}

/**
 * Derive a KeyboardEvent.code value from a key name.
 */
function deriveKeyCode(key) {
  var codeMap = {
    'Enter': 'Enter',
    'Tab': 'Tab',
    'Escape': 'Escape',
    ' ': 'Space',
    'ArrowUp': 'ArrowUp',
    'ArrowDown': 'ArrowDown',
    'ArrowLeft': 'ArrowLeft',
    'ArrowRight': 'ArrowRight',
    'Backspace': 'Backspace',
    'Delete': 'Delete',
    'Home': 'Home',
    'End': 'End',
    'PageUp': 'PageUp',
    'PageDown': 'PageDown',
  };
  if (codeMap[key]) return codeMap[key];
  // Single character — derive from letter
  if (key.length === 1 && key >= 'a' && key <= 'z') return 'Key' + key.toUpperCase();
  if (key.length === 1 && key >= 'A' && key <= 'Z') return 'Key' + key.toUpperCase();
  if (key.length === 1 && key >= '0' && key <= '9') return 'Digit' + key;
  return key;
}

// ---------------------------------------------------------------------------
// Message listener: receives EXECUTE_STEP from background, runs DOM actions
// ---------------------------------------------------------------------------

var ACTIONS_NEEDING_ELEMENT = ['click', 'type', 'typePassword', 'select', 'assertExists', 'assertHasText', 'waitFor', 'upload', 'saveText', 'saveAttribute', 'saveValue'];

// ---------------------------------------------------------------------------
// apiCall: perform one HTTP request from the page context
// ---------------------------------------------------------------------------

var DEFAULT_API_CALL_TIMEOUT_MS = 30000;
// In-flight apiCall requests keyed by stepIndex, so an abort instruction from the
// background worker can cancel them.
var apiCallControllers = {};

/**
 * Perform the request inside the page (page origin, cookies, CORS rules apply).
 * Content-Type rule: when `jsonBody` is declared and no Content-Type header
 * (case-insensitive) is present, the body is JSON-serialized and
 * `Content-Type: application/json` is sent. Otherwise headers/body are sent as given.
 *
 * @param {object} message - resolved EXECUTE_STEP message (method, url, headers,
 *   jsonBody | rawBody | body, timeoutMs, stepIndex)
 * @returns {Promise<{ok: boolean, status?: number, statusText?: string, responseBody?: string, error?: string}>}
 */
function performPageFetch(message) {
  var timeoutMs = (typeof message.timeoutMs === 'number' && message.timeoutMs > 0)
    ? message.timeoutMs
    : DEFAULT_API_CALL_TIMEOUT_MS;

  var headers = {};
  var hasContentType = false;
  if (message.headers) {
    Object.keys(message.headers).forEach(function (name) {
      headers[name] = message.headers[name];
      if (name.toLowerCase() === 'content-type') hasContentType = true;
    });
  }

  var body;
  if (message.jsonBody !== undefined) {
    body = JSON.stringify(message.jsonBody);
    if (!hasContentType) headers['Content-Type'] = 'application/json';
  } else if (message.rawBody !== undefined) {
    body = message.rawBody;
  } else if (message.body !== undefined) {
    body = message.body;
  }

  var controller = new AbortController();
  var timedOut = false;
  var abortedByRequest = false;
  var key = message.stepIndex;
  apiCallControllers[key] = {
    abort: function () { abortedByRequest = true; controller.abort(); }
  };
  var timer = setTimeout(function () {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  function cleanup() {
    clearTimeout(timer);
    delete apiCallControllers[key];
  }

  var init = {
    method: message.method || 'GET',
    headers: headers,
    credentials: 'include',
    signal: controller.signal
  };
  if (body !== undefined) init.body = body;

  return fetch(message.url, init).then(function (response) {
    return response.text().then(function (text) {
      cleanup();
      return {
        ok: true,
        status: response.status,
        statusText: response.statusText || '',
        responseBody: text
      };
    });
  }).catch(function (err) {
    cleanup();
    if (timedOut) {
      return { ok: false, error: 'Request timed out after ' + timeoutMs + ' ms' };
    }
    if (abortedByRequest) {
      return { ok: false, error: 'Request aborted' };
    }
    // fetch() rejects with a TypeError for network failures, including requests
    // blocked by CORS, mixed-content or CSP rules; the browser does not say which.
    var detail = (err && err.message) ? err.message : String(err);
    return {
      ok: false,
      error: 'Network error: ' + detail + ' (the request may have been blocked by CORS or the browser)'
    };
  });
}

api.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (message.type === 'API_CALL_ABORT') {
    var pending = apiCallControllers[message.stepIndex];
    if (pending) pending.abort();
    sendResponse({ ok: true, aborted: !!pending });
    return;
  }
  if (message.type === 'HOVER_HIGHLIGHT') {
    sendResponse(handleHoverHighlight(message.key, message.accessor));
    return;
  }
  if (message.type === 'HOVER_HIGHLIGHT_XPATH') {
    sendResponse(handleHoverHighlightXPath(message.xpath));
    return;
  }
  if (message.type === 'HOVER_HIGHLIGHT_DESCRIPTOR') {
    sendResponse(handleHoverHighlightDescriptor(message.descriptor));
    return;
  }
  if (message.type === 'HOVER_CLEAR') {
    sendResponse(handleHoverClear());
    return;
  }
  if (message.type !== 'EXECUTE_STEP') {
    return;
  }

  var action = message.action;
  var stepIndex = message.stepIndex;

  // Actions that don't need a DOM element — just respond ok
  if (action === 'navigate' || action === 'wait' || action === 'task' || action === 'manual') {
    sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: true });
    return;
  }

  // apiCall: no DOM element; performs the request in the page.
  if (action === 'apiCall') {
    performPageFetch(message).then(function (result) {
      sendResponse({
        type: 'STEP_RESULT',
        stepIndex: stepIndex,
        ok: result.ok,
        status: result.status,
        statusText: result.statusText,
        responseBody: result.responseBody,
        error: result.error
      });
    });
    return true;
  }

  // assertNotExists: pass if the element is NOT present. The element may still
  // be mid-removal (a closing modal, a dismissing toast, an element being
  // animated out), so this is given a GRACE WINDOW: re-run the (scoping-aware)
  // finder until the element is gone or a 5s timeout elapses, polling ~100ms.
  // When the element is already absent on the first pass it resolves
  // immediately (the common case, no added delay). If it is still present after
  // the timeout the assertion fails via the normal handleAssertNotExists path so
  // the error message is unchanged. Using findElementWithParent (not a bare
  // querySelectorAll) keeps childOf / scopeRoot / navigate / nth scoping intact.
  if (action === 'assertNotExists') {
    var anStart = Date.now();
    var anPollMs = 100;

    function assertNotExistsPoll() {
      findElementWithParent(message).then(function (findResult) {
        var element = findResult.ok ? findResult.element : null;

        // Element gone → assertion passes immediately.
        if (!element) {
          executeAction(message, null).then(function (result) {
            sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: result.ok, error: result.error });
          });
          return;
        }

        // Still present but within the grace window → wait and retry.
        if (Date.now() - anStart < TIMEOUT_5sec) {
          setTimeout(assertNotExistsPoll, anPollMs);
          return;
        }

        // Still present after the grace window → final (failing) assertion.
        tagElementKey(element, cellKeyFor(message.target, message.accessor));
        executeAction(message, element).then(function (result) {
          sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: result.ok, error: result.error });
        });
      }).catch(function (err) {
        sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: err.message || String(err) });
      });
    }

    assertNotExistsPoll();
    return true;
  }

  // pressKey: can work with or without a target element
  if (action === 'pressKey') {
    if (message.target) {
      // Target specified — find element, highlight, press key on it
      findElementWithParent(message).then(function (findResult) {
        if (!findResult.ok) {
          sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: findResult.error, findTrace: findResult.findTrace });
          return;
        }
        var element = findResult.element;
        tagElementKey(element, cellKeyFor(message.target, message.accessor));
        highlightElement(element);
        return new Promise(function (resolve) { setTimeout(resolve, 400); }).then(function () {
          return handlePressKey(element, message.key, message.options);
        }).then(function (result) {
          setTimeout(function () { unhighlightElement(element); }, 300);
          sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: result.ok, error: result.error });
        });
      }).catch(function (err) {
        sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: err.message || String(err) });
      });
    } else {
      // No target — press key on the active element or document body
      var targetEl = document.activeElement || document.body;
      handlePressKey(targetEl, message.key, message.options).then(function (result) {
        sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: result.ok, error: result.error });
      });
    }
    return true;
  }

  // Actions that require an element
  if (ACTIONS_NEEDING_ELEMENT.indexOf(action) !== -1) {
    findElementWithParent(message).then(function (findResult) {
      if (!findResult.ok) {
        sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: findResult.error, findTrace: findResult.findTrace });
        return;
      }
      var element = findResult.element;
      tagElementKey(element, cellKeyFor(message.target, message.accessor));
      highlightElement(element);
      // Brief delay so user can see the highlighted element before action executes
      return new Promise(function (resolve) {
        setTimeout(resolve, 400);
      }).then(function () {
        return executeAction(message, element);
      }).then(function (result) {
        // Keep highlight briefly after action so user sees the result
        setTimeout(function () { unhighlightElement(element); }, 300);
        sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: result.ok, error: result.error, savedValue: result.savedValue });
      }).catch(function (err) {
        unhighlightElement(element);
        sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: err.message || String(err) });
      });
    }).catch(function (err) {
      sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: err.message || String(err) });
    });
    return true;
  }

  // Unknown action — let executeAction handle it
  executeAction(message, null).then(function (result) {
    sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: result.ok, error: result.error });
  }).catch(function (err) {
    sendResponse({ type: 'STEP_RESULT', stepIndex: stepIndex, ok: false, error: err.message || String(err) });
  });
  return true;
});

// ---------------------------------------------------------------------------
// On script load: notify background that the runtime is ready
// ---------------------------------------------------------------------------

api.runtime.sendMessage({ type: 'RUNTIME_READY' });

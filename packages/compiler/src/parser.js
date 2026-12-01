'use strict';

/**
 * parser.js — AST parsing of element declarations and Task/Test/Automation calls from DSL source files.
 *
 * Uses acorn to parse each file and walks the resulting AST to find:
 *   - const X = is.TAG.where(matcher).as('Label') → element declarations
 *   - const X = Element(xpath).as('Label') → XPath element declarations
 *   - Task('name', fn) / Test('name', fn) → task/test declarations
 *   - Automation('name', fn) or const X = Automation('name', fn) → automation declarations
 *
 * Exported API:
 *   parseFile(filePath) → ParsedFile
 *   parseSource(source, filePath, rawSource?) → ParsedFile
 *
 * ParsedFile shape:
 * {
 *   filePath: string,
 *   type: 'pom' | 'test' | 'automation',
 *   elements: ElementDef[],  // element declarations
 *   tasks: TaskDef[],        // task declarations
 *   tests: TestDef[],        // test declarations
 *   automations: AutomationDef[], // automation declarations
 *   components: ComponentDef[], // Component(({ el }) => ...) definitions (COM)
 *   error: null | { message: string, line: number }
 *   warnings: Array<{ message: string, filePath: string, line: number }>
 * }
 *
 * Requirements: 12.5, 2.1, 2.2, 2.3, 2.4, 4.1, 5.1, 5.2, 6.1
 */

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const ts = require('typescript');
const { stripTypes } = require('./ts-stripper.js');
const { resolveSpecifier } = require('./resolver.js');
const { parseNavigatePath } = require('./navigate-parser');

// ---------------------------------------------------------------------------
// AST walk helper
// ---------------------------------------------------------------------------

/**
 * Simple recursive AST walker. Calls visitor(node) for every node in the tree.
 * @param {object} node - AST node
 * @param {function} visitor - called with each node; return false to skip children
 */
function walk(node, visitor) {
  if (!node || typeof node !== 'object') return;

  const result = visitor(node);
  if (result === false) return; // visitor opted to skip children

  for (const key of Object.keys(node)) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === 'string') {
          walk(item, visitor);
        }
      }
    } else if (child && typeof child.type === 'string') {
      walk(child, visitor);
    }
  }
}

// ---------------------------------------------------------------------------
// Value extraction helpers
// ---------------------------------------------------------------------------

/**
 * Extract a plain JS string value from a Literal or TemplateLiteral AST node.
 * Returns null if the node isn't a simple string.
 * @param {object} node
 * @returns {string|null}
 */
function extractString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral' && node.quasis.length === 1 && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

/**
 * Resolve a URL-like argument to a static string, supporting:
 *  - plain string literals and zero-expression template literals (via extractString)
 *  - template literals whose ${...} expressions are bare identifiers that resolve
 *    to scalar string/number consts (e.g. `${API}/posts` with const API = '...')
 *
 * @param {object} node - AST node for the argument
 * @param {object} [scalarConsts] - map of const name -> scalar value (bindings.__scalars)
 * @returns {string|null} the resolved static string, or null if not statically resolvable
 */
function resolveStaticUrl(node, scalarConsts) {
  const plain = extractString(node);
  if (plain !== null) return plain;

  if (node && node.type === 'TemplateLiteral') {
    const scalars = scalarConsts || {};
    let out = '';
    // quasis.length === expressions.length + 1; interleave them.
    for (let i = 0; i < node.quasis.length; i++) {
      out += node.quasis[i].value.cooked;
      if (i < node.expressions.length) {
        const expr = node.expressions[i];
        let val;
        if (expr.type === 'Identifier' && expr.name in scalars) {
          val = scalars[expr.name];
        } else {
          // A literal expression inside the template (e.g. `${1}`) is also fine.
          val = extractString(expr);
          if (val === null) val = extractNumber(expr);
        }
        if (val === null || val === undefined) return null; // unresolvable segment
        out += String(val);
      }
    }
    return out;
  }

  return null;
}

/**
 * Extract a number from a Literal node (or UnaryExpression -N).
 * @param {object} node
 * @returns {number|null}
 */
function extractNumber(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number') return node.value;
  if (node.type === 'UnaryExpression' && node.operator === '-') {
    const inner = extractNumber(node.argument);
    return inner !== null ? -inner : null;
  }
  return null;
}

/**
 * Extract a boolean from a Literal node.
 * @param {object} node
 * @returns {boolean|null}
 */
function extractBoolean(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'boolean') return node.value;
  return null;
}

/**
 * Get the line number of an AST node (1-based).
 * @param {object} node
 * @returns {number}
 */
function lineOf(node) {
  return node && node.loc ? node.loc.start.line : 0;
}

// ---------------------------------------------------------------------------
// Object literal extraction helpers
// ---------------------------------------------------------------------------

/**
 * Extract a plain { key: stringValue } object from an ObjectExpression.
 * Only handles properties whose values are Literals (strings/numbers/booleans).
 * Returns null if the node is not an ObjectExpression.
 * @param {object} node - ObjectExpression AST node
 * @returns {object|null}
 */
function extractSimpleObject(node) {
  if (!node || node.type !== 'ObjectExpression') return null;
  const result = {};
  for (const prop of node.properties) {
    if (prop.type !== 'Property') continue;
    const key = prop.key.type === 'Identifier' ? prop.key.name
               : prop.key.type === 'Literal' ? String(prop.key.value)
               : null;
    if (!key) continue;
    const val = extractString(prop.value)
             ?? extractNumber(prop.value)
             ?? extractBoolean(prop.value);
    if (val !== null && val !== undefined) {
      result[key] = val;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Const object resolution (enum-style patterns)
// Requirements: 13.1, 13.2, 13.3, 13.4, 13.5
// ---------------------------------------------------------------------------

/**
 * Walk the AST and collect top-level `const X = { key: 'literal', ... }` declarations.
 * Only includes objects whose property values are string/number/boolean literals.
 *
 * @param {object} ast - parsed AST (acorn Program node)
 * @returns {object} constBindings map: { varName: { propName: literalValue, ... }, ... }
 */
function buildConstBindings(ast) {
  const bindings = {};

  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    if (node.kind !== 'const') return;

    for (const declarator of node.declarations) {
      if (!declarator || declarator.type !== 'VariableDeclarator') continue;
      if (!declarator.id || declarator.id.type !== 'Identifier') continue;
      if (!declarator.init) continue;

      const initNode = declarator.init;

      // Record scalar string/number consts (e.g. `const API = 'https://...'`) under a
      // reserved key so template literals like `${API}/posts` can be resolved.
      // These are NOT object bindings, so they are stored separately from the
      // member-access map to avoid colliding with `bindings[name][prop]` lookups.
      {
        const scalar = extractString(initNode) ?? extractNumber(initNode);
        if (scalar !== null && scalar !== undefined) {
          if (!bindings.__scalars) bindings.__scalars = {};
          bindings.__scalars[declarator.id.name] = scalar;
        }
      }

      // Determine the candidate ObjectExpression to extract primitive members from.
      // Handle `as const` assertion: the init might be a TSAsExpression wrapping ObjectExpression.
      // After type stripping, `as const` is removed, so init should be plain ObjectExpression.
      // Additionally, a `const X = Data({...})` (or `Data({...}).as(name)`) init is a
      // CallExpression; unwrap it via the existing helper so its template object is
      // registered as a const binding too (enum-like value source). Only primitive-literal
      // leaf members are extracted below, so Fake.*/nested-object/date-helper leaves are
      // naturally skipped.
      let objExpr = null;
      if (initNode.type === 'ObjectExpression') {
        objExpr = initNode;
      } else {
        const unwrapped = unwrapDataCall(initNode);
        if (unwrapped && unwrapped.dataCall) {
          const dataArgs = unwrapped.dataCall.arguments || [];
          if (dataArgs.length >= 1 && dataArgs[0] && dataArgs[0].type === 'ObjectExpression') {
            objExpr = dataArgs[0];
          }
        }
      }
      if (!objExpr) continue;

      const varName = declarator.id.name;
      const obj = {};
      let hasLiterals = false;

      for (const prop of objExpr.properties) {
        if (prop.type !== 'Property') continue;
        const key = prop.key.type === 'Identifier' ? prop.key.name
                   : prop.key.type === 'Literal' ? String(prop.key.value)
                   : null;
        if (!key) continue;

        const val = extractString(prop.value)
                 ?? extractNumber(prop.value)
                 ?? extractBoolean(prop.value);
        if (val !== null && val !== undefined) {
          obj[key] = val;
          hasLiterals = true;
        }
      }

      if (hasLiterals) {
        bindings[varName] = obj;
      }
    }
  });

  // Also extract TypeScript enum IIFE patterns:
  // var EnumName; (function(EnumName) { EnumName["Key"] = "value"; ... })(EnumName || (EnumName = {}));
  const enumBindings = buildEnumBindings(ast);
  for (const key of Object.keys(enumBindings)) {
    if (!(key in bindings)) {
      bindings[key] = enumBindings[key];
    }
  }

  return bindings;
}

/**
 * Detect transpiled TypeScript enum IIFE patterns and extract their key-value pairs.
 * After ts.transpileModule, `enum X { A = 'a', B = 'b' }` becomes:
 *   var X; (function(X) { X["A"] = "a"; X["B"] = "b"; })(X || (X = {}));
 *
 * @param {object} ast - parsed AST (acorn Program node)
 * @returns {object} bindings map: { enumName: { memberName: literalValue, ... }, ... }
 */
function buildEnumBindings(ast) {
  const bindings = {};

  // First, collect all `var X;` declarations (uninitialized) as potential enum names
  const varDecls = new Set();
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    if (node.kind !== 'var') return;
    for (const declarator of node.declarations) {
      if (!declarator || declarator.type !== 'VariableDeclarator') continue;
      if (!declarator.id || declarator.id.type !== 'Identifier') continue;
      if (declarator.init) continue; // must be uninitialized: `var X;`
      varDecls.add(declarator.id.name);
    }
  });

  // Then find IIFE call expressions: (function(X) { ... })(X || (X = {}))
  walk(ast, node => {
    if (node.type !== 'ExpressionStatement') return;
    const expr = node.expression;
    if (!expr || expr.type !== 'CallExpression') return;
    const callee = expr.callee;
    if (!callee || callee.type !== 'FunctionExpression') return;
    if (!callee.params || callee.params.length !== 1) return;
    const paramNode = callee.params[0];
    if (!paramNode || paramNode.type !== 'Identifier') return;
    const enumName = paramNode.name;

    // The argument should be `X || (X = {})` or just `X`
    if (!expr.arguments || expr.arguments.length !== 1) return;
    const arg = expr.arguments[0];
    let matchesEnum = false;
    if (arg.type === 'LogicalExpression' && arg.operator === '||') {
      // left should be Identifier with same name
      if (arg.left && arg.left.type === 'Identifier' && arg.left.name === enumName) {
        matchesEnum = true;
      }
    } else if (arg.type === 'Identifier' && arg.name === enumName) {
      matchesEnum = true;
    } else if (arg.type === 'AssignmentExpression' && arg.left && arg.left.type === 'Identifier' && arg.left.name === enumName) {
      matchesEnum = true;
    }

    if (!matchesEnum) return;
    if (!varDecls.has(enumName)) return;

    // Extract assignments: EnumName["Key"] = "value" or EnumName.Key = "value"
    const body = callee.body;
    if (!body || body.type !== 'BlockStatement') return;

    const obj = {};
    let hasEntries = false;

    for (const stmt of body.body) {
      if (stmt.type !== 'ExpressionStatement') continue;
      const assignExpr = stmt.expression;
      if (!assignExpr || assignExpr.type !== 'AssignmentExpression') continue;
      if (assignExpr.operator !== '=') continue;

      // Left side: EnumName["Key"] or EnumName.Key
      const left = assignExpr.left;
      if (!left || left.type !== 'MemberExpression') continue;
      if (!left.object || left.object.type !== 'Identifier' || left.object.name !== enumName) continue;

      let memberKey = null;
      if (left.computed && left.property && left.property.type === 'Literal') {
        memberKey = String(left.property.value);
      } else if (!left.computed && left.property && left.property.type === 'Identifier') {
        memberKey = left.property.name;
      }
      if (!memberKey) continue;

      // Right side: literal value
      const right = assignExpr.right;
      const val = extractString(right) ?? extractNumber(right) ?? extractBoolean(right);
      if (val !== null && val !== undefined) {
        obj[memberKey] = val;
        hasEntries = true;
      }
    }

    if (hasEntries) {
      bindings[enumName] = obj;
    }
  });

  return bindings;
}


/**
 * Build a namespace binding for a module's `export default { ... }` object so
 * that properties which re-export an enum/const can be resolved three levels
 * deep (e.g. `NewTaskPage.TaskTypes.AUTHORIZATION_REQUEST`).
 *
 * For each shorthand/value property on the default-export object whose value is
 * an identifier, the identifier is resolved to its enum/const members using:
 *   1. the module's own local const/enum bindings, then
 *   2. a single level of the module's own `~/`/relative imports.
 * Only properties that resolve to an object of literal members are included.
 *
 * @param {object} ast - parsed AST of the imported module
 * @param {string} filePath - absolute path of the imported module (for import resolution)
 * @param {string} baseUrl - base path for `~/` resolution
 * @returns {object} map of exportedPropName -> { memberKey: literalValue, ... }
 */
function resolveDefaultExportNamespace(ast, filePath, baseUrl) {
  var namespace = {};

  // Find the `export default { ... }` ObjectExpression.
  var defaultObj = null;
  for (var i = 0; i < ast.body.length; i++) {
    var node = ast.body[i];
    if (node.type === 'ExportDefaultDeclaration' && node.declaration &&
        node.declaration.type === 'ObjectExpression') {
      defaultObj = node.declaration;
      break;
    }
  }
  if (!defaultObj) return namespace;

  // Local const/enum bindings defined within this module.
  var localBindings = buildConstBindings(ast);

  // Collect this module's own default imports (localName -> importPath) so a
  // re-exported enum that was imported into the module can be resolved one hop.
  var moduleImports = {};
  for (var b = 0; b < ast.body.length; b++) {
    var imp = ast.body[b];
    if (imp.type !== 'ImportDeclaration' || !imp.source || typeof imp.source.value !== 'string') continue;
    var p = imp.source.value;
    if (!p.startsWith('~/') && !p.startsWith('.')) continue;
    if (!imp.specifiers) continue;
    for (var s = 0; s < imp.specifiers.length; s++) {
      var spec = imp.specifiers[s];
      if ((spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportSpecifier') &&
          spec.local && spec.local.name) {
        moduleImports[spec.local.name] = { path: p, named: spec.type === 'ImportSpecifier' };
      }
    }
  }

  // Resolve a referenced local name to its enum/const members object.
  function resolveLocalName(name) {
    // 1) Local const/enum binding in this module.
    if (name in localBindings && localBindings[name] && typeof localBindings[name] === 'object') {
      return localBindings[name];
    }
    // 2) One hop into the module's own imports.
    if (name in moduleImports) {
      var info = moduleImports[name];
      var resolvedPath = null;
      try {
        resolvedPath = resolveSpecifier(info.path, filePath, baseUrl || path.dirname(filePath));
      } catch (e) {
        return null;
      }
      if (!resolvedPath) return null;
      try {
        var src = fs.readFileSync(resolvedPath, 'utf8');
        var jsSrc = src;
        if (resolvedPath.endsWith('.ts') || resolvedPath.endsWith('.tsx')) {
          var stripped = stripTypes(src, resolvedPath);
          if (stripped.error) return null;
          jsSrc = stripped.code;
        }
        var subAst = acorn.parse(jsSrc, { ecmaVersion: 2020, sourceType: 'module', locations: true });
        var subBindings = buildConstBindings(subAst);
        if (name in subBindings) return subBindings[name];
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  for (var pi = 0; pi < defaultObj.properties.length; pi++) {
    var prop = defaultObj.properties[pi];
    if (prop.type !== 'Property') continue;
    var key = prop.key && prop.key.type === 'Identifier' ? prop.key.name
            : (prop.key && prop.key.type === 'Literal' ? String(prop.key.value) : null);
    if (!key) continue;
    // Only resolve properties whose value is a bare identifier (shorthand or `key: Ident`).
    if (!prop.value || prop.value.type !== 'Identifier') continue;
    var members = resolveLocalName(prop.value.name);
    if (members && typeof members === 'object') {
      namespace[key] = members;
    }
  }

  return namespace;
}
/**
 * Resolve a MemberExpression AST node against constBindings.
 * Returns the literal value if the expression references a known const object property,
 * or null if unresolvable.
 *
 * @param {object} node - MemberExpression AST node
 * @param {object} constBindings - map from buildConstBindings()
 * @param {string} filePath - current file path for error reporting
 * @param {Array} warnings - mutable warnings array
 * @returns {string|number|boolean|null} resolved literal value, or null
 */
function resolveConstMemberExpression(node, constBindings, filePath, warnings) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.object || node.object.type !== 'Identifier') return null;
  if (!node.property || node.property.type !== 'Identifier') return null;

  const objName = node.object.name;
  const propName = node.property.name;

  if (!(objName in constBindings)) return null;

  const binding = constBindings[objName];
  if (propName in binding) {
    return binding[propName];
  }

  // Property doesn't exist on the tracked const object — validation error
  const line = lineOf(node);
  warnings.push({
    message: `Unknown property "${propName}" on const object "${objName}" at ${filePath}:${line}`,
    filePath,
    line,
  });
  return null;
}

// ---------------------------------------------------------------------------
// Data template extraction (Data() / Fake.* declarations)
// Requirements: 1.2, 1.3, 10.1, 10.2, 10.3, 10.5
// ---------------------------------------------------------------------------

/**
 * Parse the ObjectExpression argument of a Data() call into a template structure.
 * For each property:
 *   - Fake.method(options) → { type: "fake", method, options }
 *   - Literal (string/number/boolean) → inline value
 *   - Nested ObjectExpression → recurse
 *
 * @param {object} objNode - ObjectExpression AST node
 * @param {object} [constBindings] - const object bindings map for member expression resolution
 * @param {string} [filePath] - current file path for error reporting
 * @param {Array} [warnings] - mutable warnings array
 * @returns {object|null} parsed template object, or null if not an ObjectExpression
 */
/**
 * Build a `runtimeTemplate` descriptor from a Data() value that is a template
 * literal with one or more `${}` expressions (e.g.
 * `` `${patientData.lastName}, ${patientData.firstName}` ``).
 *
 * Each `${}` expression is resolved as follows:
 *   - a member access rooted at a known Data variable → a string part carrying a
 *     `{{data.<DataName>.<path>}}` token (resolved per-run from the data store);
 *   - a date-helper call (`${nextWeek()}`) → a dateHelper descriptor part;
 *   - a const/enum member or scalar const identifier → its resolved literal text;
 *   - anything else → Warn_And_Skip: a warning is recorded and the expression
 *     contributes an empty string so the rest of the value still composes.
 *
 * Static quasi segments are emitted verbatim as string parts. The resulting
 * descriptor is `{ type: 'runtimeTemplate', parts: [...] }` — the same shape
 * step-value template literals produce — so the runtime's existing
 * runtimeTemplate handling resolves it, extended to resolve embedded data tokens.
 *
 * @param {object} node - TemplateLiteral AST node (expressions.length >= 1)
 * @param {Map} dataVars - map of data variable name -> { dataName, template }
 * @param {object} constBindings - const/enum bindings for scalar resolution
 * @param {string} filePath - current file path for warnings
 * @param {Array} warnings - mutable warnings array
 * @returns {object} runtimeTemplate descriptor
 */
function extractDataTemplateLiteral(node, dataVars, constBindings, filePath, warnings) {
  var parts = [];
  // Static segments are only emitted when non-empty, so a template that starts or
  // ends with an expression (or has two adjacent expressions) does not carry
  // meaningless "" parts.
  function pushStatic(text) {
    if (typeof text === 'string' && text.length > 0) parts.push(text);
  }
  for (var i = 0; i < node.quasis.length; i++) {
    pushStatic(node.quasis[i].value.cooked);

    if (i < node.expressions.length) {
      var expr = node.expressions[i];

      // (a) Cross-Data member reference → {{data.<name>.<path>}} string part.
      if (expr.type === 'MemberExpression' && dataVars && dataVars.size > 0) {
        var dm = extractDataMemberPath(expr, dataVars);
        if (dm) {
          var entry = dataVars.get(dm.rootVar);
          validateDataPath(entry, dm.path, filePath, lineOf(expr), warnings);
          parts.push('{{data.' + entry.dataName + '.' + dm.path.join('.') + '}}');
          continue;
        }
      }

      // (b) Date-helper call → dateHelper descriptor part.
      if (expr.type === 'CallExpression') {
        var dh = extractDateHelperCall(expr, filePath, warnings);
        if (dh !== null) {
          parts.push(dh);
          continue;
        }
      }

      // (c) Const/enum member or scalar const identifier → resolved literal text.
      if (expr.type === 'MemberExpression') {
        var resolvedMember = resolveConstMemberExpression(expr, constBindings, filePath, warnings);
        if (resolvedMember !== null && resolvedMember !== undefined) {
          parts.push(String(resolvedMember));
          continue;
        }
      }
      if (expr.type === 'Identifier' && constBindings && (expr.name in constBindings)) {
        var cb = constBindings[expr.name];
        if (cb !== null && cb !== undefined && typeof cb !== 'object') {
          parts.push(String(cb));
          continue;
        }
      }

      // (d) Unsupported expression → Warn_And_Skip (empty contribution).
      warnings.push({
        message: 'Unsupported expression in Data template literal at ' + filePath + ':' + lineOf(expr) +
          '; only cross-Data references, date helpers, and const/enum values are allowed',
        filePath: filePath,
        line: lineOf(expr),
      });
      // Unsupported expression contributes nothing (no empty part emitted).
    }
  }
  return { type: 'runtimeTemplate', parts: parts };
}

function parseDataTemplate(objNode, constBindings, filePath, warnings, dataVars) {
  if (!objNode || objNode.type !== 'ObjectExpression') return null;
  if (!constBindings) constBindings = {};
  if (!warnings) warnings = [];
  if (!dataVars) dataVars = new Map();

  const template = {};

  for (const prop of objNode.properties) {
    if (prop.type !== 'Property') continue;

    // Extract property key
    const key = prop.key.type === 'Identifier' ? prop.key.name
               : prop.key.type === 'Literal' ? String(prop.key.value)
               : null;
    if (!key) continue;

    const value = prop.value;

    // Case 1: Fake.method(options) — CallExpression with MemberExpression callee
    if (
      value.type === 'CallExpression' &&
      value.callee &&
      value.callee.type === 'MemberExpression' &&
      value.callee.object &&
      value.callee.object.type === 'Identifier' &&
      value.callee.object.name === 'Fake' &&
      value.callee.property &&
      value.callee.property.type === 'Identifier'
    ) {
      const method = value.callee.property.name;
      const args = value.arguments || [];
      let options = {};

      if (args.length > 0) {
        const firstArg = args[0];

        // Fake.oneOf(array) — ArrayExpression → { values: [...] }
        if (method === 'oneOf' && firstArg.type === 'ArrayExpression') {
          const values = [];
          for (const elem of firstArg.elements) {
            const str = extractString(elem);
            if (str !== null) {
              values.push(str);
            } else if (elem && elem.type === 'MemberExpression') {
              // Resolve const member expression (e.g., BloodType.APositive)
              const resolved = resolveConstMemberExpression(elem, constBindings, filePath || '', warnings);
              if (resolved !== null) {
                values.push(String(resolved));
              }
            }
          }
          options = { values };
        }
        // Fake.address(part) — string arg → { part: value }
        else if (method === 'address') {
          const str = extractString(firstArg);
          if (str !== null) {
            options = { part: str };
          }
        }
        // Fake.firstName(gender) / Fake.fullName(gender) — string arg → { gender: value }
        else if (method === 'firstName' || method === 'fullName') {
          const str = extractString(firstArg);
          if (str !== null) {
            options = { gender: str };
          }
        }
        // Object args (dateOfBirth, phone, number, etc.) — extract simple object
        else if (firstArg.type === 'ObjectExpression') {
          options = extractSimpleObject(firstArg) || {};
        }
      }

      template[key] = { type: 'fake', method, options };
      continue;
    }

    // Case 2: Literal values (string, number, boolean) — emit inline
    if (value.type === 'Literal') {
      if (typeof value.value === 'string' || typeof value.value === 'number' || typeof value.value === 'boolean') {
        template[key] = value.value;
        continue;
      }
    }

    // Case 2.5: Template literal with expressions — compose a combined value from
    // literal text, cross-Data references (`${patientData.lastName}`), and date
    // helpers (`${nextWeek()}`). Compiles to a `runtimeTemplate` descriptor whose
    // string parts embed `{{data.*}}` tokens for data references; the runtime
    // concatenates and resolves it at data-store build time. A zero-expression
    // template literal already resolved as a plain string in Case 2 (via
    // extractString), so this only fires when there is at least one `${}`.
    if (value.type === 'TemplateLiteral' && value.expressions && value.expressions.length > 0) {
      const descriptor = extractDataTemplateLiteral(value, dataVars, constBindings, filePath || '', warnings);
      if (descriptor !== null) {
        template[key] = descriptor;
        continue;
      }
    }

    // Case 3: Nested ObjectExpression — recurse
    if (value.type === 'ObjectExpression') {
      const nested = parseDataTemplate(value, constBindings, filePath, warnings, dataVars);
      if (nested !== null) {
        template[key] = nested;
      }
      continue;
    }

    // Case 4: Date-helper call — CallExpression with a plain Identifier callee
    // (Case 1's Fake.* has a MemberExpression callee and matches earlier, so the
    // two never collide). extractDateHelperCall pushes its own argument warnings.
    if (value.type === 'CallExpression') {
      const descriptor = extractDateHelperCall(value, filePath || '', warnings);
      if (descriptor !== null) {
        template[key] = descriptor;
        continue;
      }
    }

    // Case 4.5: Cross-Data reference — a member access rooted at a Data variable
    // declared EARLIER in this file (e.g. `driver: personData.lastName`). Emit a
    // `{{data.<DataName>.<path>}}` token so the value resolves at run time to the
    // SAME generated value as the referenced Data leaf. This lets one Data reuse
    // another's values. Only fires when the root identifier is a known data var;
    // a non-data member access falls through to the const/enum cases below, so
    // existing enum references are unaffected.
    if (
      value.type === 'MemberExpression' &&
      dataVars && dataVars.size > 0
    ) {
      var crossRef = extractDataMemberPath(value, dataVars);
      if (crossRef) {
        var refEntry = dataVars.get(crossRef.rootVar);
        // Warn-only path validation against the referenced template (if known).
        validateDataPath(refEntry, crossRef.path, filePath || '', lineOf(value), warnings);
        template[key] = '{{data.' + refEntry.dataName + '.' + crossRef.path.join('.') + '}}';
        continue;
      }
    }

    // Case 5: Three-level namespaced-enum MemberExpression — Namespace.Enum.KEY
    // (value.object is itself a MemberExpression). Resolve via the nested
    // namespace in constBindings[nsName][enumName][memberKey] using the same
    // logic as the extractValueExpression three-level branch (dot access or a
    // string-literal computed key). On a match, store String(resolved) (the
    // three-level form is intentionally string-coerced). On no match / a
    // non-string or numeric/computed key, Warn_And_Skip: emit one warning and
    // drop the property. extractValueExpression is not called wholesale here so
    // no {{...}} param/data token is ever emitted (Req 5).
    if (
      value.type === 'MemberExpression' &&
      value.object && value.object.type === 'MemberExpression'
    ) {
      let resolved = null;
      let matched = false;
      if (
        value.object.object && value.object.object.type === 'Identifier' &&
        value.object.property && value.object.property.type === 'Identifier'
      ) {
        const nsName = value.object.object.name;    // NewTaskPage
        const enumName = value.object.property.name; // TaskTypes
        // Member key: dot access (.KEY) or computed string-literal (["KEY"]).
        let memberKey = null;
        if (!value.computed && value.property && value.property.type === 'Identifier') {
          memberKey = value.property.name;
        } else if (value.computed && value.property && value.property.type === 'Literal' &&
                   typeof value.property.value === 'string') {
          memberKey = value.property.value;
        }
        if (
          memberKey !== null && constBindings &&
          constBindings[nsName] && typeof constBindings[nsName] === 'object' &&
          constBindings[nsName][enumName] && typeof constBindings[nsName][enumName] === 'object' &&
          Object.prototype.hasOwnProperty.call(constBindings[nsName][enumName], memberKey)
        ) {
          resolved = constBindings[nsName][enumName][memberKey];
          matched = true;
        }
      }
      if (matched) {
        template[key] = String(resolved);
        continue;
      }
      // Unresolvable three-level reference — Warn_And_Skip (drop the property).
      const line = lineOf(value);
      warnings.push({
        message: `Unknown namespaced enum reference for data property "${key}" at ${filePath || ''}:${line}`,
        filePath: filePath || '',
        line,
      });
      continue;
    }

    // Case 6: Two-level const/enum MemberExpression — Const.MEMBER / Enum.KEY
    // (value.object is a plain Identifier). Resolve via
    // resolveConstMemberExpression, which also covers a named-import POM enum
    // (TaskTypes.KEY) since constBindings already holds its members (Req 2.4).
    // The resolved value is stored with its ORIGINAL primitive type preserved
    // (number stays number, boolean stays boolean) — intentionally NOT
    // String()-coerced, unlike the three-level Case 5 above (Req 2.1).
    // resolveConstMemberExpression owns the warning behavior: it pushes exactly
    // one "Unknown property" warning when the object is a known binding but the
    // member is missing (Req 2.2), and returns null WITHOUT a warning when the
    // object identifier is not a known binding (Req 2.3). In both null cases the
    // property is dropped (Warn_And_Skip). No {{...}} param/data token is ever
    // emitted here (Req 5).
    if (
      value.type === 'MemberExpression' &&
      value.object && value.object.type === 'Identifier'
    ) {
      const resolved = resolveConstMemberExpression(value, constBindings, filePath || '', warnings);
      if (resolved !== null) {
        template[key] = resolved;
        continue;
      }
      // Null result — property already handled by resolveConstMemberExpression
      // (warning pushed or silently unresolved). Drop the property.
      continue;
    }
  }

  return template;
}

/**
 * Detect a `const X = Data({...})` variable declaration and parse it into a data template.
 *
 * @param {object} declarator - VariableDeclarator AST node
 * @param {object} [constBindings] - const object bindings map for member expression resolution
 * @param {string} [filePath] - current file path for error reporting
 * @param {Array} [warnings] - mutable warnings array
 * @returns {{ name: string, template: object }|null} parsed data declaration, or null if not a match
 */

/**
 * Unwrap a Data declaration init node into its underlying `Data(...)` CallExpression
 * and the optional `.as(...)` argument.
 *
 * Handles two shapes:
 *   1. Plain `Data({...})` — a CallExpression whose callee is the Identifier `Data`.
 *      Returns `{ dataCall: initNode, asArg: null }`.
 *   2. Chained `Data({...}).as(name)` — a CallExpression whose callee is a
 *      MemberExpression with `property.name === 'as'` and whose `callee.object`
 *      is itself a `Data(...)` CallExpression. Returns `{ dataCall: <inner Data call>,
 *      asArg: <first arg of .as(), or null> }`.
 *
 * Returns `null` for anything that is not a `Data(...)` call or a `.as(...)` chain
 * on a `Data(...)` call.
 *
 * @param {object} initNode - VariableDeclarator init AST node
 * @returns {{ dataCall: object, asArg: object|null }|null}
 */
function unwrapDataCall(initNode) {
  if (!initNode || initNode.type !== 'CallExpression') return null;
  if (!initNode.callee) return null;

  // Shape 1: plain Data(...) call
  if (initNode.callee.type === 'Identifier' && initNode.callee.name === 'Data') {
    return { dataCall: initNode, asArg: null };
  }

  // Shape 2: .as(...) chain on a Data(...) call
  if (
    initNode.callee.type === 'MemberExpression' &&
    initNode.callee.property &&
    initNode.callee.property.name === 'as'
  ) {
    var innerCall = initNode.callee.object;
    if (
      innerCall &&
      innerCall.type === 'CallExpression' &&
      innerCall.callee &&
      innerCall.callee.type === 'Identifier' &&
      innerCall.callee.name === 'Data'
    ) {
      var asArgs = initNode.arguments || [];
      var asArg = asArgs.length >= 1 ? asArgs[0] : null;
      return { dataCall: innerCall, asArg: asArg };
    }
  }

  return null;
}

function parseDataDeclaration(declarator, constBindings, filePath, warnings, dataVars) {
  if (!declarator || declarator.type !== 'VariableDeclarator') return null;
  if (!declarator.init) return null;

  // Accept both the plain `Data(...)` shape and the `.as(...)`-chained shape.
  var unwrapped = unwrapDataCall(declarator.init);
  if (!unwrapped) return null;

  var dataCall = unwrapped.dataCall;
  var asArg = unwrapped.asArg;

  // Extract the variable name (the declarator identifier)
  const varName = declarator.id && declarator.id.type === 'Identifier' ? declarator.id.name : null;
  if (!varName) return null;

  // Extract the first argument as an ObjectExpression (the data template)
  const args = dataCall.arguments || [];
  if (args.length < 1) return null;

  const objArg = args[0];
  if (objArg.type !== 'ObjectExpression') return null;

  // Determine whether a `.as()` chain was actually written in the source.
  var hasAsChain =
    declarator.init.type === 'CallExpression' &&
    declarator.init.callee &&
    declarator.init.callee.type === 'MemberExpression' &&
    declarator.init.callee.property &&
    declarator.init.callee.property.name === 'as';

  // Derive the Data_Name up-front (before parsing the template body) so a value
  // can SELF-reference a sibling property of the SAME Data via a template literal
  // (e.g. `fullName: `${p.firstName} ${p.lastName}``). We register a self-entry
  // in the incremental dataVars map keyed by the variable name, pointing at the
  // resolved Data_Name, before parsing the body; path validation is skipped for
  // it (template not yet known), and the final entry is registered by the walk.
  var name = varName;
  if (asArg && asArg.type === 'Literal' && typeof asArg.value === 'string' && asArg.value.length > 0) {
    name = asArg.value;
  } else if (hasAsChain) {
    warnings.push({
      message:
        'Inline Data `.as()` requires a non-empty string literal name; ' +
        'falling back to variable name "' + varName + '"',
      filePath: filePath,
      line: lineOf(asArg || declarator.init || declarator),
    });
    name = varName;
  }

  // Pre-register the self-entry so self-references resolve during the parse.
  // Do NOT overwrite an existing entry (e.g. a same-named earlier binding is
  // handled by the walk's conflict logic); only add when absent.
  if (dataVars && typeof dataVars.has === 'function' && !dataVars.has(varName)) {
    dataVars.set(varName, { dataName: name, template: null });
  }

  // Parse the template structure. Pass the incremental dataVars map so a value
  // can reference an EARLIER-declared Data (cross-Data reference) or a sibling
  // of THIS Data (self-reference, via the pre-registered entry above).
  const template = parseDataTemplate(objArg, constBindings, filePath, warnings, dataVars);
  if (!template) return null;

  // Extract optional second argument for options (e.g., { seed: 42 })
  var seed = undefined;
  if (args.length >= 2 && args[1] && args[1].type === 'ObjectExpression') {
    var optionsProps = args[1].properties || [];
    for (var oi = 0; oi < optionsProps.length; oi++) {
      var prop = optionsProps[oi];
      if (prop.type === 'Property' && prop.key && prop.key.type === 'Identifier' && prop.key.name === 'seed') {
        if (prop.value && prop.value.type === 'Literal' && typeof prop.value.value === 'number') {
          seed = prop.value.value;
        }
      }
    }
  }

  var result = { name: name, varName: varName, template: template };
  if (seed !== undefined) result.seed = seed;
  return result;
}

// ---------------------------------------------------------------------------
// Element pattern extraction
// ---------------------------------------------------------------------------

/**
 * Check if a node is a method call on an object with a specific method name.
 * e.g., isMethodCall(node, 'as') matches X.as(...)
 * @param {object} node - AST node
 * @param {string} methodName - expected method name
 * @returns {boolean}
 */
function isMethodCall(node, methodName) {
  return (
    node &&
    node.type === 'CallExpression' &&
    node.callee &&
    node.callee.type === 'MemberExpression' &&
    node.callee.property &&
    node.callee.property.type === 'Identifier' &&
    node.callee.property.name === methodName
  );
}

/**
 * Extract a WhereMatcher descriptor from a matcher factory call expression.
 * e.g., innerTextIs('Login') → { textIs: 'Login' }
 *
 * @param {object} callNode - CallExpression for the matcher factory
 * @param {Array} [warnings] - mutable warnings array
 * @param {string} [filePath] - current file path for warning messages
 * @param {object} [constBindings] - const/enum bindings map for resolving member expressions
 * @returns {object} where descriptor or empty object
 */
function extractMatcherCall(callNode, warnings, filePath, constBindings) {
  if (!callNode || callNode.type !== 'CallExpression') return {};
  const callee = callNode.callee;
  const calleeName = callee.type === 'Identifier' ? callee.name : null;
  if (!calleeName) return {};

  if (!warnings) warnings = [];
  if (!constBindings) constBindings = {};
  const args = callNode.arguments;
  const line = lineOf(callNode);

  // Helper: resolve a string from a literal or a const/enum member expression
  function resolveString(node) {
    const lit = extractString(node);
    if (lit !== null) return lit;
    const resolved = resolveConstMemberExpression(node, constBindings, filePath, warnings);
    return typeof resolved === 'string' ? resolved : null;
  }

  // --- Special-shape matchers ---

  // 0-arg: isDisabled
  if (calleeName === 'isDisabled') {
    if (args.length > 0) {
      warnings.push({
        message: `'isDisabled' accepts zero arguments at ${filePath}:${line}`,
        filePath,
        line,
      });
    }
    return { isDisabled: true };
  }

  // Numeric-arg: isNthElement
  if (calleeName === 'isNthElement') {
    const n = extractNumber(args[0]);
    if (n === null || !Number.isInteger(n) || n < 1) {
      warnings.push({
        message: `'isNthElement' requires a positive integer argument at ${filePath}:${line}`,
        filePath,
        line,
      });
      return {};
    }
    return { isNthElement: n };
  }

  // 2-arg string: dataAttr
  if (calleeName === 'dataAttr') {
    const name = resolveString(args[0]);
    const val = resolveString(args[1]);
    if (name === null || val === null) {
      warnings.push({
        message: `'dataAttr' requires two string arguments at ${filePath}:${line}`,
        filePath,
        line,
      });
      return {};
    }
    if (name.startsWith('data-')) {
      warnings.push({
        message: `'dataAttr' name should be the suffix only (e.g., 'testid' not 'data-testid') at ${filePath}:${line}`,
        filePath,
        line,
      });
    }
    return { dataAttr: { name: name, value: val } };
  }

  // 2-arg string: closestLabelIs
  if (calleeName === 'closestLabelIs') {
    const tag = resolveString(args[0]);
    const text = resolveString(args[1]);
    if (tag === null || text === null) {
      warnings.push({
        message: `'closestLabelIs' requires two string arguments at ${filePath}:${line}`,
        filePath,
        line,
      });
      return {};
    }
    return { closestLabel: { tag: tag, text: text } };
  }

  // --- Standard 1-arg string matchers ---
  const arg = resolveString(args[0]);
  if (arg === null) return {};

  const matcherMap = {
    innerTextIs: 'textIs',
    innerTextContains: 'textContains',
    classIncludes: 'classIncludes',
    placeholderIs: 'placeholder',
    nameIs: 'name',
    typeIs: 'type',
    idIs: 'id',
    // New single-arg matchers
    valueIs: 'value',
    ariaLabel: 'ariaLabel',
    roleIs: 'role',
    titleIs: 'title',
    hrefContains: 'hrefContains',
  };

  const key = matcherMap[calleeName];
  if (!key) return {};
  return { [key]: arg };
}

/**
 * Extract an ElementDef from a VariableDeclarator node matching the pattern:
 *   const X = is.TAG.where(matcher).as('Label')
 *   const X = is.TAG.childOf(parent).where(matcher).as('Label')
 *   const X = is.TAG.navigate(path).as('Label')
 *   const X = is.TAG.as('Label')
 *
 * Walks the method chain from top to bottom: .as() → .where() → .childOf() → .navigate() → is.TAG
 *
 * @param {object} node - VariableDeclarator AST node
 * @param {string} filePath - current file path for error reporting
 * @param {Array} [warnings] - mutable warnings array for matcher extraction diagnostics
 * @param {object} [constBindings] - const/enum bindings map for resolving member expressions
 * @returns {{ element: object|null, error: object|null }}
 */
function extractElement(node, filePath, warnings, constBindings) {
  if (node.type !== 'VariableDeclarator') return { element: null, error: null };
  if (!node.init || node.init.type !== 'CallExpression') return { element: null, error: null };
  if (!warnings) warnings = [];

  let current = node.init;
  let label = null;
  let matchers = {};
  let childOf = null;
  let navigate = null;
  let tag = null;
  let whereCount = 0;

  // Step 1: Check for .as('Label') at the top
  if (!isMethodCall(current, 'as')) return { element: null, error: null };

  // Before validating the .as() argument, peek to see if this is an XPath pattern.
  // If the base is Element(...) or is.ELEMENT(...) anywhere in the chain, defer to extractXPathElement.
  var peekNode = current.callee.object;
  while (peekNode && peekNode.type === 'CallExpression') {
    var peekCallee = peekNode.callee;
    var isXPathPattern = (peekCallee && peekCallee.type === 'Identifier' && peekCallee.name === 'Element') ||
      (peekCallee && peekCallee.type === 'MemberExpression' &&
        peekCallee.object && peekCallee.object.type === 'Identifier' && peekCallee.object.name === 'is' &&
        peekCallee.property && peekCallee.property.type === 'Identifier' && peekCallee.property.name === 'ELEMENT');
    if (isXPathPattern) return { element: null, error: null };
    // Walk further down the chain
    if (peekCallee && peekCallee.type === 'MemberExpression' && peekCallee.object) {
      peekNode = peekCallee.object;
    } else {
      break;
    }
  }

  const asArg = current.arguments[0];
  label = extractString(asArg);
  if (label === null) {
    // .as() called without a string argument
    return {
      element: null,
      error: {
        message: `Element at ${filePath}:${lineOf(current)} missing label in .as()`,
        filePath,
        line: lineOf(current),
      },
    };
  }

  current = current.callee.object;

  // Step 2: Walk .where() and .childOf() calls (may appear in any order, multiple times)
  while (current && current.type === 'CallExpression' && current.callee && current.callee.type === 'MemberExpression') {
    const methodName = current.callee.property && current.callee.property.type === 'Identifier'
      ? current.callee.property.name
      : null;

    if (methodName === 'where') {
      whereCount++;
      if (whereCount > 1) {
        return {
          element: null,
          error: {
            message: `Multiple .where() calls at ${filePath}:${lineOf(current)} — use a single .where() with all conditions`,
            filePath,
            line: lineOf(current),
          },
        };
      }
      const arg = current.arguments[0];
      if (arg && arg.type === 'CallExpression') {
        matchers = extractMatcherCall(arg, warnings, filePath, constBindings);
      }
      current = current.callee.object;
    } else if (methodName === 'childOf') {
      const parentArg = current.arguments[0];
      if (parentArg && parentArg.type === 'Identifier') {
        childOf = parentArg.name;
      }
      current = current.callee.object;
    } else if (methodName === 'navigate') {
      const navArg = current.arguments[0];
      const navStr = extractString(navArg);
      if (navStr !== null) {
        navigate = navStr;
      }
      current = current.callee.object;
    } else {
      // Unknown method in the chain — not a recognized element builder pattern
      break;
    }
  }

  // Step 3: Check for is.TAG at the base
  if (
    current &&
    current.type === 'MemberExpression' &&
    current.object &&
    current.object.type === 'Identifier' &&
    current.object.name === 'is' &&
    current.property &&
    current.property.type === 'Identifier'
  ) {
    const propName = current.property.name;
    // Must be uppercase (HTML tag name convention in DSL)
    if (propName[0] === propName[0].toUpperCase() && propName[0] !== propName[0].toLowerCase()) {
      // ELEMENT is reserved for the XPath form — handled separately
      if (propName === 'ELEMENT') return { element: null, error: null };
      tag = propName.toLowerCase();
    }
  }

  if (!tag) return { element: null, error: null };

  const variableName = node.id && node.id.type === 'Identifier' ? node.id.name : null;
  if (!variableName) return { element: null, error: null };

  const element = {
    variableName,
    tag,
    label,
    where: matchers,
    line: lineOf(node),
  };

  if (childOf) {
    element.childOf = childOf;
  }

  if (navigate) {
    element.navigate = navigate;
  }

  return { element, error: null };
}

/**
 * Extract an XPath ElementDef from a VariableDeclarator node matching either:
 *   const X = Element(xpath).as('Label')
 *   const X = is.ELEMENT(xpath).as('Label')
 *
 * Sets tag to '*', where to {}, and populates the xpath field.
 *
 * @param {object} node - VariableDeclarator AST node
 * @param {string} filePath - current file path for error reporting
 * @returns {{ element: object|null, error: object|null }}
 */
function extractXPathElement(node, filePath) {
  if (node.type !== 'VariableDeclarator') return { element: null, error: null };
  if (!node.init || node.init.type !== 'CallExpression') return { element: null, error: null };

  let current = node.init;
  let label = null;
  let xpath = null;
  let childOf = null;
  let navigate = null;

  // Step 1: Check for .as('Label') at the top
  if (!isMethodCall(current, 'as')) return { element: null, error: null };

  // Extract .as() label
  const asArg = current.arguments[0];
  label = extractString(asArg);

  // Walk down the chain to find the base Element()/is.ELEMENT() call
  // handling .childOf() and .navigate() along the way
  current = current.callee.object;

  while (current && current.type === 'CallExpression') {
    const callee = current.callee;

    // Check if this is a method call (.childOf, .navigate, .where)
    if (callee && callee.type === 'MemberExpression' && callee.property) {
      const methodName = callee.property.name || (callee.property.value);

      if (methodName === 'childOf') {
        const childOfArg = current.arguments[0];
        if (childOfArg) {
          childOf = extractString(childOfArg) || (childOfArg.type === 'Identifier' ? childOfArg.name : null);
        }
        current = callee.object;
        continue;
      }

      if (methodName === 'navigate') {
        const navArg = current.arguments[0];
        if (navArg) {
          navigate = extractString(navArg);
        }
        current = callee.object;
        continue;
      }

      if (methodName === 'where') {
        // Skip .where() — XPath elements may have it for additional filtering
        current = callee.object;
        continue;
      }
    }

    // Check if current is Element(xpath) or is.ELEMENT(xpath)
    const baseCallee = current.callee;
    const isElementCall = baseCallee && baseCallee.type === 'Identifier' && baseCallee.name === 'Element';
    const isIsElementCall = baseCallee && baseCallee.type === 'MemberExpression' &&
      baseCallee.object && baseCallee.object.type === 'Identifier' && baseCallee.object.name === 'is' &&
      baseCallee.property && baseCallee.property.type === 'Identifier' && baseCallee.property.name === 'ELEMENT';

    if (isElementCall || isIsElementCall) {
      // Found the base — extract xpath argument
      const xpathArg = current.arguments[0];
      xpath = extractString(xpathArg);
      break;
    }

    // Not a recognized pattern
    return { element: null, error: null };
  }

  if (!xpath) {
    // Didn't find a valid Element()/is.ELEMENT() base
    if (label !== null) {
      // It had .as() but no valid xpath base — might be a different pattern
      return { element: null, error: null };
    }
    return { element: null, error: null };
  }

  if (label === null) {
    return {
      element: null,
      error: {
        message: `XPath element at ${filePath}:${lineOf(node)} missing label — call .as('Label') to name it`,
        filePath,
        line: lineOf(node),
      },
    };
  }

  const variableName = node.id && node.id.type === 'Identifier' ? node.id.name : null;
  if (!variableName) return { element: null, error: null };

  var element = {
    variableName,
    tag: '*',
    label,
    where: {},
    xpath,
    line: lineOf(node),
  };

  if (childOf) {
    element.childOf = childOf;
  }

  if (navigate) {
    element.navigate = navigate;
  }

  return { element, error: null };
}

/**
 * Check for XPath element patterns used WITHOUT .as('Label') — emit helpful error.
 * Detects: Element(xpath) or is.ELEMENT(xpath) used as a bare expression or assignment
 * without the .as() chain.
 *
 * @param {object} node - VariableDeclarator AST node
 * @param {string} filePath - current file path for error reporting
 * @returns {{ error: object|null }}
 */
function checkBareXPathElement(node, filePath) {
  if (node.type !== 'VariableDeclarator') return { error: null };
  if (!node.init || node.init.type !== 'CallExpression') return { error: null };

  const current = node.init;
  const callee = current.callee;

  const isElementCall = callee && callee.type === 'Identifier' && callee.name === 'Element';
  const isIsElementCall = callee && callee.type === 'MemberExpression' &&
    callee.object && callee.object.type === 'Identifier' && callee.object.name === 'is' &&
    callee.property && callee.property.type === 'Identifier' && callee.property.name === 'ELEMENT';

  if (!isElementCall && !isIsElementCall) return { error: null };

  // This is Element(xpath) or is.ELEMENT(xpath) without .as()
  return {
    error: {
      message: `XPath element at ${filePath}:${lineOf(current)} missing label — call .as('Label') to name it`,
      filePath,
      line: lineOf(current),
    },
  };
}

// ---------------------------------------------------------------------------
// Task/Test declaration extraction
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Step extraction — parses action calls in Task/Test function bodies
// ---------------------------------------------------------------------------

/**
 * Extract a template string value from a TemplateLiteral that may contain expressions.
 * Converts `${paramName}` to `{{paramName}}` format used in spec.json.
 *
 * @param {object} node - TemplateLiteral AST node
 * @returns {string|null}
 */
function extractTemplateValue(node) {
  if (!node || node.type !== 'TemplateLiteral') return null;

  let result = '';
  for (let i = 0; i < node.quasis.length; i++) {
    result += node.quasis[i].value.cooked;
    if (i < node.expressions.length) {
      const expr = node.expressions[i];
      if (expr.type === 'Identifier') {
        result += '{{' + expr.name + '}}';
      } else {
        // Unsupported expression type in template — skip gracefully
        result += '{{?}}';
      }
    }
  }
  return result;
}

/**
 * Walk a (possibly nested) member-access chain and, if its root object
 * identifier is a tracked data variable, return the root variable name and the
 * ordered property path from the outermost-left property to the leaf.
 *
 * Supports both dot access (`obj.task.type`) and string-literal computed access
 * (`obj["task"]["type"]`). The returned `path` has length >= 1.
 *
 * Examples:
 *   user.name            → { rootVar: 'user', path: ['name'] }
 *   user.task.type       → { rootVar: 'user', path: ['task', 'type'] }
 *   user["task"]["type"] → { rootVar: 'user', path: ['task', 'type'] }
 *
 * Returns null if `node` is not a member-access chain rooted at a tracked data
 * variable (i.e. `dataVars.has(rootName)` is false), or if any segment is not a
 * resolvable (dot or string-literal computed) property name.
 *
 * @param {object} node - AST node (expected MemberExpression)
 * @param {Map<string, { dataName: string, template: object|null }>} dataVars
 * @returns {{ rootVar: string, path: string[] }|null}
 */
function extractDataMemberPath(node, dataVars) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!dataVars) return null;

  var path = [];
  var current = node;

  // Walk from the leaf inward, collecting each property name.
  while (current && current.type === 'MemberExpression') {
    var segment = null;
    if (!current.computed && current.property && current.property.type === 'Identifier') {
      segment = current.property.name;
    } else if (
      current.computed && current.property && current.property.type === 'Literal' &&
      typeof current.property.value === 'string'
    ) {
      segment = current.property.value;
    } else {
      // Unsupported property form (e.g. computed numeric/dynamic index).
      return null;
    }
    path.unshift(segment);
    current = current.object;
  }

  // After unwinding the chain, `current` must be the root object identifier.
  if (!current || current.type !== 'Identifier') return null;
  if (!dataVars.has(current.name)) return null;
  if (path.length < 1) return null;

  return { rootVar: current.name, path: path };
}

/**
 * Warn-only validation of a data member path against its Data_Template.
 *
 * Walks `entry.template` segment by segment along `path`. A segment is "missing"
 * when, at any point, the current template node is not an object that owns the
 * next segment key. This explicitly includes descending INTO a leaf: a static
 * literal leaf (string/number/boolean) or a `Fake.*` node
 * (`{ type: 'fake', method, options }`) is a terminal value — any attempt to
 * continue past it (e.g. `user.name.first` where `name` is `Fake.firstName()`)
 * is an unknown path.
 *
 * On a missing segment, pushes exactly ONE warning using the existing shape
 * `{ message, filePath, line }`, naming the unknown dotted path, the Data_Name,
 * and `file:line`. It NEVER throws and NEVER suppresses the token — the caller
 * still emits the `{{data...}}` token regardless of warnings.
 *
 * Validation is skipped entirely when `entry.template` is null/undefined (an
 * imported `.data` var with no local shape to check against).
 *
 * A path that terminates exactly AT a static literal or AT a `Fake.*` node is
 * VALID (no warning). Only a missing intermediate key, a path continuing past a
 * literal/Fake leaf, or an absent final key warns.
 *
 * @param {{ dataName: string, template: object|null }} entry - dataVars entry
 * @param {string[]} path - ordered property path (length >= 1)
 * @param {string} filePath - current file path for the warning message
 * @param {number} line - 1-based source line of the reference
 * @param {Array} warnings - mutable warnings array
 * @returns {void}
 */
function validateDataPath(entry, path, filePath, line, warnings) {
  if (!entry) return;
  var template = entry.template;
  // Imported var with no local template — nothing to validate against.
  if (template === null || template === undefined) return;
  if (!path || path.length < 1) return;

  var current = template;
  for (var i = 0; i < path.length; i++) {
    var segment = path[i];

    // To descend to the next segment, `current` must be a plain object that
    // owns `segment`. A `Fake.*` node is a terminal leaf (even though it is an
    // object), so descending into it is an unknown path. A static literal leaf
    // (string/number/boolean) is likewise terminal.
    var isPlainObject =
      current !== null &&
      typeof current === 'object' &&
      !(current.type === 'fake') &&
      current.type !== 'dateHelper';

    if (!isPlainObject || !Object.prototype.hasOwnProperty.call(current, segment)) {
      warnings.push({
        message:
          'Unknown data path "' + entry.dataName + '.' + path.join('.') + '" ' +
          'on Data "' + entry.dataName + '" at ' + filePath + ':' + line,
        filePath: filePath,
        line: line,
      });
      return;
    }

    current = current[segment];
  }
}

/**
 * Extract a string or template value from an AST node.
 * Handles plain strings, simple template literals (no expressions),
 * and template literals with identifier expressions (→ {{param}} format).
 *
 * @param {object} node - AST node
 * @returns {string|null}
 */
function extractStringOrTemplate(node, dataVars, constBindings, filePath, warnings) {
  if (!node) return null;
  const plain = extractString(node);
  if (plain !== null) return plain;
  if (node.type === 'TemplateLiteral') return extractTemplateValue(node);
  // Handle variable references (e.g., destructured params) → template placeholder
  if (node.type === 'Identifier') return '{{' + node.name + '}}';
  // Data template variable reference (possibly nested): user.task.type →
  // {{data.<Data_Name>.task.type}}. Checked before the single-level member
  // handling so nested chains rooted at a data var resolve to a data token.
  if (node.type === 'MemberExpression') {
    var dm = extractDataMemberPath(node, dataVars);
    if (dm) {
      var entry = dataVars.get(dm.rootVar);
      // Warn-only path validation; the token is still emitted regardless.
      if (warnings) {
        validateDataPath(entry, dm.path, filePath, lineOf(node), warnings);
      }
      return '{{data.' + entry.dataName + '.' + dm.path.join('.') + '}}';
    }
  }
  // Handle params.X member access → {{X}} template placeholder
  // And const/enum bindings → resolved literal
  if (
    node.type === 'MemberExpression' &&
    node.object && node.object.type === 'Identifier' &&
    node.property && node.property.type === 'Identifier'
  ) {
    // Context value reference: ctx.greeting → {{ctx.greeting}}
    if (node.object.name === 'ctx') {
      return '{{ctx.' + node.property.name + '}}';
    }
    // Resolve const/enum member expressions (e.g., TechSkill.TypeScript → "TypeScript")
    if (constBindings && node.object.name in constBindings) {
      const resolved = constBindings[node.object.name][node.property.name];
      if (resolved !== null && resolved !== undefined) {
        return String(resolved);
      }
    }
    return '{{' + node.property.name + '}}';
  }
  return null;
}

/**
 * Extract a step descriptor from a single expression node.
 * Handles all 12 DSL actions and task invocation patterns.
 *
 * Patterns:
 *   Click(element)                 → { action: "click", target: "varName" }
 *   Type(value).in(element)        → { action: "type", target: "varName", value: "..." }
 *   TypePassword(value).in(el)     → { action: "typePassword", target: "varName", value: "..." }
 *   Select(value).in(element)      → { action: "select", target: "varName", value: "..." }
 *   AssertExists(element)          → { action: "assertExists", target: "varName" }
 *   AssertNotExists(element)       → { action: "assertNotExists", target: "varName" }
 *   AssertHasText(element, text)   → { action: "assertHasText", target: "varName", value: "..." }
 *   Navigate(url)                  → { action: "navigate", url: "..." }
 *   Wait(ms)                       → { action: "wait", ms: N }
 *   WaitFor(element)               → { action: "waitFor", target: "varName", gone: false }
 *   WaitForGone(element)           → { action: "waitFor", target: "varName", gone: true }
 *   Manual(description)            → { action: "manual", description: "..." }
 *   taskName(params)               → { action: "task", name: "taskName", params: {...} }
 *   PageName.taskName(params)      → { action: "task", name: "PageName__taskName", params: {...} }
 *
 * @param {object} exprNode - expression AST node (typically CallExpression or MemberExpression call)
 * @param {string} filePath - current file path for error reporting
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @returns {object|null} step descriptor or null if unrecognized
 */

// ---------------------------------------------------------------------------
// Date helper and runtime template extraction
// ---------------------------------------------------------------------------

/**
 * Known day-offset helper names and their offsets (in days).
 */
const DAY_OFFSET_HELPERS = {
  today: 0,
  tomorrow: 1,
  yesterday: -1,
  nextWeek: 7,
  lastWeek: -7,
  nextMonth: 30,
  lastMonth: -30,
};

/**
 * Known month-boundary helper names and their boundary type.
 */
const MONTH_BOUNDARY_HELPERS = {
  firstDateOfMonth: 'first',
  lastDateOfMonth: 'last',
};

/**
 * Extract a date helper call descriptor from a CallExpression AST node.
 * Returns a descriptor object if the node is a recognized date helper call,
 * or null if it's not a date helper.
 *
 * @param {object} node - CallExpression AST node
 * @param {string} filePath - source file path for warnings
 * @param {Array} warnings - mutable warnings array
 * @returns {object|null} date helper descriptor or null
 */
function extractDateHelperCall(node, filePath, warnings) {
  if (!node || node.type !== 'CallExpression') return null;
  if (!node.callee || node.callee.type !== 'Identifier') return null;

  const name = node.callee.name;
  const args = node.arguments || [];
  const line = lineOf(node);

  // Day-offset helpers: today(), tomorrow(), yesterday(), nextWeek(), lastWeek(), nextMonth(), lastMonth()
  if (name in DAY_OFFSET_HELPERS) {
    const descriptor = {
      type: 'dateHelper',
      kind: 'dayOffset',
      offset: DAY_OFFSET_HELPERS[name],
    };

    if (args.length > 1) {
      warnings.push({
        message: `'${name}' accepts at most 1 argument at ${filePath}:${line}`,
        filePath,
        line,
      });
    }

    if (args.length >= 1) {
      const formatArg = args[0];
      if (formatArg.type === 'Literal' && typeof formatArg.value === 'string') {
        descriptor.format = formatArg.value;
      } else if (formatArg.type === 'TemplateLiteral' && formatArg.expressions.length === 0) {
        // Simple backtick string with no expressions
        descriptor.format = formatArg.quasis[0].value.cooked;
      } else {
        warnings.push({
          message: `Date helper '${name}' format argument must be a string at ${filePath}:${line}`,
          filePath,
          line,
        });
      }
    }

    return descriptor;
  }

  // Month-boundary helpers: firstDateOfMonth(offset, format?), lastDateOfMonth(offset, format?)
  if (name in MONTH_BOUNDARY_HELPERS) {
    const descriptor = {
      type: 'dateHelper',
      kind: 'monthBoundary',
      boundary: MONTH_BOUNDARY_HELPERS[name],
      monthOffset: 0,
    };

    if (args.length > 2) {
      warnings.push({
        message: `'${name}' accepts at most 2 arguments at ${filePath}:${line}`,
        filePath,
        line,
      });
    }

    if (args.length === 0) {
      warnings.push({
        message: `'${name}' requires an integer offset argument at ${filePath}:${line}`,
        filePath,
        line,
      });
    } else {
      const offsetArg = args[0];
      if (offsetArg.type === 'Literal' && typeof offsetArg.value === 'number' && Number.isInteger(offsetArg.value)) {
        descriptor.monthOffset = offsetArg.value;
      } else if (offsetArg.type === 'UnaryExpression' && offsetArg.operator === '-' &&
                 offsetArg.argument && offsetArg.argument.type === 'Literal' &&
                 typeof offsetArg.argument.value === 'number' && Number.isInteger(offsetArg.argument.value)) {
        descriptor.monthOffset = -offsetArg.argument.value;
      } else {
        warnings.push({
          message: `'${name}' first argument must be an integer at ${filePath}:${line}`,
          filePath,
          line,
        });
      }
    }

    if (args.length >= 2) {
      const formatArg = args[1];
      if (formatArg.type === 'Literal' && typeof formatArg.value === 'string') {
        descriptor.format = formatArg.value;
      } else if (formatArg.type === 'TemplateLiteral' && formatArg.expressions.length === 0) {
        descriptor.format = formatArg.quasis[0].value.cooked;
      } else {
        warnings.push({
          message: `Date helper '${name}' format argument must be a string at ${filePath}:${line}`,
          filePath,
          line,
        });
      }
    }

    return descriptor;
  }

  return null;
}

/**
 * Extract a runtime template descriptor from a TemplateLiteral AST node
 * that has one or more expressions. Builds a `parts` array that interleaves
 * static string segments with expression descriptors.
 *
 * @param {object} node - TemplateLiteral AST node
 * @param {string} filePath - source file path for warnings
 * @param {Array} warnings - mutable warnings array
 * @returns {object} runtime template descriptor
 */
function extractRuntimeTemplate(node, filePath, warnings) {
  const parts = [];

  for (let i = 0; i < node.quasis.length; i++) {
    // Add the static string segment
    parts.push(node.quasis[i].value.cooked);

    if (i < node.expressions.length) {
      const expr = node.expressions[i];

      if (expr.type === 'Identifier') {
        // Parameter reference: ${username}
        parts.push({ type: 'param', name: expr.name });
      } else if (expr.type === 'CallExpression' && expr.callee && expr.callee.type === 'Identifier') {
        // Possible date helper call: ${tomorrow()}
        const dateDescriptor = extractDateHelperCall(expr, filePath, warnings);
        if (dateDescriptor) {
          parts.push(dateDescriptor);
        } else {
          // Unrecognized function call in template
          warnings.push({
            message: `Unknown function '${expr.callee.name}' in value position at ${filePath}:${lineOf(expr)}`,
            filePath,
            line: lineOf(expr),
          });
          parts.push({ type: 'param', name: expr.callee.name + '()' });
        }
      } else if (expr.type === 'BinaryExpression' && ['+', '-', '*', '/'].includes(expr.operator)) {
        // Arithmetic expression: ${count + 1}
        parts.push({ type: 'expression', source: reconstructSource(expr) });
      } else {
        // Unsupported expression type
        warnings.push({
          message: `Unsupported expression type in template at ${filePath}:${lineOf(expr)}`,
          filePath,
          line: lineOf(expr),
        });
        parts.push({ type: 'param', name: reconstructSource(expr) });
      }
    }
  }

  return { type: 'runtimeTemplate', parts };
}

/**
 * Reconstruct source text from a simple expression AST node.
 * Handles identifiers, literals, binary expressions, and unary expressions.
 *
 * @param {object} node - AST expression node
 * @returns {string} reconstructed source text
 */
function reconstructSource(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.raw || node.value);
  if (node.type === 'UnaryExpression') {
    return node.operator + reconstructSource(node.argument);
  }
  if (node.type === 'BinaryExpression') {
    return reconstructSource(node.left) + ' ' + node.operator + ' ' + reconstructSource(node.right);
  }
  if (node.type === 'MemberExpression') {
    // Bracket access with a string-literal key → obj['key'];
    // dot access (or non-literal keys) → obj.key.
    if (node.computed) {
      if (node.property && node.property.type === 'Literal') {
        return reconstructSource(node.object) + '[' + String(node.property.raw != null ? node.property.raw : JSON.stringify(node.property.value)) + ']';
      }
      return reconstructSource(node.object) + '[' + reconstructSource(node.property) + ']';
    }
    return reconstructSource(node.object) + '.' + reconstructSource(node.property);
  }
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier') {
    const args = (node.arguments || []).map(a => reconstructSource(a)).join(', ');
    return node.callee.name + '(' + args + ')';
  }
  return '?';
}

/**
 * Extract a value expression from an AST node in a DSL value position.
 * Handles: string literals, template literals (with/without expressions),
 * date helper calls, identifier references, and const member expressions.
 *
 * Returns either a plain string (for string literals and zero-expression templates),
 * a descriptor object (for date helpers and runtime templates), or null.
 *
 * @param {object} node - AST node
 * @param {string} filePath - source file path for warnings
 * @param {Array} warnings - mutable warnings array
 * @param {object} [constBindings] - const object bindings map for member expression resolution
 * @returns {string|object|null} plain string, descriptor object, or null
 */
function extractValueExpression(node, filePath, warnings, constBindings, dataVars) {
  if (!node) return null;

  // Plain string literal
  const plain = extractString(node);
  if (plain !== null) return plain;

  // Template literal
  if (node.type === 'TemplateLiteral') {
    // Zero expressions → plain string
    if (node.expressions.length === 0) {
      return node.quasis[0].value.cooked;
    }
    // One or more expressions → runtime template descriptor
    return extractRuntimeTemplate(node, filePath, warnings);
  }

  // Date helper call expression
  if (node.type === 'CallExpression') {
    const dateDescriptor = extractDateHelperCall(node, filePath, warnings);
    if (dateDescriptor) return dateDescriptor;

    // Unrecognized function call in value position
    if (node.callee && node.callee.type === 'Identifier') {
      warnings.push({
        message: `Unknown function '${node.callee.name}' in value position at ${filePath}:${lineOf(node)}`,
        filePath,
        line: lineOf(node),
      });
    }
    return null;
  }

  // Identifier reference (e.g., destructured param variable)
  if (node.type === 'Identifier') return '{{' + node.name + '}}';

  // Data template variable reference (possibly nested): user.name →
  // {{data.<Data_Name>.name}}, user.task.type → {{data.<Data_Name>.task.type}}.
  // Checked before the namespaced-enum branch so a nested chain rooted at a data
  // var resolves to a data token rather than being swallowed by the enum branch.
  // Roots that are data vars are disjoint from ctx and constBindings namespaces,
  // so this preserves the ctx → data → constBindings → param ordering.
  if (node.type === 'MemberExpression') {
    var dm = extractDataMemberPath(node, dataVars);
    if (dm) {
      var entry = dataVars.get(dm.rootVar);
      // Warn-only path validation; the token is still emitted regardless.
      if (warnings) {
        validateDataPath(entry, dm.path, filePath, lineOf(node), warnings);
      }
      return '{{data.' + entry.dataName + '.' + dm.path.join('.') + '}}';
    }
  }

  // Three-level MemberExpression: Namespace.Enum.KEY (e.g. a POM that re-exports
  // an enum: NewTaskPage.TaskTypes.AUTHORIZATION_REQUEST). The object is itself
  // a MemberExpression (Namespace.Enum); resolve via the nested namespace stored
  // in constBindings[Namespace][Enum][KEY].
  if (
    node.type === 'MemberExpression' &&
    node.object && node.object.type === 'MemberExpression' &&
    node.object.object && node.object.object.type === 'Identifier' &&
    node.object.property && node.object.property.type === 'Identifier'
  ) {
    const nsName = node.object.object.name;    // NewTaskPage
    const enumName = node.object.property.name; // TaskTypes
    // Member key: dot access (.KEY) or computed string-literal (["KEY"]).
    let memberKey = null;
    if (!node.computed && node.property && node.property.type === 'Identifier') {
      memberKey = node.property.name;
    } else if (node.computed && node.property && node.property.type === 'Literal' &&
               typeof node.property.value === 'string') {
      memberKey = node.property.value;
    }
    if (
      memberKey !== null && constBindings &&
      constBindings[nsName] && typeof constBindings[nsName] === 'object' &&
      constBindings[nsName][enumName] && typeof constBindings[nsName][enumName] === 'object' &&
      Object.prototype.hasOwnProperty.call(constBindings[nsName][enumName], memberKey)
    ) {
      return String(constBindings[nsName][enumName][memberKey]);
    }
    // Not a resolvable namespaced enum reference — fall through to null.
    return null;
  }  // MemberExpression: check for ctx FIRST, then data template vars, then const object resolution, then fall back to param reference
  if (
    node.type === 'MemberExpression' &&
    node.object && node.object.type === 'Identifier' &&
    node.property && node.property.type === 'Identifier'
  ) {
    // Context value reference: ctx.greeting → {{ctx.greeting}}
    if (node.object.name === 'ctx') {
      return '{{ctx.' + node.property.name + '}}';
    }
    // (Data template variable references — including nested chains — are handled
    // earlier via extractDataMemberPath, before the namespaced-enum branch.)
    // Try const object resolution if constBindings provided
    if (constBindings && node.object.name in constBindings) {
      const resolved = resolveConstMemberExpression(node, constBindings, filePath, warnings);
      if (resolved !== null) {
        return String(resolved);
      }
      // If resolution returned null, it already pushed a warning — fall through
      return null;
    }
    // Not a const binding — treat as param reference (e.g., params.email → {{email}})
    return '{{' + node.property.name + '}}';
  }

  return null;
}

/**
 * Extract an element reference from an AST node.
 * Handles two patterns:
 *   - Bare identifier: `submitButton` → "submitButton" (resolved later by POM extractor)
 *   - Member expression: `Login.submitButton` → "Login__submitButton" (cross-file reference)
 *
 * @param {object} node - AST node (Identifier or MemberExpression)
 * @returns {string|null} element reference string, or null if not a valid pattern
 */
function extractElementRef(node) {
  if (!node) return null;
  if (node.type === 'Identifier') {
    return node.name;
  }
  if (
    node.type === 'MemberExpression' &&
    node.object && node.object.type === 'Identifier' &&
    node.property && node.property.type === 'Identifier'
  ) {
    return node.object.name + '__' + node.property.name;
  }
  // Three-level (or deeper) dot chain, e.g.
  // a <POM>.<ComponentInstance>.<locator> reference. The chain is flattened to
  // a `__`-joined raw ref ("A__B__C"); the namespacing pass in bin/tomation.js
  // resolves the POM alias + component instance into the real per-instance key
  // (Component__<comp>__<instance>__<locator>). Only plain (non-computed)
  // Identifier properties are accepted; a computed/dynamic segment yields null.
  if (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.property && node.property.type === 'Identifier' &&
    node.object && node.object.type === 'MemberExpression'
  ) {
    var innerRef = extractElementRef(node.object);
    if (innerRef === null) return null;
    return innerRef + '__' + node.property.name;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Table cell accessor extraction
// Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 3.1, 3.2, 3.3, 3.4, 3.6, 5.1, 5.2, 5.3, 5.4
// ---------------------------------------------------------------------------

/**
 * Validate a resolved numeric cell index (a positive integer). Pushes a warning
 * on invalid values but never throws — the accessor is still emitted best-effort.
 *
 * @param {number} value - resolved index value
 * @param {string} kind - 'row' or 'column' (drives the message wording)
 * @param {object} node - AST node for line reporting
 * @param {Array} warnings - mutable warnings array
 * @param {string} filePath - current file path for error reporting
 * @returns {boolean} true when valid, false otherwise
 */
function validateCellIndex(value, kind, node, warnings, filePath) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return true;
  }
  var line = lineOf(node);
  var label = kind === 'column' ? 'column' : 'row';
  warnings.push({
    message: 'Invalid table cell ' + label + ' "' + value + '": must be a positive integer',
    filePath: filePath,
    line: line,
  });
  return false;
}

/**
 * Normalize a single cell selector argument to the object form { tag?, index }.
 *
 * Handles:
 *   - numeric literal `n`                → { index: n }
 *   - string literal 'first'/'last'      → { index: 'first' | 'last' }
 *   - const-member expression (Obj.Prop) → { index: <resolved value> } (+ columnName when column)
 *   - object expression { tag?, index }  → { tag?, index: <resolved index> }
 *
 * The `index` of the object form is resolved by the same rules (number, symbolic,
 * or const-member). `columnName` is captured only for the column argument's
 * named-const form (never for rows, never for the object form).
 *
 * @param {object} argNode - AST node for the selector argument
 * @param {object} constBindings - const/enum bindings map
 * @param {Array} warnings - mutable warnings array
 * @param {string} filePath - current file path for error reporting
 * @param {boolean} isColumn - true when this is the column argument
 * @returns {{ selector: object|null, columnName?: string }}
 */
function normalizeCellSelector(argNode, constBindings, warnings, filePath, isColumn) {
  if (!argNode) return { selector: null };
  if (!warnings) warnings = [];
  if (!constBindings) constBindings = {};

  var kind = isColumn ? 'column' : 'row';

  // Numeric literal (or -N via UnaryExpression)
  var num = extractNumber(argNode);
  if (num !== null) {
    validateCellIndex(num, kind, argNode, warnings, filePath);
    return { selector: { index: num } };
  }

  // String literal: 'first' / 'last'
  var str = extractString(argNode);
  if (str !== null) {
    if (str === 'first' || str === 'last') {
      return { selector: { index: str } };
    }
    // Unrecognized string — surface via warning, emit best-effort with the raw value
    warnings.push({
      message: 'Invalid table cell ' + kind + ' "' + str + '": must be a positive integer',
      filePath: filePath,
      line: lineOf(argNode),
    });
    return { selector: { index: str } };
  }

  // const-member expression: Obj.Prop
  if (argNode.type === 'MemberExpression') {
    var resolved = resolveConstMemberExpression(argNode, constBindings, filePath, warnings);
    if (resolved === null) {
      // Unresolvable const member — column-specific message per design
      if (isColumn) {
        var exprText = '';
        if (
          argNode.object && argNode.object.type === 'Identifier' &&
          argNode.property && argNode.property.type === 'Identifier'
        ) {
          exprText = argNode.object.name + '.' + argNode.property.name;
        }
        warnings.push({
          message: 'Cannot resolve column value from "' + exprText + '"',
          filePath: filePath,
          line: lineOf(argNode),
        });
      }
      return { selector: { index: null } };
    }
    validateCellIndex(resolved, kind, argNode, warnings, filePath);
    var result = { selector: { index: resolved } };
    // Capture columnName only for the column's named-const form
    if (isColumn && argNode.property && argNode.property.type === 'Identifier') {
      result.columnName = argNode.property.name;
    }
    return result;
  }

  // Object expression: { tag?, index }
  if (argNode.type === 'ObjectExpression') {
    var selector = {};
    var indexNode = null;
    for (var i = 0; i < argNode.properties.length; i++) {
      var prop = argNode.properties[i];
      if (prop.type !== 'Property') continue;
      var key = prop.key.type === 'Identifier' ? prop.key.name
        : prop.key.type === 'Literal' ? String(prop.key.value)
        : null;
      if (key === 'tag') {
        var tagStr = extractString(prop.value);
        if (tagStr !== null) selector.tag = tagStr;
      } else if (key === 'index') {
        indexNode = prop.value;
      }
    }
    // Resolve index by the same rules (number, symbolic, const-member).
    // The object form never carries a columnName.
    if (indexNode !== null) {
      var idxNum = extractNumber(indexNode);
      if (idxNum !== null) {
        validateCellIndex(idxNum, kind, indexNode, warnings, filePath);
        selector.index = idxNum;
      } else {
        var idxStr = extractString(indexNode);
        if (idxStr !== null && (idxStr === 'first' || idxStr === 'last')) {
          selector.index = idxStr;
        } else if (indexNode.type === 'MemberExpression') {
          var idxResolved = resolveConstMemberExpression(indexNode, constBindings, filePath, warnings);
          if (idxResolved !== null) {
            validateCellIndex(idxResolved, kind, indexNode, warnings, filePath);
            selector.index = idxResolved;
          } else {
            selector.index = null;
          }
        } else if (idxStr !== null) {
          warnings.push({
            message: 'Invalid table cell ' + kind + ' "' + idxStr + '": must be a positive integer',
            filePath: filePath,
            line: lineOf(indexNode),
          });
          selector.index = idxStr;
        } else {
          selector.index = null;
        }
      }
    }
    return { selector: selector };
  }

  return { selector: null };
}

/**
 * Recognize a table cell accessor call used as a step target:
 *   Base.cell(row, column)
 *   Base.firstRow(column)
 *   Base.lastRow(column)
 * where `Base` is an Identifier or a two-level `A.b` MemberExpression.
 *
 * @param {object} node - AST node (expected CallExpression)
 * @param {object} constBindings - const/enum bindings map
 * @param {Array} warnings - mutable warnings array
 * @param {string} filePath - current file path for error reporting
 * @returns {{ baseRef: string, accessor: object }|null}
 */
function extractTableAccessor(node, constBindings, warnings, filePath) {
  if (!node || node.type !== 'CallExpression') return null;
  var callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression') return null;
  if (callee.computed) return null;
  if (!callee.property || callee.property.type !== 'Identifier') return null;

  var method = callee.property.name;
  if (method !== 'cell' && method !== 'firstRow' && method !== 'lastRow') return null;

  // Resolve the base reference via the existing bare/`A.b` logic.
  var baseRef = extractElementRef(callee.object);
  if (baseRef === null) return null;

  if (!warnings) warnings = [];
  if (!constBindings) constBindings = {};

  var args = node.arguments || [];
  var accessor = { type: 'tableCell' };
  var columnArgNode;

  if (method === 'cell') {
    var rowResult = normalizeCellSelector(args[0], constBindings, warnings, filePath, false);
    accessor.row = rowResult.selector || {};
    columnArgNode = args[1];
  } else {
    // firstRow(column) / lastRow(column) → symbolic row selector
    accessor.row = { index: method === 'firstRow' ? 'first' : 'last' };
    columnArgNode = args[0];
  }

  var colResult = normalizeCellSelector(columnArgNode, constBindings, warnings, filePath, true);
  accessor.column = colResult.selector || {};
  if (colResult.columnName !== undefined) {
    accessor.columnName = colResult.columnName;
  }

  return { baseRef: baseRef, accessor: accessor };
}

/**
 * Resolve a step target node into a base reference plus an optional table cell
 * accessor. Reuses the existing bare/`A.b` extraction for backward compatibility:
 * a node with no accessor call returns { target } and no `accessor` field.
 *
 * @param {object} node - AST node for the target argument
 * @param {object} constBindings - const/enum bindings map
 * @param {Array} warnings - mutable warnings array
 * @param {string} filePath - current file path for error reporting
 * @returns {{ target: string|null, accessor?: object }}
 */
function resolveTarget(node, constBindings, warnings, filePath, componentInstances) {
  var accessorResult = extractTableAccessor(node, constBindings, warnings, filePath);
  if (accessorResult) {
    return {
      target: remapComponentInstanceTarget(accessorResult.baseRef, componentInstances),
      accessor: accessorResult.accessor
    };
  }
  return { target: remapComponentInstanceTarget(extractElementRef(node), componentInstances) };
}

/**
 * Rewrite a step target that references a Component_Instance's internal locator
 * directly (e.g. `endDatePicker.DatePickerInput` → raw ref
 * "endDatePicker__DatePickerInput") into the per-instance page-element key the
 * flattener emits: `Component__<componentName>__<instanceName>__<locatorVar>`.
 *
 * This lets a test/task step reference a Component_Instance's exposed element as
 * an ordinary element target (Click/AssertHasText/Type/etc.), not just invoke an
 * action on it. A target whose root segment is NOT a known Component_Instance is
 * returned unchanged, so ordinary POM element targets and cross-file refs are
 * unaffected.
 *
 * @param {string|null} target - raw target ("root__prop" or a plain ref)
 * @param {Map<string, { component: string }>} [componentInstances]
 * @returns {string|null} the remapped target, or the original when not an instance ref
 */
function remapComponentInstanceTarget(target, componentInstances) {
  if (typeof target !== 'string') return target;
  if (!componentInstances || typeof componentInstances.has !== 'function') return target;
  var sep = target.indexOf('__');
  if (sep === -1) return target;
  var rootVar = target.slice(0, sep);
  var prop = target.slice(sep + 2);
  if (!prop) return target;
  if (!componentInstances.has(rootVar)) return target;
  var inst = componentInstances.get(rootVar);
  if (!inst || !inst.component) return target;
  return 'Component__' + inst.component + '__' + rootVar + '__' + prop;
}

/**
 * Extract a plain JS value from an AST expression node, supporting nested
 * ObjectExpression / ArrayExpression / Literal (string/number/boolean/null) forms.
 * Used for AssertRequest query / body criteria which are arbitrary plain objects.
 * Returns undefined for anything that cannot be resolved to a static literal.
 *
 * @param {object} node - AST node
 * @returns {*} resolved literal value, or undefined if not statically resolvable
 */
function extractLiteralValue(node) {
  if (!node) return undefined;

  if (node.type === 'Literal') {
    // Regex literals surface as Literal with a `regex` field — not a plain value.
    if (node.regex) return undefined;
    return node.value;
  }

  // Simple template literal with no expressions → its cooked string
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }

  // Negative numbers: -N
  if (node.type === 'UnaryExpression' && node.operator === '-') {
    const inner = extractLiteralValue(node.argument);
    return typeof inner === 'number' ? -inner : undefined;
  }

  if (node.type === 'ArrayExpression') {
    const arr = [];
    for (const el of node.elements) {
      if (el === null) { arr.push(null); continue; } // elision
      const v = extractLiteralValue(el);
      if (v === undefined) return undefined; // non-static element → whole array unresolvable
      arr.push(v);
    }
    return arr;
  }

  if (node.type === 'ObjectExpression') {
    const obj = {};
    for (const prop of node.properties) {
      if (prop.type !== 'Property') continue;
      const key = prop.key.type === 'Identifier' ? prop.key.name
                 : prop.key.type === 'Literal' ? String(prop.key.value)
                 : null;
      if (key === null) continue;
      const v = extractLiteralValue(prop.value);
      if (v === undefined) continue; // skip non-static entries rather than failing whole object
      obj[key] = v;
    }
    return obj;
  }

  return undefined;
}

/**
 * Extract a RegExp descriptor { source, flags } from a regex Literal AST node.
 * Returns null if the node is not a regex literal.
 *
 * @param {object} node - AST node
 * @returns {{source: string, flags: string}|null}
 */
function extractRegexLiteral(node) {
  if (node && node.type === 'Literal' && node.regex) {
    return { source: node.regex.pattern, flags: node.regex.flags || '' };
  }
  return null;
}

/**
 * Parse a `.status(s)` argument into a status criterion with strict validation.
 *
 * Accepted forms: integer 100-599, `Nxx` class string (N in 1-5), `{ min, max }`
 * inclusive range (integers 100-599, min <= max), or a list of 1-20 integers /
 * `Nxx` strings. Lists produce `{ kind: 'list', items }`.
 *
 * @param {object} node - AST node for the argument
 * @returns {{ value: object }|{ error: string }}
 */
function parseStatusCriterion(node) {
  const isCode = (n) => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;
  const isClass = (s) => typeof s === 'string' && /^[1-5]xx$/i.test(s);

  if (!node) return { error: 'missing value' };

  if (node.type === 'ArrayExpression') {
    const raw = extractLiteralValue(node);
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) {
      return { error: 'list must contain 1 to 20 entries' };
    }
    for (const item of raw) {
      if (!isCode(item) && !isClass(item)) {
        return { error: 'list entry ' + JSON.stringify(item) + ' is not an integer 100-599 or an Nxx pattern' };
      }
    }
    return { value: { kind: 'list', items: raw } };
  }

  if (node.type === 'ObjectExpression') {
    const obj = extractLiteralValue(node);
    if (!obj || !isCode(obj.min) || !isCode(obj.max) || obj.min > obj.max) {
      return { error: 'range must be { min, max } with integers 100-599 and min <= max' };
    }
    return { value: { kind: 'range', min: obj.min, max: obj.max } };
  }

  const str = extractString(node);
  if (str !== null) {
    if (!isClass(str)) return { error: JSON.stringify(str) + ' is not an Nxx pattern' };
    const lo = parseInt(str[0], 10) * 100;
    return { value: { kind: 'range', min: lo, max: lo + 99 } };
  }

  const num = extractNumber(node);
  if (num !== null) {
    if (!isCode(num)) return { error: String(num) + ' is not an integer between 100 and 599' };
    return { value: { kind: 'exact', value: num } };
  }

  return { error: 'unsupported argument form' };
}

/**
 * Reconstruct an `assertThat` step descriptor from an AssertThat(actual).isEqual(expected)
 * call chain in the AST.
 *
 * Returns the step { action: 'assertThat', actual, expected } on success.
 * Returns undefined when exprNode is not an AssertThat chain (falls through to other patterns).
 * Returns null when the chain is recognized but invalid (compile error recorded via warnings).
 *
 * @param {object} exprNode - expression AST node
 * @param {string} filePath - current file path for warnings
 * @param {Array} warnings - mutable warnings array
 * @param {object} constBindings - const bindings (unused, present for consistency)
 * @returns {object|null|undefined}
 */
function extractAssertThatStep(exprNode, filePath, warnings, constBindings) {
  if (!exprNode || exprNode.type !== 'CallExpression') return undefined;
  if (!warnings) warnings = [];

  const line = lineOf(exprNode);
  const fail = (message) => {
    warnings.push({ message: `${message} at ${filePath}:${line}`, filePath, line });
    return null;
  };

  // Check for the missing-.isEqual case: AssertThat(actual) with no chained method.
  // Shape: CallExpression { callee: Identifier { name: 'AssertThat' } }
  if (
    exprNode.callee &&
    exprNode.callee.type === 'Identifier' &&
    exprNode.callee.name === 'AssertThat'
  ) {
    return fail('AssertThat requires .isEqual(expected)');
  }

  // Check for the full chain: AssertThat(actual).isEqual(expected)
  // Shape: CallExpression {
  //   callee: MemberExpression { property: Identifier { name: 'isEqual' }, object: innerCall }
  //   arguments[0]: <expected>
  // }
  if (
    exprNode.callee &&
    exprNode.callee.type === 'MemberExpression' &&
    exprNode.callee.property &&
    exprNode.callee.property.type === 'Identifier' &&
    exprNode.callee.property.name === 'isEqual'
  ) {
    const innerCall = exprNode.callee.object;
    if (
      innerCall &&
      innerCall.type === 'CallExpression' &&
      innerCall.callee &&
      innerCall.callee.type === 'Identifier' &&
      innerCall.callee.name === 'AssertThat'
    ) {
      // Extract actual
      const actualNode = innerCall.arguments && innerCall.arguments[0];
      const actual = actualNode ? extractString(actualNode) : null;
      if (actual === null) {
        return fail('AssertThat actual must be a string');
      }
      if (actual === '') {
        return fail('AssertThat actual must not be empty');
      }

      // Extract expected
      const expectedNode = exprNode.arguments && exprNode.arguments[0];
      const expected = expectedNode ? extractString(expectedNode) : null;
      if (expected === null) {
        return fail('AssertThat expected must be a string');
      }
      if (expected === '') {
        return fail('AssertThat expected must not be empty');
      }

      return { action: 'assertThat', actual, expected };
    }
  }

  return undefined;
}

/**
 * Reconstruct an `apiCall` step descriptor from an ApiCall(...) fluent call chain.
 * Mirrors the DSL builder in packages/dsl/index.js.
 *
 * Recognized chain: ApiCall(url).method(m).headers(obj).jsonBody(obj).rawBody(str)
 *   .status(s).timeout(ms).secret(...names).save(key, jsonPath?).saveStatus(key).inPage()
 *
 * @param {object} exprNode - expression AST node (outermost CallExpression of the chain)
 * @param {string} filePath - current file path for warnings
 * @param {Array} warnings - mutable warnings array (compile errors are pushed here)
 * @param {object} constBindings - const bindings (scalars used to resolve URL templates)
 * @returns {object|null|undefined} the step; null when invalid (error recorded, step not
 *   emitted); undefined when exprNode is not an ApiCall chain
 */
function extractApiCallStep(exprNode, filePath, warnings, constBindings) {
  if (!exprNode || exprNode.type !== 'CallExpression') return undefined;
  if (!warnings) warnings = [];

  const chain = [];
  let current = exprNode;
  while (
    current &&
    current.type === 'CallExpression' &&
    current.callee &&
    current.callee.type === 'MemberExpression' &&
    current.callee.property &&
    current.callee.property.type === 'Identifier'
  ) {
    chain.push({ name: current.callee.property.name, args: current.arguments || [] });
    current = current.callee.object;
  }

  if (
    !current ||
    current.type !== 'CallExpression' ||
    !current.callee ||
    current.callee.type !== 'Identifier' ||
    current.callee.name !== 'ApiCall'
  ) {
    return undefined;
  }

  const line = lineOf(exprNode);
  const fail = (message) => {
    warnings.push({ message: `${message} at ${filePath}:${line}`, filePath, line });
    return null;
  };

  // Chain was collected outer→inner; process in declaration order.
  chain.reverse();

  // --- URL (Req 1.8, 1.10) ---
  const urlArg = current.arguments && current.arguments[0];
  const scalars = (constBindings && constBindings.__scalars) || {};
  const url = urlArg ? resolveStaticUrl(urlArg, scalars) : null;
  if (url === null || url === '') {
    return fail('ApiCall requires a non-empty URL string');
  }

  const ACCEPTED_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
  let method = 'GET';
  let pageContext = false;
  const opt = {};

  for (let i = 0; i < chain.length; i++) {
    const link = chain[i];
    const a0 = link.args[0];
    switch (link.name) {
      case 'method': { // case-sensitive uppercase (Req 1.4, 1.9)
        const m = extractString(a0);
        if (m === null || ACCEPTED_METHODS.indexOf(m) === -1) {
          const shown = m === null ? '(non-string value)' : JSON.stringify(m);
          return fail(`ApiCall has invalid method ${shown}; accepted methods are ${ACCEPTED_METHODS.join(', ')}`);
        }
        method = m;
        break;
      }
      case 'headers': {
        const obj = extractLiteralValue(a0);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          return fail('ApiCall .headers() requires an object literal');
        }
        opt.headers = obj;
        break;
      }
      case 'jsonBody': {
        const val = extractLiteralValue(a0);
        if (val === undefined) return fail('ApiCall .jsonBody() requires a static JSON value');
        opt.jsonBody = val;
        break;
      }
      case 'rawBody': {
        const str = extractString(a0);
        if (str === null) return fail('ApiCall .rawBody() requires a string');
        opt.rawBody = str;
        break;
      }
      case 'status': { // Req 4.3, 4.4
        const parsed = parseStatusCriterion(a0);
        if (parsed.error) return fail(`ApiCall has invalid .status(...) value: ${parsed.error}`);
        opt.status = parsed.value;
        break;
      }
      case 'timeout': { // Req 1.2, 1.12
        const ms = extractNumber(a0);
        if (ms === null || !Number.isInteger(ms) || ms < 1 || ms > 600000) {
          const shown = ms === null ? '(non-numeric value)' : String(ms);
          return fail(`ApiCall has invalid timeout ${shown}; timeout must be an integer from 1 to 600000 milliseconds`);
        }
        opt.timeoutMs = ms;
        break;
      }
      case 'secret': {
        const names = [];
        for (const arg of link.args) {
          const s = extractString(arg);
          if (s === null) return fail('ApiCall .secret() requires string names');
          names.push(s);
        }
        opt.secretNames = names;
        break;
      }
      case 'save': { // Req 1.14
        const key = extractString(a0);
        if (key === null) return fail('ApiCall .save() requires a string key');
        if (key === '') return fail('ApiCall .save() has an empty key');
        opt.saveKey = key;
        const p = link.args[1] ? extractString(link.args[1]) : null;
        if (link.args[1] && p === null) return fail('ApiCall .save() JSON path must be a string');
        if (p) opt.saveJsonPath = p;
        break;
      }
      case 'saveStatus': { // Req 1.14
        const key = extractString(a0);
        if (key === null) return fail('ApiCall .saveStatus() requires a string key');
        if (key === '') return fail('ApiCall .saveStatus() has an empty key');
        opt.saveStatusKey = key;
        break;
      }
      case 'inPage': {
        pageContext = true;
        break;
      }
      default: {
        warnings.push({
          message: `Unknown ApiCall method ".${link.name}()" at ${filePath}:${line}`,
          filePath,
          line,
        });
        break;
      }
    }
  }

  // --- Cross-field checks (Req 1.11, 1.13) ---
  if (opt.jsonBody !== undefined && opt.rawBody !== undefined) {
    return fail('ApiCall allows only one body form: use either .jsonBody() or .rawBody(), not both');
  }
  if (method === 'GET' && (opt.jsonBody !== undefined || opt.rawBody !== undefined)) {
    return fail('ApiCall GET requests do not accept a body');
  }

  const step = { action: 'apiCall', method: method, url: url, pageContext: pageContext };
  const order = ['headers', 'jsonBody', 'rawBody', 'status', 'timeoutMs', 'secretNames', 'saveKey', 'saveJsonPath', 'saveStatusKey'];
  for (const k of order) {
    if (opt[k] !== undefined) step[k] = opt[k];
  }
  return step;
}

/**
 * Reconstruct an `assertRequest` step descriptor from an AssertRequest(...) fluent
 * call chain in the AST. Mirrors the DSL builder in packages/dsl/index.js so the
 * compiled spec `steps[]` carries the intact { action, matcher, expectation } shape.
 *
 * Recognized chain: AssertRequest(url).method(m).query(obj).jsonBody(obj)
 *   .formBody(obj).rawBody(str).status(s).notMade().times(n)
 *
 * @param {object} exprNode - expression AST node (outermost CallExpression of the chain)
 * @param {string} filePath - current file path for warnings
 * @param {Array} warnings - mutable warnings array
 * @returns {object|null} { __step, action, matcher, expectation } or null if not an AssertRequest chain
 */
function extractAssertRequestStep(exprNode, filePath, warnings, constBindings) {
  if (!exprNode || exprNode.type !== 'CallExpression') return null;
  if (!warnings) warnings = [];

  // Walk the method chain from the outermost call inward, collecting
  // { name, args } for each chained method, until we reach the base AssertRequest(...) call.
  const chain = [];
  let current = exprNode;

  while (
    current &&
    current.type === 'CallExpression' &&
    current.callee &&
    current.callee.type === 'MemberExpression' &&
    current.callee.property &&
    current.callee.property.type === 'Identifier'
  ) {
    chain.push({ name: current.callee.property.name, args: current.arguments || [] });
    current = current.callee.object;
  }

  // Base must be AssertRequest(...) called as a bare identifier.
  if (
    !current ||
    current.type !== 'CallExpression' ||
    !current.callee ||
    current.callee.type !== 'Identifier' ||
    current.callee.name !== 'AssertRequest'
  ) {
    return null;
  }

  const matcher = {};
  const expectation = { kind: 'exists' }; // default: at least one match (Req 7.1)

  // --- Base URL criterion (Req 6.2, 6.3) ---
  const urlArg = current.arguments && current.arguments[0];
  if (urlArg) {
    const regex = extractRegexLiteral(urlArg);
    if (regex) {
      matcher.url = { kind: 'regex', source: regex.source, flags: regex.flags };
    } else if (urlArg.type === 'ObjectExpression') {
      const obj = extractLiteralValue(urlArg);
      if (obj && typeof obj.glob === 'string') {
        matcher.url = { kind: 'glob', pattern: obj.glob };
      }
    } else {
      const scalars = (constBindings && constBindings.__scalars) || {};
      const str = resolveStaticUrl(urlArg, scalars);
      if (str !== null) {
        matcher.url = { kind: 'exact', value: str };
      }
    }
  }

  // --- Chained refinements (applied outer→inner order does not matter for these fields) ---
  for (let i = 0; i < chain.length; i++) {
    const link = chain[i];
    const a0 = link.args[0];
    switch (link.name) {
      case 'method': { // case-insensitive token (Req 6.4)
        const m = extractString(a0);
        if (m !== null) matcher.method = m;
        break;
      }
      case 'query': { // query subset (Req 6.6)
        const obj = extractLiteralValue(a0);
        if (obj && typeof obj === 'object') matcher.queryParams = obj;
        break;
      }
      case 'jsonBody': { // Req 6.7
        const val = extractLiteralValue(a0);
        if (val !== undefined) matcher.body = { kind: 'json', value: val };
        break;
      }
      case 'formBody': { // Req 6.7
        const val = extractLiteralValue(a0);
        if (val !== undefined) matcher.body = { kind: 'form', value: val };
        break;
      }
      case 'rawBody': { // Req 6.7
        const str = extractString(a0);
        if (str !== null) matcher.body = { kind: 'raw', value: str };
        break;
      }
      case 'status': { // int, Nxx string, { min, max } range, or list (Req 6.9, 6.10)
        const str = extractString(a0);
        const num = extractNumber(a0);
        if (a0 && a0.type === 'ArrayExpression') {
          const listResult = parseStatusCriterion(a0);
          if (listResult.value) matcher.status = listResult.value;
        } else if (str !== null && /^[1-5]xx$/i.test(str)) {
          const lo = parseInt(str[0], 10) * 100;
          matcher.status = { kind: 'range', min: lo, max: lo + 99 };
        } else if (a0 && a0.type === 'ObjectExpression') {
          const obj = extractLiteralValue(a0);
          if (obj && obj.min != null) {
            matcher.status = { kind: 'range', min: obj.min, max: obj.max };
          }
        } else if (num !== null) {
          matcher.status = { kind: 'exact', value: num };
        }
        break;
      }
      case 'notMade': { // Req 7.3
        expectation.kind = 'notMade';
        break;
      }
      case 'times': { // exact count (Req 8.1)
        const n = extractNumber(a0);
        expectation.kind = 'count';
        if (n !== null) expectation.count = n;
        break;
      }
      default: {
        warnings.push({
          message: `Unknown AssertRequest method ".${link.name}()" at ${filePath}:${lineOf(exprNode)}`,
          filePath,
          line: lineOf(exprNode),
        });
        break;
      }
    }
  }

  return { action: 'assertRequest', matcher: matcher, expectation: expectation };
}

function extractStep(exprNode, filePath, declaredTaskNames, warnings, constBindings, dataVars, componentInstances) {
  if (!exprNode) return null;
  if (!warnings) warnings = [];
  if (!constBindings) constBindings = {};

  // Pattern: AssertRequest(url).method(m).query(obj).status(s).notMade()/.times(n) ...
  // The AssertRequest builder is a fluent chain whose base call is AssertRequest(url)
  // and whose chained methods refine the matcher / expectation. This mirrors the DSL
  // builder in packages/dsl/index.js — the compiler reconstructs the same
  // { action: 'assertRequest', matcher, expectation } descriptor by walking the AST chain.
  {
    const assertReqStep = extractAssertRequestStep(exprNode, filePath, warnings, constBindings);
    if (assertReqStep) return assertReqStep;
  }

  // Pattern: ApiCall(url).method(m).headers(obj)...inPage()
  // undefined → not an ApiCall chain; null → invalid ApiCall (error recorded, no step emitted).
  {
    const apiCallStep = extractApiCallStep(exprNode, filePath, warnings, constBindings);
    if (apiCallStep !== undefined) return apiCallStep;
  }

  // Pattern: AssertThat(actual).isEqual(expected)
  // undefined → not an AssertThat chain; null → recognized but invalid (error recorded, no step emitted).
  {
    const assertThatStep = extractAssertThatStep(exprNode, filePath, warnings, constBindings);
    if (assertThatStep !== undefined) return assertThatStep;
  }

  // Pattern: SaveText(el).as(key) / SaveAttribute(el, attr).as(key) / SaveValue(el).as(key) / Save(expr).as(key)
  // AST shape: CallExpression with callee being MemberExpression (X.as) where X is a CallExpression
  if (
    exprNode.type === 'CallExpression' &&
    exprNode.callee &&
    exprNode.callee.type === 'MemberExpression' &&
    exprNode.callee.property &&
    exprNode.callee.property.type === 'Identifier' &&
    exprNode.callee.property.name === 'as'
  ) {
    const innerCall = exprNode.callee.object;
    if (innerCall && innerCall.type === 'CallExpression' && innerCall.callee && innerCall.callee.type === 'Identifier') {
      const fnName = innerCall.callee.name;
      if (fnName === 'SaveText' || fnName === 'SaveAttribute' || fnName === 'SaveValue' || fnName === 'Save') {
        // Validate .as(key) argument
        const asArgs = exprNode.arguments;
        if (!asArgs || asArgs.length === 0) {
          warnings.push({
            message: `context key name is required`,
            filePath,
            line: lineOf(exprNode),
          });
          return null;
        }
        const keyNode = asArgs[0];
        const keyName = extractString(keyNode);
        if (keyName === null) {
          warnings.push({
            message: `context key name is required`,
            filePath,
            line: lineOf(exprNode),
          });
          return null;
        }
        if (keyName === '') {
          warnings.push({
            message: `context key name must be non-empty`,
            filePath,
            line: lineOf(exprNode),
          });
          return null;
        }

        if (fnName === 'SaveText') {
          const resolved = resolveTarget(innerCall.arguments[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const step = { action: 'saveText', target: resolved.target, contextKey: keyName };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        if (fnName === 'SaveAttribute') {
          const resolved = resolveTarget(innerCall.arguments[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const attrName = extractString(innerCall.arguments[1]);
          if (attrName === null) return null;
          const step = { action: 'saveAttribute', target: resolved.target, attributeName: attrName, contextKey: keyName };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        if (fnName === 'SaveValue') {
          const resolved = resolveTarget(innerCall.arguments[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const step = { action: 'saveValue', target: resolved.target, contextKey: keyName };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        if (fnName === 'Save') {
          const exprArg = innerCall.arguments[0];
          if (!exprArg) {
            warnings.push({
              message: `Save() requires an expression argument`,
              filePath,
              line: lineOf(innerCall),
            });
            return null;
          }
          const value = extractValueExpression(exprArg, filePath, warnings, constBindings, dataVars);
          if (value === null) {
            warnings.push({
              message: `Save() argument must be a string, date helper, or template literal at ${filePath}:${lineOf(exprArg)}`,
              filePath,
              line: lineOf(exprArg),
            });
            return null;
          }
          const saveStep = { action: 'saveExpression', value, key: keyName };
          // Preserve the raw expression text (e.g. "today()") for display when the
          // value compiled to a descriptor object (date helper / runtime template),
          // so the test plan shows the expression instead of "[object Object]".
          if (value !== null && typeof value === 'object') {
            saveStep.valueText = reconstructSource(exprArg);
          }
          return saveStep;
        }
      }
    }
  }

  // Pattern: Bare SaveText/SaveAttribute/SaveValue/Save without .as() chain — emit warning
  if (
    exprNode.type === 'CallExpression' &&
    exprNode.callee &&
    exprNode.callee.type === 'Identifier'
  ) {
    const bareName = exprNode.callee.name;
    if (bareName === 'SaveText' || bareName === 'SaveAttribute' || bareName === 'SaveValue' || bareName === 'Save') {
      warnings.push({
        message: `context key name is required`,
        filePath,
        line: lineOf(exprNode),
      });
      return null;
    }
  }

  // Pattern: Type(value).in(element) / TypePassword(value).in(element) / Select(value).in(element)
  // AST shape: CallExpression with callee being MemberExpression (X.in) where X is a CallExpression
  if (
    exprNode.type === 'CallExpression' &&
    exprNode.callee &&
    exprNode.callee.type === 'MemberExpression' &&
    exprNode.callee.property &&
    exprNode.callee.property.type === 'Identifier' &&
    exprNode.callee.property.name === 'in'
  ) {
    const innerCall = exprNode.callee.object;
    if (innerCall && innerCall.type === 'CallExpression' && innerCall.callee && innerCall.callee.type === 'Identifier') {
      const actionName = innerCall.callee.name;
      const actionMap = { Type: 'type', TypePassword: 'typePassword', Select: 'select', Upload: 'upload' };
      const action = actionMap[actionName];
      if (action) {
        const valueArg = innerCall.arguments[0];
        const value = extractValueExpression(valueArg, filePath, warnings, constBindings, dataVars);
        const targetArg = exprNode.arguments[0];
        const resolved = resolveTarget(targetArg, constBindings, warnings, filePath, componentInstances);
        if (resolved.target === null) return null;
        const step = { action, target: resolved.target, value: value !== null ? value : '' };
        if (resolved.accessor) step.accessor = resolved.accessor;
        return step;
      }
      // Press(key, options).in(element) → pressKey with target
      if (actionName === 'Press') {
        const key = extractStringOrTemplate(innerCall.arguments[0]);
        if (key === null) return null;
        const opts = extractSimpleObject(innerCall.arguments[1]) || {};
        const targetArg = exprNode.arguments[0];
        const resolved = resolveTarget(targetArg, constBindings, warnings, filePath, componentInstances);
        if (resolved.target === null) return null;
        const step = { action: 'pressKey', target: resolved.target, key: key, options: opts };
        if (resolved.accessor) step.accessor = resolved.accessor;
        return step;
      }
    }
  }

  // Pattern: Simple CallExpression — Click(el), Navigate(url), etc.
  if (exprNode.type === 'CallExpression' && exprNode.callee) {
    // Task invocation: PageName.taskName(params)
    if (exprNode.callee.type === 'MemberExpression') {
      const obj = exprNode.callee.object;
      const prop = exprNode.callee.property;
      if (
        obj && obj.type === 'Identifier' &&
        prop && prop.type === 'Identifier'
      ) {
        // Component-action invocation: `<inst>.<action>(<args>)` where `<inst>`
        // is a known Component_Instance (e.g. `country.choose('Argentina')`).
        // Emit a task-shaped step carrying the originating component name, action
        // name, and instance name so the flattener (task 3.2) can stamp
        // `isComponent: true` + `componentName`. Reuses `extractTaskInvocationParams`
        // so `{{data.*}}`/`{{ctx.*}}` tokens pass through unchanged, exactly as for
        // ordinary Task invocations. A `foo.bar()` whose object is NOT a known
        // instance falls through to the existing `PageName.taskName(...)` handling
        // below, so non-component calls behave exactly as before.
        if (componentInstances && componentInstances.has && componentInstances.has(obj.name)) {
          const instance = componentInstances.get(obj.name);
          const actionName = prop.name;

          // Requirement 3.4 / 9.1-9.3 — Warn_And_Skip for an unknown action.
          // `instance.actions` is the set of action names declared on the bound
          // Component definition. When the component defines a known set of
          // actions but the invoked action is not one of them, record a single
          // `{ message, filePath, line }` warning and SKIP the action (return
          // null) so compilation continues and the action is omitted. A missing
          // action set (component definition not found / no actions) is left
          // best-effort: the step is still emitted so authors can see it.
          if (
            instance.actions && instance.actions.size > 0 &&
            !instance.actions.has(actionName)
          ) {
            if (warnings) {
              warnings.push({
                message:
                  'Unknown action "' + actionName + '" on component "' +
                  instance.component + '" (instance "' + obj.name + '") at ' +
                  filePath + ':' + lineOf(exprNode) + '; skipping the action',
                filePath: filePath,
                line: lineOf(exprNode),
              });
            }
            return null;
          }

          const compStep = {
            action: 'task',
            name: actionName,
            __componentInvocation: true,
            componentName: instance.component,
            instanceName: obj.name,
          };
          // Resolve arguments. The canonical form is a single ObjectExpression
          // (`choose({ query: 'x' })`); reuse the shared param extractor so data
          // and context tokens survive. A single positional arg
          // (`choose('Argentina')` / `choose(user.country)`) is normalized to a
          // `{ value }` param using the same value-resolution path so tokens are
          // preserved identically to Task params.
          const compArgs = exprNode.arguments || [];
          const firstArg = compArgs.length >= 1 ? compArgs[0] : null;
          if (firstArg && firstArg.type === 'ObjectExpression') {
            const params = extractTaskInvocationParams(firstArg, dataVars, constBindings, filePath, warnings);
            if (params && Object.keys(params).length > 0) compStep.params = params;
          } else if (firstArg) {
            const value = extractStringOrTemplate(firstArg, dataVars, constBindings, filePath, warnings);
            if (value !== null) {
              compStep.params = { value: value };
            }
          }
          return compStep;
        }

        const taskName = obj.name + '__' + prop.name;
        const step = { action: 'task', name: taskName };
        // Optional params object
        const paramsArg = exprNode.arguments[0];
        if (paramsArg && paramsArg.type === 'ObjectExpression') {
          const params = extractTaskInvocationParams(paramsArg, dataVars, constBindings, filePath, warnings);
          if (params && Object.keys(params).length > 0) step.params = params;
        }
        return step;
      }

      // Three-level invocation: `<POM>.<ComponentInstance>.<action>(<params>)`
      // The callee object is itself a MemberExpression (`<POM>.<instance>`), so
      // the two-level identifier check above does not match. The Component_Instance
      // lives in ANOTHER file (the imported POM), so it is not in this file's
      // `componentInstances` map and cannot be resolved here. Emit a task-shaped
      // step whose name is the flattened raw chain (`POM__instance__action`); the
      // namespacing pass in bin/tomation.js resolves the instance to the real
      // per-instance task key `Component__<comp>__<instance>__<action>` and stamps
      // the `isComponent` / `componentName` markers (it has the GLOBAL instance map).
      if (
        obj && obj.type === 'MemberExpression' && !obj.computed &&
        obj.object && obj.object.type === 'Identifier' &&
        obj.property && obj.property.type === 'Identifier' &&
        prop && prop.type === 'Identifier'
      ) {
        const chainName = obj.object.name + '__' + obj.property.name + '__' + prop.name;
        const chainStep = { action: 'task', name: chainName };
        const chainParamsArg = exprNode.arguments[0];
        if (chainParamsArg && chainParamsArg.type === 'ObjectExpression') {
          const chainParams = extractTaskInvocationParams(chainParamsArg, dataVars, constBindings, filePath, warnings);
          if (chainParams && Object.keys(chainParams).length > 0) chainStep.params = chainParams;
        } else if (chainParamsArg) {
          // Single positional arg (e.g. `select('test')`) → { value } param,
          // mirroring the two-level component-invocation handling above.
          const chainValue = extractStringOrTemplate(chainParamsArg, dataVars, constBindings, filePath, warnings);
          if (chainValue !== null) chainStep.params = { value: chainValue };
        }
        return chainStep;
      }

      return null;
    }

    // Named function calls (actions)
    if (exprNode.callee.type === 'Identifier') {
      const fnName = exprNode.callee.name;
      const args = exprNode.arguments || [];

      switch (fnName) {
        // Simple target actions (one element arg)
        case 'Click':
        case 'AssertExists':
        case 'AssertNotExists': {
          const resolved = resolveTarget(args[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const actionNameMap = { Click: 'click', AssertExists: 'assertExists', AssertNotExists: 'assertNotExists' };
          const step = { action: actionNameMap[fnName], target: resolved.target };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        case 'WaitFor': {
          const resolved = resolveTarget(args[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const step = { action: 'waitFor', target: resolved.target, gone: false };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        case 'WaitForGone': {
          const resolved = resolveTarget(args[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const step = { action: 'waitFor', target: resolved.target, gone: true };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        // Two-argument target+value: AssertHasText(element, text)
        case 'AssertHasText': {
          const resolved = resolveTarget(args[0], constBindings, warnings, filePath, componentInstances);
          if (resolved.target === null) return null;
          const value = extractValueExpression(args[1], filePath, warnings, constBindings, dataVars);
          const step = { action: 'assertHasText', target: resolved.target, value: value !== null ? value : '' };
          if (resolved.accessor) step.accessor = resolved.accessor;
          return step;
        }

        // Value-only: Navigate(url)
        case 'Navigate': {
          const url = extractValueExpression(args[0], filePath, warnings, constBindings, dataVars);
          if (url === null) return null;
          return { action: 'navigate', url };
        }

        // Value-only: Wait(ms)
        case 'Wait': {
          const ms = extractNumber(args[0]);
          return { action: 'wait', ms: ms !== null ? ms : 0 };
        }

        // Value-only: Manual(description)
        case 'Manual': {
          const description = extractValueExpression(args[0], filePath, warnings, constBindings, dataVars);
          return { action: 'manual', description: description !== null ? description : '' };
        }

        // PressKey(key, options) — keyboard action without target
        case 'PressKey': {
          const key = extractStringOrTemplate(args[0]);
          if (key === null) return null;
          const opts = extractSimpleObject(args[1]) || {};
          return { action: 'pressKey', key: key, options: opts };
        }

        // Shortcut press functions
        case 'PressUp':    return { action: 'pressKey', key: 'ArrowUp', options: {} };
        case 'PressDown':  return { action: 'pressKey', key: 'ArrowDown', options: {} };
        case 'PressLeft':  return { action: 'pressKey', key: 'ArrowLeft', options: {} };
        case 'PressRight': return { action: 'pressKey', key: 'ArrowRight', options: {} };
        case 'PressTab':   return { action: 'pressKey', key: 'Tab', options: {} };
        case 'PressEnter': return { action: 'pressKey', key: 'Enter', options: {} };
        case 'PressEsc':   return { action: 'pressKey', key: 'Escape', options: {} };
        case 'PressSpace': return { action: 'pressKey', key: ' ', options: {} };

        // Type/TypePassword/Select/Upload without .in() chain — shouldn't normally occur,
        // but return null to skip gracefully
        case 'Type':
        case 'TypePassword':
        case 'Select':
        case 'Upload':
          return null;

        default: {
          // Bare task invocation: taskName() / taskName({ ...params })
          // Only treat as task if this function is declared as a Task in this file.
          if (!declaredTaskNames || !declaredTaskNames.has(fnName)) {
            return null;
          }
          if (args.length === 0) {
            return { action: 'task', name: fnName };
          }
          if (args.length === 1 && args[0] && args[0].type === 'ObjectExpression') {
            const step = { action: 'task', name: fnName };
            const params = extractTaskInvocationParams(args[0], dataVars, constBindings, filePath, warnings);
            if (params && Object.keys(params).length > 0) step.params = params;
            return step;
          }
          // Any other argument form (e.g., bare Identifier like login(params))
          // is not supported — fall through to null which triggers warning upstream
          return null;
        }
      }
    }
  }

  return null;
}

/**
 * Extract params from a task invocation's ObjectExpression argument.
 * Handles string/number/boolean values and template literals with param refs.
 *
 * @param {object} objNode - ObjectExpression AST node
 * @returns {object} params object
 */
function extractTaskInvocationParams(objNode, dataVars, constBindings, filePath, warnings) {
  if (!objNode || objNode.type !== 'ObjectExpression') return {};
  const params = {};
  for (const prop of objNode.properties) {
    if (prop.type !== 'Property') continue;
    const key = prop.key.type === 'Identifier' ? prop.key.name
               : prop.key.type === 'Literal' ? String(prop.key.value)
               : null;
    if (!key) continue;

    // Try string/template, then number, then boolean
    const strVal = extractStringOrTemplate(prop.value, dataVars, constBindings, filePath, warnings);
    if (strVal !== null) {
      params[key] = strVal;
      continue;
    }
    const numVal = extractNumber(prop.value);
    if (numVal !== null) {
      params[key] = numVal;
      continue;
    }
    const boolVal = extractBoolean(prop.value);
    if (boolVal !== null) {
      params[key] = boolVal;
      continue;
    }
  }
  return params;
}

/**
 * Extract an ordered array of property-path segments from an LHS reference on
 * a tracked param. Walks a MemberExpression chain (or bare Identifier),
 * collecting segments from the outermost node inward, then reverses to source
 * order.
 *
 * Supported forms:
 *   flag                        → ['flag']            (bare tracked param)
 *   params.X                    → ['X']               (params root dropped)
 *   encounter.type              → ['encounter','type']
 *   params.encounter.type       → ['encounter','type']
 *   encounter['type']           → ['encounter','type'] (string-literal bracket)
 *   encounter.details['type']   → ['encounter','details','type']
 *
 * Returns null (→ Warn_And_Skip) for:
 *   - a computed segment whose key is not a string literal (x[key], x[0])
 *   - any non-identifier / non-string-literal segment
 *   - a chain not rooted at a tracked param or `params`
 *   - a chain exceeding 16 segments
 *
 * The root identifier is dropped from the result only when it equals `params`;
 * a tracked-param root is kept as the first segment.
 *
 * @param {object} node - AST node (Identifier or MemberExpression)
 * @param {Set<string>} trackedParams - set of known param names
 * @returns {string[]|null} ordered path segments, or null if unsupported
 */
function extractParamPath(node, trackedParams) {
  if (!node) return null;

  // Bare tracked-param Identifier: `flag` → ['flag'].
  if (node.type === 'Identifier') {
    return trackedParams.has(node.name) ? [node.name] : null;
  }

  if (node.type !== 'MemberExpression') return null;

  // Walk the MemberExpression chain from the outermost node inward,
  // collecting one segment per hop. Segments are pushed in reverse
  // (outermost-first) order, then reversed to source order below.
  const MAX_SEGMENTS = 16;
  const reversed = [];
  var current = node;

  while (current && current.type === 'MemberExpression') {
    // Determine the property segment for this hop.
    if (current.computed) {
      // Bracket access: only a string-literal key is allowed.
      if (
        !current.property ||
        current.property.type !== 'Literal' ||
        typeof current.property.value !== 'string'
      ) {
        return null;
      }
      reversed.push(current.property.value);
    } else {
      // Dot access: property must be a plain identifier.
      if (!current.property || current.property.type !== 'Identifier') {
        return null;
      }
      reversed.push(current.property.name);
    }

    // Depth guard: including the eventual root segment, bail if too long.
    if (reversed.length > MAX_SEGMENTS) return null;

    current = current.object;
  }

  // After the walk, `current` is the root of the chain. It must be a plain
  // Identifier that is either a tracked param or the literal `params`.
  if (!current || current.type !== 'Identifier') return null;

  const rootName = current.name;
  if (rootName === 'params') {
    // Drop the `params` root segment: params.X → ['X'].
  } else if (trackedParams.has(rootName)) {
    // Keep a tracked-param root as the first segment: encounter.type →
    // ['encounter', 'type'].
    reversed.push(rootName);
  } else {
    // Root is neither a tracked param nor `params` → unsupported.
    return null;
  }

  // Enforce the depth guard on the final segment count as well.
  if (reversed.length > MAX_SEGMENTS) return null;
  if (reversed.length === 0) return null;

  // Reverse the outermost-first collection to produce source order.
  reversed.reverse();
  return reversed;
}

/**
 * Resolve an RHS enum/const member reference to its literal value.
 *
 * Accepts the enum/const reference forms used on the right-hand side of a
 * condition:
 *   - EnumName.KEY / ConstName.KEY          (dot access, Identifier property)
 *   - EnumName["KEY"] / ConstName["KEY"]    (computed access, string-literal key)
 *
 * The computed string-literal `["KEY"]` form is normalized to the equivalent
 * property name before delegating to the existing `resolveConstMemberExpression`
 * (which handles the `Identifier.Identifier` form). Resolution is performed
 * against `constBindings` ONLY — `buildConstBindings` already merges imported
 * enum/const bindings, so same-file and imported references both resolve, and
 * there is no global-scope or extra import lookup (Req 1.6).
 *
 * `resolveConstMemberExpression` pushes a low-level "Unknown property" warning
 * on a missing key; here we pass a throwaway warnings array so that warning is
 * not double-emitted (the caller emits a single condition-specific warning on
 * Warn_And_Skip). Existing element-matcher callers keep passing the real
 * warnings array, so they are unchanged.
 *
 * @param {object} node - AST node (expected MemberExpression)
 * @param {object} constBindings - map from buildConstBindings()
 * @param {string} filePath - current file path (for the throwaway warning only)
 * @returns {{ok: true, value: string|number|boolean} | {ok: false, reason: string}}
 */
function resolveRhsReference(node, constBindings, filePath) {
  if (!node || node.type !== 'MemberExpression') {
    return { ok: false, reason: 'not a member expression' };
  }
  // Three-level namespaced-enum reference: Namespace.Enum.KEY (e.g. a POM that
  // re-exports an enum, `NewTaskPage.TaskTypes.AUTHORIZATION_REQUEST`). Resolve
  // via the nested namespace in constBindings[ns][enum][key]. Mirrors the
  // three-level handling in extractValueExpression so conditions and value
  // positions behave identically.
  if (
    node.object && node.object.type === 'MemberExpression' &&
    node.object.object && node.object.object.type === 'Identifier' &&
    node.object.property && node.object.property.type === 'Identifier'
  ) {
    var nsName = node.object.object.name;
    var enumName = node.object.property.name;
    var memberKey = null;
    if (!node.computed && node.property && node.property.type === 'Identifier') {
      memberKey = node.property.name;
    } else if (
      node.computed && node.property && node.property.type === 'Literal' &&
      typeof node.property.value === 'string'
    ) {
      memberKey = node.property.value;
    } else {
      return { ok: false, reason: 'computed non-literal member' };
    }
    if (
      constBindings &&
      constBindings[nsName] && typeof constBindings[nsName] === 'object' &&
      constBindings[nsName][enumName] && typeof constBindings[nsName][enumName] === 'object' &&
      Object.prototype.hasOwnProperty.call(constBindings[nsName][enumName], memberKey)
    ) {
      var nsResolved = constBindings[nsName][enumName][memberKey];
      var nt = typeof nsResolved;
      if (nt === 'string' || nt === 'number' || nt === 'boolean') {
        return { ok: true, value: nsResolved };
      }
      return { ok: false, reason: 'non-primitive value' };
    }
    return { ok: false, reason: 'unknown namespaced enum member' };
  }  if (!node.object || node.object.type !== 'Identifier') {
    return { ok: false, reason: 'object is not an identifier' };
  }

  // Normalize the property access to a plain identifier form that
  // `resolveConstMemberExpression` understands.
  let lookupNode = node;
  if (node.computed) {
    // Bracket access: only a string-literal key resolves; anything else
    // (numeric index, variable, computed expression) is a computed
    // non-literal → unresolvable.
    if (
      !node.property ||
      node.property.type !== 'Literal' ||
      typeof node.property.value !== 'string'
    ) {
      return { ok: false, reason: 'computed non-literal member' };
    }
    // Rebuild an equivalent dot-access node so the shared resolver can walk it.
    lookupNode = {
      type: 'MemberExpression',
      computed: false,
      object: node.object,
      property: { type: 'Identifier', name: node.property.value },
      loc: node.loc,
    };
  } else {
    // Dot access: property must be a plain identifier.
    if (!node.property || node.property.type !== 'Identifier') {
      return { ok: false, reason: 'unsupported member' };
    }
  }

  // Bail early with a specific reason when the object is unknown, so the
  // shared resolver's key-missing warning path is never reached for it.
  if (!constBindings || !(node.object.name in constBindings)) {
    return { ok: false, reason: 'unknown object' };
  }

  // Delegate to the shared resolver with a throwaway warnings array so its
  // "Unknown property" warning is not double-emitted.
  const throwaway = [];
  const resolved = resolveConstMemberExpression(lookupNode, constBindings, filePath || '', throwaway);

  if (resolved === null || resolved === undefined) {
    return { ok: false, reason: 'unknown key' };
  }

  const t = typeof resolved;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    return { ok: true, value: resolved };
  }

  // Resolved to a non-primitive (object/array/etc.) — unsupported.
  return { ok: false, reason: 'non-primitive value' };
}

/**
 * Detect whether a condition test node uses a New_Condition_Construct.
 *
 * A New_Condition_Construct is either:
 *   (a) an enum/const member reference on the RHS — a MemberExpression of the
 *       form `Identifier.Identifier` or `Identifier["str"]` whose object
 *       identifier is NOT `ctx`, NOT `params`, and NOT a bare tracked param
 *       root (i.e. it looks like an EnumName/ConstName reference), OR
 *   (b) a nested LHS member-access path of depth > 1 rooted at a tracked param
 *       or `params` (a resolved `extractParamPath` length > 1).
 *
 * Single-segment param paths (length 1), pure string/boolean/number literal
 * RHS values, and `ctx.*` references are NOT new constructs.
 *
 * This predicate is OPTIONAL / message-only: it does NOT gate control flow and
 * is not wired into `extractCondition`. It exists only to let a caller craft a
 * more specific warning message (e.g. "unresolvable enum/const reference" vs a
 * generic "unsupported condition"). It MUST never throw for any AST node shape;
 * unrecognized shapes yield `false`.
 *
 * Unwrapping:
 *   - UnaryExpression `!x` → inspect the argument as an LHS operand.
 *   - BinaryExpression `a === b` (and `==`/`!==`/`!=`) → inspect BOTH the left
 *     (LHS nested path, depth > 1) and the right (RHS enum/const member ref).
 *   - a bare MemberExpression/Identifier → treat as an LHS operand.
 *
 * @param {object} testNode - the `test` expression of an if / When() condition
 * @param {Set<string>} trackedParams - set of known param names
 * @returns {boolean} true when the condition uses a New_Condition_Construct
 */
function usesNewConditionConstruct(testNode, trackedParams) {
  if (!testNode) return false;

  var params = trackedParams || new Set();

  // --- Helper: is `node` an enum/const-style member reference on the RHS? ---
  // Matches `Identifier.Identifier` or `Identifier["str"]` where the object
  // identifier is not `ctx`, not `params`, and not a bare tracked param root.
  function isEnumConstMemberRef(node) {
    if (!node || node.type !== 'MemberExpression') return false;

    // Three-level namespaced-enum ref: Namespace.Enum.KEY (object is itself a
    // MemberExpression of two identifiers, root not ctx/params/tracked-param).
    if (node.object && node.object.type === 'MemberExpression' &&
        node.object.object && node.object.object.type === 'Identifier' &&
        node.object.property && node.object.property.type === 'Identifier') {
      var rootName = node.object.object.name;
      if (rootName === 'ctx' || rootName === 'params' || params.has(rootName)) return false;
      if (node.computed) {
        return !!(node.property && node.property.type === 'Literal' && typeof node.property.value === 'string');
      }
      return !!(node.property && node.property.type === 'Identifier');
    }

    if (!node.object || node.object.type !== 'Identifier') return false;

    var objName = node.object.name;
    if (objName === 'ctx' || objName === 'params' || params.has(objName)) {
      return false;
    }

    if (node.computed) {
      // Bracket access: only a string-literal key looks like `Obj["KEY"]`.
      return !!(
        node.property &&
        node.property.type === 'Literal' &&
        typeof node.property.value === 'string'
      );
    }
    // Dot access: property must be a plain identifier (`Obj.KEY`).
    return !!(node.property && node.property.type === 'Identifier');
  }

  // --- Helper: is `node` a nested LHS param path of depth > 1? ---
  function isNestedParamPath(node) {
    var path = extractParamPath(node, params);
    return !!(path && path.length > 1);
  }

  // BinaryExpression comparison: inspect both operands.
  if (
    testNode.type === 'BinaryExpression' &&
    (testNode.operator === '===' ||
      testNode.operator === '==' ||
      testNode.operator === '!==' ||
      testNode.operator === '!=')
  ) {
    // RHS enum/const member reference on either side (order-agnostic), and
    // nested LHS param path on either side.
    if (isEnumConstMemberRef(testNode.right) || isEnumConstMemberRef(testNode.left)) {
      return true;
    }
    if (isNestedParamPath(testNode.left) || isNestedParamPath(testNode.right)) {
      return true;
    }
    return false;
  }

  // UnaryExpression negation `!x`: inspect the operand as an LHS.
  if (
    testNode.type === 'UnaryExpression' &&
    testNode.operator === '!' &&
    testNode.argument
  ) {
    return isNestedParamPath(testNode.argument);
  }

  // Bare MemberExpression / Identifier: treat as an LHS operand.
  return isNestedParamPath(testNode);
}

/**
 * Extract the condition from an if-statement's test expression.
 * Resolves identifiers against tracked destructured params, and
 * recognizes ctx.keyName member expressions for context-based conditions.
 *
 * Supported patterns (param-based descriptors carry `path: string[]`;
 * `param` is no longer emitted for newly compiled specs — Req 4.6):
 *   if (paramName)              → { path: ["paramName"], op: "truthy" }
 *   if (!paramName)             → { path: ["paramName"], op: "falsy" }
 *   if (paramName === 'val')    → { path: ["paramName"], op: "equals", value: "val" }
 *   if (paramName !== 'val')    → { path: ["paramName"], op: "notEquals", value: "val" }
 *   if (paramName == true)      → { path: ["paramName"], op: "truthy" }
 *   if (paramName === true)     → { path: ["paramName"], op: "truthy" }
 *   if (paramName == false)     → { path: ["paramName"], op: "falsy" }
 *   if (paramName === false)    → { path: ["paramName"], op: "falsy" }
 *   if (paramName !== true)     → { path: ["paramName"], op: "falsy" }
 *   if (paramName != true)      → { path: ["paramName"], op: "falsy" }
 *   if (paramName !== false)    → { path: ["paramName"], op: "truthy" }
 *   if (paramName != false)     → { path: ["paramName"], op: "truthy" }
 *   if (encounter.type === EncounterTypes.OFFICE_NOTE)
 *                               → { path: ["encounter","type"], op: "equals", value: "office_note" }
 *   if (ctx.key)               → { source: "ctx", key: "key", op: "truthy" }
 *   if (!ctx.key)              → { source: "ctx", key: "key", op: "falsy" }
 *   if (ctx.key === 'value')   → { source: "ctx", key: "key", op: "equals", value: "value" }
 *   if (ctx.key !== 'value')   → { source: "ctx", key: "key", op: "notEquals", value: "value" }
 *   if (ctx.key == true)       → { source: "ctx", key: "key", op: "truthy" }
 *   if (ctx.key == false)      → { source: "ctx", key: "key", op: "falsy" }
 *
 * Return contract (two-way):
 *   - a Condition_Descriptor object on success, OR
 *   - `null` for Warn_And_Skip — this covers BOTH an unsupported
 *     non-new-construct condition AND an unresolvable New_Condition_Construct
 *     (unknown enum/const object, missing key, computed/non-primitive resolved
 *     value, invalid LHS path). There is no `{ __compileError }` sentinel.
 * On `null`, the caller (extractIfStep/extractWhenStep) emits the warning.
 *
 * Param-based descriptors carry an ordered `path` segment list
 * (`extractParamPath`); a flat param yields a single-segment path (`['flag']`).
 * `ctx.key` descriptors are unchanged (`{ source: 'ctx', key, op, value? }`).
 *
 * RHS resolution order for the equality branch (`===`/`==`/`!==`/`!=`):
 *   extractBoolean → extractString → extractNumber → resolveRhsReference.
 *   - boolean literal / resolved boolean → `truthy`/`falsy` (no value),
 *   - string literal / resolved string → `equals`/`notEquals`, string value,
 *   - number literal / resolved number → `equals`/`notEquals`, numeric value,
 *   - enum/const member ref → resolve, then map by the resolved literal's type.
 *
 * @param {object} testNode - the `test` property of an IfStatement / When() AST node
 * @param {Set<string>} trackedParams - set of known param names from destructuring
 * @param {object} [constBindings] - const/enum bindings map for RHS resolution
 * @param {string} [filePath] - current file path (threaded for warning messages)
 * @returns {object|null} Condition_Descriptor, or null for Warn_And_Skip
 */
function extractCondition(testNode, trackedParams, constBindings, filePath) {
  if (!testNode) return null;
  if (!trackedParams) trackedParams = new Set();
  if (!constBindings) constBindings = {};

  // --- Helper: check if a node is a ctx.keyName MemberExpression ---
  function getCtxKey(node) {
    if (
      node &&
      node.type === 'MemberExpression' &&
      node.object &&
      node.object.type === 'Identifier' &&
      node.object.name === 'ctx' &&
      node.property &&
      node.property.type === 'Identifier'
    ) {
      return node.property.name;
    }
    return null;
  }

  // Pattern: ctx.key (truthy) — unchanged (Req 3.8, 7.5)
  var ctxKey = getCtxKey(testNode);
  if (ctxKey) {
    return { source: 'ctx', key: ctxKey, op: 'truthy' };
  }

  // Pattern: paramName / params.X / nested chain (truthy)
  var truthyPath = extractParamPath(testNode, trackedParams);
  if (truthyPath) {
    return { path: truthyPath, op: 'truthy' };
  }

  // Pattern: !ctx.key (falsy) or !<param path> (falsy)
  if (
    testNode.type === 'UnaryExpression' &&
    testNode.operator === '!' &&
    testNode.argument
  ) {
    var negCtxKey = getCtxKey(testNode.argument);
    if (negCtxKey) {
      return { source: 'ctx', key: negCtxKey, op: 'falsy' };
    }
    var negPath = extractParamPath(testNode.argument, trackedParams);
    if (negPath) {
      return { path: negPath, op: 'falsy' };
    }
    return null;
  }

  // Pattern: <ctx.key | param path> ===/==/!==/!= value
  // where value is a string/boolean/number literal or an enum/const member ref.
  if (
    testNode.type === 'BinaryExpression' &&
    (testNode.operator === '===' || testNode.operator === '!==' ||
     testNode.operator === '==' || testNode.operator === '!=')
  ) {
    const isEquality = testNode.operator === '===' || testNode.operator === '==';

    // LHS: either a ctx.key or a param path (bare, params.X, or nested chain).
    var binCtxKey = getCtxKey(testNode.left);
    var binPath = binCtxKey ? null : extractParamPath(testNode.left, trackedParams);

    // Must resolve to either ctx.key or a param path on the LHS.
    if (!binCtxKey && !binPath) return null;

    // Build a descriptor for the resolved LHS with a given op (and optional value).
    function build(op, value) {
      const desc = binCtxKey
        ? { source: 'ctx', key: binCtxKey, op }
        : { path: binPath, op };
      if (arguments.length > 1) desc.value = value;
      return desc;
    }

    // RHS resolution order: boolean → string → number → enum/const reference.

    // 1. Boolean literal → truthy/falsy (no value) (Req 5.4, 7.4).
    const boolVal = extractBoolean(testNode.right);
    if (boolVal !== null) {
      const isTruthy = isEquality ? boolVal === true : boolVal === false;
      return build(isTruthy ? 'truthy' : 'falsy');
    }

    // 2. String literal → equals/notEquals preserving string type (Req 7.3, 5.3).
    const strVal = extractString(testNode.right);
    if (strVal !== null) {
      return build(isEquality ? 'equals' : 'notEquals', strVal);
    }

    // 3. Number literal → equals/notEquals preserving numeric type (Req 5.1).
    const numVal = extractNumber(testNode.right);
    if (numVal !== null) {
      return build(isEquality ? 'equals' : 'notEquals', numVal);
    }

    // 4. Enum/const member reference → resolve via constBindings and map by
    //    the resolved literal's type (Req 1.1–1.4, 2.1–2.4, 5.2). An
    //    unresolvable new construct → Warn_And_Skip (null) (Req 1.6–1.8,
    //    2.6–2.8, 6.1, 6.2).
    const resolved = resolveRhsReference(testNode.right, constBindings, filePath);
    if (resolved.ok) {
      const t = typeof resolved.value;
      if (t === 'boolean') {
        const isTruthy = isEquality ? resolved.value === true : resolved.value === false;
        return build(isTruthy ? 'truthy' : 'falsy');
      }
      // string or number → equals/notEquals preserving type.
      return build(isEquality ? 'equals' : 'notEquals', resolved.value);
    }

    // Unresolvable RHS → Warn_And_Skip.
    return null;
  }

  return null;
}

/**
 * Extract a conditional if-step from an IfStatement AST node.
 * Emits a warning for else blocks and unsupported condition patterns.
 * Recursively extracts steps from the if-block body (including nested ifs).
 *
 * @param {object} stmt - IfStatement AST node
 * @param {string} filePath - current file path for error reporting
 * @param {Set<string>} trackedParams - set of known param names from destructuring
 * @param {Array} warnings - array to push warnings into
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @param {object} [constBindings] - const object bindings map for member expression resolution
 * @returns {object|null} conditional step or null if condition is unsupported
 */
function extractIfStep(stmt, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances) {
  if (!stmt || stmt.type !== 'IfStatement') return null;

  // Warn about else blocks (not supported)
  if (stmt.alternate !== null) {
    warnings.push({
      message: `else blocks are not supported — use a separate if with the negated condition`,
      filePath,
      line: stmt.alternate.loc ? stmt.alternate.loc.start.line : lineOf(stmt),
    });
  }

  // Extract the condition
  const condition = extractCondition(stmt.test, trackedParams, constBindings, filePath);
  if (!condition) {
    // Unsupported/unresolvable condition pattern — Warn_And_Skip (Req 6.1).
    // Message includes the file path, 1-based line, and the offending
    // condition reference text so unresolvable enum/const/nested-path
    // constructs are identifiable.
    warnings.push({
      message: `Unsupported if-condition at ${filePath}:${lineOf(stmt)} — could not resolve \`${reconstructSource(stmt.test)}\`; only param truthiness/equality checks and resolvable enum/const references are allowed`,
      filePath,
      line: lineOf(stmt),
    });
    return null;
  }

  // Extract steps from the if consequent. Two authored forms are supported:
  //   (a) block body:      if (cond) { Click(x); Type(y).in(z) }
  //   (b) one-line body:    if (cond) Click(x)
  // For (a) the consequent is a BlockStatement → extractSteps. For (b) it is a
  // single statement (most commonly an ExpressionStatement wrapping an action
  // call, or a nested IfStatement) → extract that one statement directly.
  const consequent = stmt.consequent;
  let thenSteps = [];
  if (consequent && consequent.type === 'BlockStatement') {
    thenSteps = extractSteps(consequent, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances);
  } else if (consequent && consequent.type === 'IfStatement') {
    // Nested one-line if: `if (a) if (b) Click(x)`.
    const nested = extractIfStep(consequent, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances);
    if (nested) thenSteps = [nested];
  } else if (consequent && consequent.type === 'ExpressionStatement' && consequent.expression) {
    // One-line action/task body: `if (cond) Click(x)`. Mirror the concise-arrow
    // handling used by extractWhenStep so the same single-step path is reused.
    const singleStep = extractStep(consequent.expression, filePath, declaredTaskNames, warnings, constBindings, dataVars, componentInstances);
    if (singleStep) thenSteps = [singleStep];
  }

  if (thenSteps.length === 0) return null;

  return { action: 'if', condition, then: thenSteps };
}

/**
 * Extract a conditional if-step from a When(condition, () => { ...steps }) call expression.
 * This is the functional-style equivalent of an if-block and produces the same
 * { action: 'if', condition, then } shape so it reuses all downstream machinery.
 *
 * @param {object} exprNode - CallExpression AST node for When(...)
 * @param {string} filePath - current file path for error reporting
 * @param {Set<string>} trackedParams - set of known param names from destructuring
 * @param {Array} warnings - array to push warnings into
 * @param {string} [source] - original source code for snippet extraction
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @param {object} [constBindings] - const object bindings map
 * @param {Map<string, { dataName: string, template: object|null }>} [dataVars] - data variable map
 * @returns {object|null} conditional step or null if the pattern is invalid
 */
function extractWhenStep(exprNode, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances) {
  if (!exprNode || exprNode.type !== 'CallExpression') return null;
  if (!exprNode.callee || exprNode.callee.type !== 'Identifier' || exprNode.callee.name !== 'When') return null;

  const args = exprNode.arguments || [];
  const conditionNode = args[0];
  const bodyNode = args[1];

  // Extract the condition (param- or ctx-based)
  const condition = extractCondition(conditionNode, trackedParams, constBindings, filePath);
  if (!condition) {
    // Unsupported/unresolvable condition pattern — Warn_And_Skip (Req 6.1).
    // Message includes the file path, 1-based line, and the offending
    // condition reference text so unresolvable enum/const/nested-path
    // constructs are identifiable.
    warnings.push({
      message: `Unsupported When() condition at ${filePath}:${lineOf(exprNode)} — could not resolve \`${reconstructSource(conditionNode)}\`; only param/ctx truthiness or equality checks and resolvable enum/const references are allowed`,
      filePath,
      line: lineOf(exprNode),
    });
    return null;
  }

  // The second argument must be a function whose body holds the conditional steps
  if (
    !bodyNode ||
    (bodyNode.type !== 'ArrowFunctionExpression' && bodyNode.type !== 'FunctionExpression')
  ) {
    warnings.push({
      message: `When() requires a callback function as its second argument at ${filePath}:${lineOf(exprNode)}`,
      filePath,
      line: lineOf(exprNode),
    });
    return null;
  }

  // Function body may be a BlockStatement (() => { ... }) or a single expression (() => Click(x))
  let thenSteps = [];
  if (bodyNode.body && bodyNode.body.type === 'BlockStatement') {
    thenSteps = extractSteps(bodyNode.body, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances);
  } else if (bodyNode.body) {
    // Concise arrow body: () => Click(x) — wrap the single expression as a step
    const singleStep = extractStep(bodyNode.body, filePath, declaredTaskNames, warnings, constBindings, dataVars, componentInstances);
    if (singleStep) thenSteps = [singleStep];
  }

  if (thenSteps.length === 0) return null;

  return { action: 'if', condition, then: thenSteps };
}

/**
 * Extract steps from a BlockStatement body (the function body of a Task or Test).
 * Iterates statements, handling param destructuring tracking, if-statements for
 * conditional steps, and ExpressionStatements for action steps.
 * Emits warnings for unrecognized statements with file path, line number, and source snippet.
 *
 * @param {object} body - BlockStatement AST node (fn.body)
 * @param {string} filePath - current file path for error reporting
 * @param {Set<string>} [trackedParams] - set of known param names from destructuring
 * @param {Array} [warnings] - array to push warnings into
 * @param {string} [source] - original source code for snippet extraction
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @param {object} [constBindings] - const object bindings map for member expression resolution
 * @returns {Array} array of step objects
 */
function extractSteps(body, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances) {
  if (!body || body.type !== 'BlockStatement') return [];
  if (!trackedParams) trackedParams = new Set();
  if (!warnings) warnings = [];
  const steps = [];

  for (const stmt of body.body) {
    // Track param destructuring: const { x, y } = params
    if (stmt.type === 'VariableDeclaration') {
      const destructured = extractBodyDestructuring(stmt);
      if (destructured.length > 0) {
        for (const name of destructured) {
          trackedParams.add(name);
        }
        continue;
      }
      // Non-destructuring variable declarations are unrecognized
      const snippet = source ? source.slice(stmt.start, stmt.end).split('\n')[0] : '';
      warnings.push({
        message: `Unrecognized statement at ${filePath}:${lineOf(stmt)} — variable declaration is not a recognized element, task, or param destructuring pattern — skipped`,
        filePath,
        line: lineOf(stmt),
        source: snippet,
      });
      continue;
    }

    // Handle if-statements → conditional steps
    if (stmt.type === 'IfStatement') {
      const ifStep = extractIfStep(stmt, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances);
      if (ifStep) {
        steps.push(ifStep);
      }
      continue;
    }

    // Handle When(condition, () => {...}) → conditional step (functional if-block)
    if (
      stmt.type === 'ExpressionStatement' &&
      stmt.expression &&
      stmt.expression.type === 'CallExpression' &&
      stmt.expression.callee &&
      stmt.expression.callee.type === 'Identifier' &&
      stmt.expression.callee.name === 'When'
    ) {
      const whenStep = extractWhenStep(stmt.expression, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances);
      if (whenStep) {
        steps.push(whenStep);
      }
      continue;
    }

    // Process expression statements
    if (stmt.type === 'ExpressionStatement') {
      const step = extractStep(stmt.expression, filePath, declaredTaskNames, warnings, constBindings, dataVars, componentInstances);
      if (step) {
        steps.push(step);
      } else {
       // Recognized JS but not a known automation action — emit warning
        const snippet = source ? source.slice(stmt.expression.start, stmt.expression.end).split('\n')[0] : '';
        warnings.push({
          message: `Unrecognized statement at ${filePath}:${lineOf(stmt)} — expression '${snippet}' is not a recognized DSL action or task invocation — skipped`,
          filePath,
          line: lineOf(stmt),
          source: snippet,
        });
      }
      continue;
    }

    // Any other statement type (for, while, return, throw, etc.) — emit warning
    const snippet = source ? source.slice(stmt.start, stmt.end).split('\n')[0] : '';
    warnings.push({
      message: `Unrecognized statement at ${filePath}:${lineOf(stmt)} — '${stmt.type}' is not a supported DSL construct (only variable declarations, expression statements, and if-statements are allowed) — skipped`,
      filePath,
      line: lineOf(stmt),
      source: snippet,
    });
  }

  return steps;
}

// ---------------------------------------------------------------------------
// Task/Test declaration extraction
// ---------------------------------------------------------------------------

/**
 * Extract destructured parameter names from function params.
 * Handles: ({username, password}) => ...  OR  (params) => ...
 *
 * For ObjectPattern: returns the property names directly.
 * For Identifier: returns empty (we'll track body destructuring separately).
 *
 * @param {Array} fnParams - function parameter nodes
 * @returns {string[]} extracted param names
 */
function extractFnParams(fnParams) {
  const params = [];
  if (!fnParams || fnParams.length === 0) return params;

  const firstParam = fnParams[0];
  if (firstParam.type === 'ObjectPattern') {
    for (const prop of firstParam.properties) {
      if (prop.type === 'Property' && prop.key && prop.key.type === 'Identifier') {
        params.push(prop.key.name);
      } else if (prop.type === 'RestElement' && prop.argument && prop.argument.type === 'Identifier') {
        params.push(prop.argument.name);
      }
    }
  }
  // For plain identifier params (e.g., `(params) => ...`), we return empty;
  // body destructuring like `const { x, y } = params` is tracked separately.

  return params;
}

/**
 * Track `const { x, y } = params` or `const { x, y } = someIdentifier` destructuring
 * inside a task/test body. Returns the destructured variable names.
 *
 * @param {object} stmt - VariableDeclaration AST node
 * @returns {string[]} destructured param names, or empty if not a matching pattern
 */
function extractBodyDestructuring(stmt) {
  if (!stmt || stmt.type !== 'VariableDeclaration') return [];
  const params = [];

  for (const declarator of stmt.declarations) {
    if (
      declarator.id &&
      declarator.id.type === 'ObjectPattern' &&
      declarator.init &&
      declarator.init.type === 'Identifier'
    ) {
      for (const prop of declarator.id.properties) {
        if (prop.type === 'Property' && prop.key && prop.key.type === 'Identifier') {
          params.push(prop.key.name);
        }
      }
    }
  }

  return params;
}

// ---------------------------------------------------------------------------
// Automation param type extraction using TypeScript compiler API
// Requirements: 2.2, 2.3, 2.4, 2.5, 2.6, 2.9, 2.10
// ---------------------------------------------------------------------------

/**
 * Extract typed parameter metadata from the raw TypeScript source of an Automation declaration.
 *
 * Uses ts.createSourceFile() for fast single-file AST parsing (no type-checking) to locate
 * the Automation() call expression, find the function argument's params type annotation,
 * and map each property to a ParamDef.
 *
 * Type mapping:
 *   - StringKeyword → "string"
 *   - NumberKeyword → "number"
 *   - TypeReference with identifier "Date" → "date"
 *   - UnionType where all members are string literals → "enum" with options[]
 *   - Anything else → "string" with a warning
 *
 * @param {string} rawSource - The raw TypeScript source (before type stripping)
 * @param {string} filePath - File path for error reporting
 * @returns {{ params: Array<{name: string, type: string, optional?: boolean, options?: string[]}>, warnings: Array<{message: string, filePath: string, line: number}> }}
 */
function extractAutomationParamTypes(rawSource, filePath) {
  const result = { params: [], warnings: [] };

  // Parse the raw TypeScript source into an AST (fast, single-file, no type-checking)
  var sourceFile;
  try {
    sourceFile = ts.createSourceFile(
      filePath,
      rawSource,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      ts.ScriptKind.TS
    );
  } catch (e) {
    result.warnings.push({
      message: `Failed to parse TypeScript source for param extraction: ${e.message}`,
      filePath,
      line: 1,
    });
    return result;
  }

  // Find the Automation() call expression in the source
  var automationCall = null;
  function findAutomationCall(node) {
    if (automationCall) return; // already found

    // Match: Automation('name', fn)
    if (ts.isCallExpression(node)) {
      var callee = node.expression;

      // Pattern: Automation('name', fn) — callee is Identifier
      if (ts.isIdentifier(callee) && callee.text === 'Automation') {
        automationCall = node;
        return;
      }
    }

    ts.forEachChild(node, findAutomationCall);
  }

  findAutomationCall(sourceFile);

  if (!automationCall) {
    // No Automation call found — not necessarily an error (file might not contain one)
    return result;
  }

  // Get the second argument (the function) — first argument is the name string
  var args = automationCall.arguments;
  if (!args || args.length < 2) return result;

  var fnArg = args[1];
  if (!ts.isArrowFunction(fnArg) && !ts.isFunctionExpression(fnArg)) return result;

  // Get the first parameter of the function
  var fnParams = fnArg.parameters;
  if (!fnParams || fnParams.length < 1) return result;

  var firstParam = fnParams[0];

  // The param should have a type annotation (TypeLiteral or TypeReference)
  var typeNode = firstParam.type;
  if (!typeNode) return result;

  // Handle TypeLiteral: { email: string; count: number; ... }
  if (ts.isTypeLiteralNode(typeNode)) {
    for (var i = 0; i < typeNode.members.length; i++) {
      var member = typeNode.members[i];
      if (!ts.isPropertySignature(member)) continue;

      var paramName = member.name && ts.isIdentifier(member.name) ? member.name.text : null;
      if (!paramName) continue;

      var isOptional = !!member.questionToken;
      var paramDef = mapTypeNode(member.type, paramName, filePath, sourceFile, result.warnings);

      if (isOptional) {
        paramDef.optional = true;
      }

      result.params.push(paramDef);
    }
  }

  return result;
}

/**
 * Map a TypeScript type node to a ParamDef object.
 *
 * @param {ts.TypeNode|undefined} typeNode - The type node to map
 * @param {string} paramName - The parameter name (for the returned object)
 * @param {string} filePath - For warning messages
 * @param {ts.SourceFile} sourceFile - For line number extraction
 * @param {Array} warnings - Warnings accumulator
 * @returns {{ name: string, type: string, options?: string[] }}
 */
function mapTypeNode(typeNode, paramName, filePath, sourceFile, warnings) {
  if (!typeNode) {
    // No type annotation — default to string
    return { name: paramName, type: 'string' };
  }

  // string keyword
  if (typeNode.kind === ts.SyntaxKind.StringKeyword) {
    return { name: paramName, type: 'string' };
  }

  // number keyword
  if (typeNode.kind === ts.SyntaxKind.NumberKeyword) {
    return { name: paramName, type: 'number' };
  }

  // boolean keyword
  if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) {
    return { name: paramName, type: 'boolean' };
  }

  // TypeReference — check for "Date"
  if (ts.isTypeReferenceNode(typeNode)) {
    var typeName = typeNode.typeName;
    if (ts.isIdentifier(typeName) && typeName.text === 'Date') {
      return { name: paramName, type: 'date' };
    }
    // Unknown type reference — fallback to string with warning
    var line = ts.getLineAndCharacterOfPosition(sourceFile, typeNode.getStart(sourceFile)).line + 1;
    var refName = ts.isIdentifier(typeName) ? typeName.text : 'unknown';
    warnings.push({
      message: `Unknown type annotation '${refName}' for param '${paramName}' at ${filePath}:${line} — defaulting to "string"`,
      filePath,
      line,
    });
    return { name: paramName, type: 'string' };
  }

  // Union type — check if all members are string literals → "enum"
  if (ts.isUnionTypeNode(typeNode)) {
    var members = typeNode.types;
    var allStringLiterals = true;
    var options = [];

    for (var j = 0; j < members.length; j++) {
      var memberType = members[j];
      if (ts.isLiteralTypeNode(memberType) && memberType.literal && ts.isStringLiteral(memberType.literal)) {
        options.push(memberType.literal.text);
      } else {
        allStringLiterals = false;
        break;
      }
    }

    if (allStringLiterals && options.length > 0) {
      return { name: paramName, type: 'enum', options: options };
    }

    // Union contains non-string-literal members — fallback to string with warning
    var unionLine = ts.getLineAndCharacterOfPosition(sourceFile, typeNode.getStart(sourceFile)).line + 1;
    warnings.push({
      message: `Union type for param '${paramName}' at ${filePath}:${unionLine} contains non-string-literal members — defaulting to "string"`,
      filePath,
      line: unionLine,
    });
    return { name: paramName, type: 'string' };
  }

  // Anything else — fallback to string with warning
  var fallbackLine = ts.getLineAndCharacterOfPosition(sourceFile, typeNode.getStart(sourceFile)).line + 1;
  warnings.push({
    message: `Unknown type annotation for param '${paramName}' at ${filePath}:${fallbackLine} — defaulting to "string"`,
    filePath,
    line: fallbackLine,
  });
  return { name: paramName, type: 'string' };
}

// ---------------------------------------------------------------------------
// Task extraction
// ---------------------------------------------------------------------------

/**
 * Extract a TaskDef from a VariableDeclarator node matching:
 *   const X = Task((params) => { ... }).as('Label')
 *   const X = Task(function(params) { ... }).as('Label')
 *   const X = Task((params) => { ... })  (no label — variable name used as fallback)
 *
 * The variable name becomes the task key (for namespacing).
 * The .as('Label') provides a display label for the panel.
 *
 * @param {object} declarator - VariableDeclarator AST node
 * @param {string} filePath - current file path for error reporting
 * @param {string} source - original source for snippet extraction
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @returns {{ task: object|null, error: object|null, warnings: Array }}
 */
function extractTask(declarator, filePath, source, declaredTaskNames, constBindings, dataVars, componentInstances) {
  if (!declarator || declarator.type !== 'VariableDeclarator') return { task: null, error: null };
  if (!declarator.init) return { task: null, error: null };

  var variableName = declarator.id && declarator.id.type === 'Identifier' ? declarator.id.name : null;
  if (!variableName) return { task: null, error: null };

  var taskCallNode = null;
  var label = null;

  // Pattern 1: Task(fn).as('Label') — .as() chain
  if (
    declarator.init.type === 'CallExpression' &&
    isMethodCall(declarator.init, 'as')
  ) {
    // Check if the object of .as() is a Task() call
    var asObj = declarator.init.callee.object;
    if (
      asObj && asObj.type === 'CallExpression' &&
      asObj.callee && asObj.callee.type === 'Identifier' &&
      asObj.callee.name === 'Task'
    ) {
      taskCallNode = asObj;
      label = extractString(declarator.init.arguments[0]);
    }
  }

  // Pattern 2: Task(fn) — direct call without .as()
  if (
    !taskCallNode &&
    declarator.init.type === 'CallExpression' &&
    declarator.init.callee &&
    declarator.init.callee.type === 'Identifier' &&
    declarator.init.callee.name === 'Task'
  ) {
    taskCallNode = declarator.init;
  }

  if (!taskCallNode) return { task: null, error: null };

  var args = taskCallNode.arguments || [];

  // First argument must be a function
  if (args.length < 1) {
    return {
      task: null,
      error: {
        message: `Task() at ${filePath}:${lineOf(taskCallNode)} requires a function argument`,
        filePath,
        line: lineOf(taskCallNode),
      },
    };
  }

  var fn = args[0];

  // Support old syntax Task('name', fn) for backward compat during transition
  if (fn.type === 'Literal' && typeof fn.value === 'string') {
    // Old syntax: Task('name', fn) — use string as label, fn is second arg
    label = fn.value;
    fn = args[1];
    if (!fn) {
      return {
        task: null,
        error: {
          message: `Task('${label}') at ${filePath}:${lineOf(taskCallNode)} requires a function as the second argument`,
          filePath,
          line: lineOf(taskCallNode),
        },
      };
    }
  }

  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') {
    return {
      task: null,
      error: {
        message: `Task() at ${filePath}:${lineOf(taskCallNode)} argument must be a function`,
        filePath,
        line: lineOf(taskCallNode),
      },
    };
  }

  // Extract params from function parameter destructuring
  const params = extractFnParams(fn.params);

  // Build the initial tracked params set from function signature params
  const trackedParams = new Set(params);

  // Pre-scan body for destructuring to collect allParams for the task definition
  const bodyParams = [];
  if (fn.body && fn.body.type === 'BlockStatement') {
    for (const stmt of fn.body.body) {
      if (stmt.type === 'VariableDeclaration') {
        const destructured = extractBodyDestructuring(stmt);
        bodyParams.push(...destructured);
      }
    }
  }

  // Merge: params from fn signature + body destructuring
  const allParams = [...params, ...bodyParams];

  // Extract steps from the function body
  const warnings = [];
  const steps = fn.body && fn.body.type === 'BlockStatement'
    ? extractSteps(fn.body, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances)
    : [];

  return {
    task: {
      name: variableName,
      label: label || null,
      params: allParams,
      steps,
      line: lineOf(declarator),
    },
    error: null,
    warnings,
  };
}

/**
 * Extract a TestDef from a CallExpression node matching:
 *   Test('name', () => { ... })
 *   Test('name', function() { ... })
 *
 * @param {object} node - CallExpression AST node
 * @param {string} filePath - current file path for error reporting
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @returns {{ test: object|null, error: object|null }}
 */
function extractTest(node, filePath, source, declaredTaskNames, constBindings, dataVars, componentInstances) {
  if (!node || node.type !== 'CallExpression') return { test: null, error: null };

  const callee = node.callee;
  if (!callee || callee.type !== 'Identifier' || callee.name !== 'Test') return { test: null, error: null };

  const args = node.arguments || [];

  // First argument must be a string (the test name)
  if (args.length < 1) {
    return {
      test: null,
      error: {
        message: `Test() at ${filePath}:${lineOf(node)} requires a name string as the first argument`,
        filePath,
        line: lineOf(node),
      },
    };
  }

  const name = extractString(args[0]);
  if (name === null) {
    return {
      test: null,
      error: {
        message: `Test() at ${filePath}:${lineOf(node)} first argument must be a string`,
        filePath,
        line: lineOf(node),
      },
    };
  }

  // Second argument must be a function (arrow or function expression)
  if (args.length < 2) {
    return {
      test: null,
      error: {
        message: `Test('${name}') at ${filePath}:${lineOf(node)} requires a function as the second argument`,
        filePath,
        line: lineOf(node),
      },
    };
  }

  const fn = args[1];
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') {
    return {
      test: null,
      error: {
        message: `Test('${name}') at ${filePath}:${lineOf(node)} second argument must be a function`,
        filePath,
        line: lineOf(node),
      },
    };
  }

  // Extract steps from the function body
  const warnings = [];
  const steps = fn.body && fn.body.type === 'BlockStatement'
    ? extractSteps(fn.body, filePath, new Set(), warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances)
    : [];

  return {
    test: {
      name,
      steps,
      line: lineOf(node),
    },
    error: null,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Automation extraction
// Requirements: 2.1, 2.7, 2.8, 1.4
// ---------------------------------------------------------------------------

/**
 * Extract an AutomationDef from a VariableDeclarator node matching:
 *   const X = Automation('Label', fn)
 *
 * @param {object} declarator - VariableDeclarator AST node
 * @param {string} filePath - current file path for error reporting
 * @param {string} source - stripped JS source (for step extraction)
 * @param {string|null} rawSource - raw TypeScript source (for param type extraction)
 * @param {Set<string>} [declaredTaskNames] - task names declared in this file
 * @returns {{ automation: object|null, error: object|null, warnings: Array }}
 */
function extractAutomation(declarator, filePath, source, rawSource, declaredTaskNames, constBindings, dataVars, componentInstances) {
  if (!declarator || declarator.type !== 'VariableDeclarator') return { automation: null, error: null, warnings: [] };
  if (!declarator.init) return { automation: null, error: null, warnings: [] };

  var variableName = declarator.id && declarator.id.type === 'Identifier' ? declarator.id.name : null;
  if (!variableName) return { automation: null, error: null, warnings: [] };

  var automationCallNode = null;
  var label = null;

  // Pattern: Automation('name', fn) — direct call with name as first arg
  if (
    declarator.init.type === 'CallExpression' &&
    declarator.init.callee &&
    declarator.init.callee.type === 'Identifier' &&
    declarator.init.callee.name === 'Automation'
  ) {
    automationCallNode = declarator.init;
    // First argument is the label string
    if (automationCallNode.arguments && automationCallNode.arguments.length >= 1) {
      label = extractString(automationCallNode.arguments[0]);
    }
  }

  if (!automationCallNode) return { automation: null, error: null, warnings: [] };

  var warnings = [];

  // Validate function argument (second argument)
  var args = automationCallNode.arguments || [];
  if (args.length < 2) {
    return {
      automation: null,
      error: {
        message: `Automation() at ${filePath}:${lineOf(automationCallNode)} requires a name and a function argument`,
        filePath,
        line: lineOf(automationCallNode),
      },
      warnings,
    };
  }

  var fn = args[1];
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') {
    return {
      automation: null,
      error: {
        message: `Automation() at ${filePath}:${lineOf(automationCallNode)} second argument must be a function`,
        filePath,
        line: lineOf(automationCallNode),
      },
      warnings,
    };
  }

  // Extract param types from raw TypeScript source (before type stripping)
  var params = [];
  if (rawSource) {
    var paramResult = extractAutomationParamTypes(rawSource, filePath);
    params = paramResult.params;
    if (paramResult.warnings.length > 0) {
      warnings.push.apply(warnings, paramResult.warnings);
    }
  }

  // Build tracked params set for step extraction
  // Include params from type extraction (so params.X and destructured X both resolve)
  var trackedParams = new Set();
  for (var i = 0; i < params.length; i++) {
    trackedParams.add(params[i].name);
  }

  // Also extract destructured params from function signature (e.g., ({email, password}) => ...)
  var fnParams = extractFnParams(fn.params);
  for (var j = 0; j < fnParams.length; j++) {
    trackedParams.add(fnParams[j]);
  }

  // Extract steps from the function body
  var steps = fn.body && fn.body.type === 'BlockStatement'
    ? extractSteps(fn.body, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances)
    : [];

  // --- Validation warnings ---

  // Missing name argument (Req 7.1)
  if (!label) {
    warnings.push({
      message: `Automation '${variableName}' at ${filePath}:${lineOf(declarator)} is missing a name — a label string is required as the first argument`,
      filePath,
      line: lineOf(declarator),
    });
  }

  // Empty params object — zero params means this should be a Test (Req 7.2)
  if (params.length === 0) {
    warnings.push({
      message: `Automation '${variableName}' at ${filePath}:${lineOf(declarator)} has no parameters — consider using Test instead`,
      filePath,
      line: lineOf(declarator),
    });
  }

  // No recognizable steps in body (Req 7.4)
  if (steps.length === 0) {
    warnings.push({
      message: `Automation '${variableName}' at ${filePath}:${lineOf(declarator)} has no recognizable steps`,
      filePath,
      line: lineOf(declarator),
    });
  }

  return {
    automation: {
      name: variableName,
      label: label || null,
      params: params,
      steps: steps,
      line: lineOf(declarator),
    },
    error: null,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Component (Component Object Model) extraction
// Requirements: 1.2, 1.3, 2.2, 2.3
// ---------------------------------------------------------------------------

/**
 * Read the Root_Placeholder parameter name from a Component factory function's
 * first parameter. The authored factory is `Component(({ el }) => { ... })`; after
 * type stripping and acorn parsing the `({ el })` destructuring surfaces as an
 * ObjectPattern param. This returns the first destructured property name (e.g.
 * `el`) so `.childOf(<name>)` chains that target the Root_Placeholder can be
 * distinguished from a static same-file `.childOf(parent)`.
 *
 * @param {object} fn - ArrowFunctionExpression / FunctionExpression node
 * @returns {string|null} the Root_Placeholder param name, or null if absent
 */
function extractRootPlaceholderName(fn) {
  if (!fn || !fn.params || fn.params.length === 0) return null;
  var first = fn.params[0];
  if (!first || first.type !== 'ObjectPattern') return null;
  for (var i = 0; i < first.properties.length; i++) {
    var prop = first.properties[i];
    if (prop.type === 'Property' && prop.key && prop.key.type === 'Identifier') {
      return prop.key.name;
    }
  }
  return null;
}

/**
 * Extract a Component definition from a VariableDeclarator node matching:
 *   const SearchSelect = Component(({ el }) => { ...; return { trigger, choose } })
 *
 * In authored form a Component factory is usually bound to a const and re-exported
 * (e.g. `export default { SearchSelect }`); the binding/declarator name is used as
 * the Component_Name. The factory body holds internal locators declared with the
 * ordinary element DSL (reusing `extractElement`) and `Task`-like Component_Actions
 * (reusing `extractTask`, so actions allow the same step kinds a `Task` allows).
 *
 * Each internal locator is classified into exactly one scoping kind so the flattener
 * can emit a per-instance `scopeRoot` only for the opted-in locators:
 *   - deferred-root-scoped (`rootScoped: true`): the locator chained `.childOf(<el>)`
 *     against the Root_Placeholder (`extractElement` recorded `childOf === <rootName>`).
 *     The static `childOf` is stripped and replaced with the `rootScoped` flag.
 *   - static same-file childOf (`childOf: <name>`): left untouched for the existing
 *     `where.id`/element-key validation path.
 *   - document-scoped: neither `rootScoped` nor `childOf`.
 *
 * This is purely additive — it does not change element/task/test/automation
 * extraction behavior. ES5 only.
 *
 * @param {object} declarator - VariableDeclarator AST node
 * @param {string} filePath - current file path for error reporting
 * @param {string} source - original source for snippet extraction (task steps)
 * @param {object} [constBindings] - const/enum bindings map
 * @returns {{ component: object|null, error: object|null, warnings: Array }}
 */
function extractComponent(declarator, filePath, source, constBindings) {
  if (!declarator || declarator.type !== 'VariableDeclarator') {
    return { component: null, error: null, warnings: [] };
  }
  if (!declarator.init || declarator.init.type !== 'CallExpression') {
    return { component: null, error: null, warnings: [] };
  }

  // Detect the `Component(...)` call. Only the bare-identifier form is a Component
  // factory; anything else is not a Component definition.
  var callNode = declarator.init;
  if (
    !callNode.callee ||
    callNode.callee.type !== 'Identifier' ||
    callNode.callee.name !== 'Component'
  ) {
    return { component: null, error: null, warnings: [] };
  }

  var variableName = declarator.id && declarator.id.type === 'Identifier' ? declarator.id.name : null;
  if (!variableName) return { component: null, error: null, warnings: [] };

  var warnings = [];
  var args = callNode.arguments || [];

  // The factory argument must be a function.
  var fn = args.length >= 1 ? args[0] : null;
  if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression')) {
    return {
      component: null,
      error: {
        message: 'Component() at ' + filePath + ':' + lineOf(callNode) + ' requires a factory function argument',
        filePath: filePath,
        line: lineOf(callNode),
      },
      warnings: warnings,
    };
  }

  // Read the destructured `{ el }` Root_Placeholder param name.
  var rootName = extractRootPlaceholderName(fn);

  // Walk the factory body's const declarations to collect internal locators
  // (via the existing element-chain walk) and `Task`-like Component_Actions
  // (via the existing task step-extraction path).
  var locators = [];
  var actions = [];

  if (fn.body && fn.body.type === 'BlockStatement') {
    for (var s = 0; s < fn.body.body.length; s++) {
      var stmt = fn.body.body[s];
      if (stmt.type !== 'VariableDeclaration') continue;

      for (var d = 0; d < stmt.declarations.length; d++) {
        var decl = stmt.declarations[d];

        // Try an internal locator first: is.TAG.where(...).childOf(el?).as('...').
        var elemResult = extractElement(decl, filePath, warnings, constBindings);
        if (elemResult.error) {
          warnings.push(elemResult.error);
        }
        if (elemResult.element) {
          var locator = elemResult.element;
          // Classify the scoping. `extractElement` recorded a `.childOf(<Ident>)`
          // as `locator.childOf = <Ident name>`. When that identifier is the
          // Root_Placeholder, this locator opted into deferred root-scoping:
          // strip the static `childOf` and mark it `rootScoped` so the flattener
          // emits a per-instance `scopeRoot`. Otherwise leave `childOf` untouched
          // (static same-file childOf) or leave it document-scoped (no childOf).
          if (rootName && locator.childOf === rootName) {
            delete locator.childOf;
            locator.rootScoped = true;
          }
          // `.navigate('parent,child[2]')` is recorded as the raw path string. POM
          // elements get it parsed into runtime step objects (pom.js); component
          // locators must too, otherwise the runtime receives a string, every hop
          // fails and the element is never found (so never tagged/highlighted).
          // An invalid path is Warn_And_Skip: warn and emit the locator without
          // `navigate` rather than failing the build.
          if (typeof locator.navigate === 'string') {
            var navParsed = parseNavigatePath(locator.navigate);
            if (navParsed.ok) {
              locator.navigate = navParsed.steps;
            } else {
              warnings.push({
                message: 'Invalid navigate path for component locator \'' + locator.variableName +
                  '\' at ' + filePath + ':' + locator.line + ': ' + navParsed.error + '; ignoring navigate',
                filePath: filePath,
                line: locator.line,
              });
              delete locator.navigate;
            }
          }
          locators.push(locator);
          continue;
        }

        // Otherwise try a `Task`-like Component_Action. Actions are keyed by their
        // const name and reuse the full Task step-extraction path so they allow
        // the same step kinds a Task allows (Click, Type, Select, assertions, ...).
        // Local action names are passed as declared task names so action-to-action
        // invocations resolve as task steps, mirroring the POM Task behavior.
        var actionNames = new Set();
        for (var ai = 0; ai < actions.length; ai++) {
          actionNames.add(actions[ai].name);
        }
        var taskResult = extractTask(decl, filePath, source, actionNames, constBindings, new Map());
        if (taskResult.error) {
          warnings.push(taskResult.error);
        }
        if (taskResult.warnings && taskResult.warnings.length > 0) {
          warnings.push.apply(warnings, taskResult.warnings);
        }
        if (taskResult.task) {
          actions.push(taskResult.task);
          continue;
        }
      }
    }
  }

  var component = {
    name: variableName,
    rootPlaceholder: rootName,
    locators: locators,
    actions: actions,
    line: lineOf(declarator),
  };

  return { component: component, error: null, warnings: warnings };
}

/**
 * Extract a Component_Instance from a VariableDeclarator node matching:
 *   const country = SearchSelect.in(countryField)
 *
 * Detects a VariableDeclarator whose init is a CallExpression whose callee is a
 * MemberExpression `<Component>.in` (property name `in`, with a bare-identifier
 * object naming the referenced Component) and whose single argument is the root
 * element reference. The `<rootElement>` is resolved the same way the step
 * extractor resolves element identifiers (via `extractElementRef`), so both a
 * bare identifier (`countryField`) and a cross-file member (`Form.countryField`)
 * are supported.
 *
 * Each returned instance carries an INDEPENDENT root binding keyed by the
 * instance variable name. Two instances of the same Component bound to different
 * roots produce two separate entries that never share a `root` reference, so the
 * flattener (task 3) can emit a per-instance `scopeRoot` with no collision.
 *
 * Purely additive and ES5 only — a declarator that is not a `<Component>.in(...)`
 * call returns `{ instance: null }` and the caller falls through unchanged.
 *
 * @param {object} declarator - VariableDeclarator AST node
 * @param {string} filePath - current file path (for line reporting)
 * @param {string} [filePath] - current file path (for warning reporting)
 * @param {Array} [warnings] - mutable warnings array for Warn_And_Skip diagnostics
 * @returns {{ instance: object|null }}
 */
function extractComponentInstance(declarator, filePath, warnings) {
  if (!declarator || declarator.type !== 'VariableDeclarator') {
    return { instance: null };
  }
  if (!declarator.id || declarator.id.type !== 'Identifier') {
    return { instance: null };
  }
  var initNode = declarator.init;
  if (!initNode || initNode.type !== 'CallExpression') {
    return { instance: null };
  }
  var callee = initNode.callee;
  if (
    !callee ||
    callee.type !== 'MemberExpression' ||
    callee.computed ||
    !callee.object || callee.object.type !== 'Identifier' ||
    !callee.property || callee.property.type !== 'Identifier' ||
    callee.property.name !== 'in'
  ) {
    return { instance: null };
  }

  if (!warnings) warnings = [];

  var instanceName = declarator.id.name;
  var componentName = callee.object.name;

  // Resolve the root element reference exactly as the step extractor resolves
  // element identifiers. `extractElementRef` returns a reference string only for
  // a real element descriptor reference — a bare identifier (`countryField`) or a
  // cross-file member (`Form.countryField`). A missing argument or a non-element
  // argument (e.g. a static HTML id string literal like `.in('country-field')`,
  // or a numeric literal) does NOT resolve, so `root` stays null.
  //
  // Requirement 2.5 / 9.1-9.3 — Warn_And_Skip: when `.in()` is called with no
  // argument or with an argument that is not an element descriptor, record a
  // single `{ message, filePath, line }` warning and fall back to document-scoped
  // resolution (leave `root` null so the flattener emits the instance's internal
  // locators document-scoped, with no `scopeRoot`). Never fatal.
  var args = initNode.arguments || [];
  var rootArg = args.length >= 1 ? args[0] : null;
  var root = rootArg ? extractElementRef(rootArg) : null;
  var line = lineOf(declarator);

  if (!rootArg) {
    warnings.push({
      message:
        'Component instance "' + instanceName + '" from "' + componentName +
        '.in()" is missing a root element argument at ' + (filePath || '') + ':' + line +
        '; falling back to document-scoped resolution',
      filePath: filePath || '',
      line: line,
    });
  } else if (root === null) {
    warnings.push({
      message:
        'Component instance "' + instanceName + '" from "' + componentName +
        '.in(...)" root must be an element descriptor, not a static id or literal, at ' +
        (filePath || '') + ':' + line + '; falling back to document-scoped resolution',
      filePath: filePath || '',
      line: line,
    });
  }

  return {
    instance: {
      name: instanceName,
      component: componentName,
      root: root,
      line: line,
    },
  };
}

// ---------------------------------------------------------------------------
// File type detection
// ---------------------------------------------------------------------------

/**
 * Determine whether a file is a POM or test file based on naming convention.
 * Falls back to content inspection if the name is ambiguous.
 *
 * @param {string} filePath
 * @returns {'pom'|'test'|'automation'}
 */
function detectFileType(filePath) {
  if (filePath.endsWith('.pom.js') || filePath.endsWith('.pom.ts')) return 'pom';
  if (filePath.endsWith('.test.js') || filePath.endsWith('.test.ts')) return 'test';
  if (filePath.endsWith('.page.js') || filePath.endsWith('.page.ts')) return 'pom';
  // Component_Files (`*.com.ts`) hold static Component definitions like a POM —
  // they declare internal locators and Task-like actions, not runnable tests.
  if (filePath.endsWith('.com.js') || filePath.endsWith('.com.ts')) return 'pom';
  if (filePath.endsWith('.automation.ts')) return 'automation';
  // Fallback: treat as unknown but default to 'test'
  return 'test';
}

// ---------------------------------------------------------------------------
// Main parseFile function
// ---------------------------------------------------------------------------

/**
 * Parse a single DSL file and return a structured AST representation.
 *
 * @param {string} filePath - absolute path to the file
 * @returns {ParsedFile}
 *
 * ParsedFile:
 * {
 *   filePath: string,
 *   type: 'pom' | 'test' | 'automation',
 *   elements: ElementDef[],
 *   tasks: TaskDef[],
 *   tests: TestDef[],
 *   automations: AutomationDef[],
 *   components: ComponentDef[],
 *   error: null | { message: string, line: number }
 *   warnings: Array<{ message: string, filePath: string, line: number }>
 * }
 */
function parseFile(filePath) {
  // Read the source file
  let source;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    return {
      filePath,
      type: detectFileType(filePath),
      tests: [],
      elements: [],
      tasks: [],
      automations: [],
      components: [],
      instances: [],
      error: {
        message: 'Parse error in ' + filePath + ':0: ' + e.message,
        line: 0,
      },
      warnings: [],
    };
  }

  return parseSource(source, filePath);
}

/**
 * Remap generated AST locations back to the original TypeScript source lines.
 * The TypeScript stripper removes type-only declarations, so generated lines
 * cannot be used directly for user-facing diagnostics.
 */
function mapAstLocations(ast, lineMap) {
  walk(ast, node => {
    if (!node.loc) return;
    const startLine = lineMap[node.loc.start.line];
    const endLine = lineMap[node.loc.end.line];
    if (startLine) node.loc.start.line = startLine;
    if (endLine) node.loc.end.line = endLine;
  });
}

function mapGeneratedLine(line, lineMap) {
  if (!lineMap || !lineMap[line]) return line;
  return lineMap[line];
}

/**
 * Parse DSL source code (already read/type-stripped) and return a structured AST representation.
 *
 * @param {string} source - JavaScript source code (types already stripped)
 * @param {string} filePath - file path (for error reporting and file type detection)
 * @param {string} [rawSource] - raw TypeScript source (before type stripping) for Automation param extraction
 * @param {object} [options] - optional settings: { baseUrl: string } for ~/ alias resolution
 * @returns {ParsedFile}
 */
function parseSource(source, filePath, rawSource, options) {
  const parseOptions = options || {};
  const result = {
    filePath,
    type: detectFileType(filePath),
    tests: [],
    elements: [],
    tasks: [],
    automations: [],
    components: [],  // Component(({ el }) => ...) definitions (Component Object Model)
    instances: [],  // Component_Instance bindings: const x = Component.in(root) (COM)
    dataTemplates: [],  // Data() template declarations
    imports: [],   // track import declarations for namespace resolution
    error: null,
    warnings: [],
  };

  // Parse with acorn
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 2020,
      sourceType: 'module',
      locations: true,  // enable loc for line numbers
    });
  } catch (e) {
    // acorn parse errors include a `loc` property with line info
    const line = e.loc
      ? mapGeneratedLine(e.loc.line, parseOptions.lineMap)
      : 0;
    result.error = {
      message: 'Parse error in ' + filePath + ':' + line + ': ' + e.message,
      line,
    };
    return result;
  }

  if (parseOptions.lineMap) {
    mapAstLocations(ast, parseOptions.lineMap);
  }

  // Extract import declarations: import X from './path' or import X from '~/path'
  // Builds a map of localName → importPath for namespace resolution later
  // Also tracks named imports for const object resolution
  walk(ast, node => {
    if (node.type !== 'ImportDeclaration') return;
    if (!node.source || typeof node.source.value !== 'string') return;
    var importPath = node.source.value;
    // Only track relative and ~/ imports (project-internal POM files)
    if (!importPath.startsWith('.') && !importPath.startsWith('~/')) return;
    // Extract import specifiers
    if (node.specifiers) {
      for (var si = 0; si < node.specifiers.length; si++) {
        var spec = node.specifiers[si];
        if (spec.type === 'ImportDefaultSpecifier' && spec.local && spec.local.name) {
          result.imports.push({
            localName: spec.local.name,
            importPath: importPath,
          });
        }
        // Named imports: import { BloodType, Gender } from '~/data/enums'
        if (spec.type === 'ImportSpecifier' && spec.local && spec.local.name) {
          result.imports.push({
            localName: spec.local.name,
            importPath: importPath,
            named: true,
          });
        }
      }
    }
  });

  // Build constBindings from local const object declarations
  const constBindings = buildConstBindings(ast);

  // Resolve imported const objects and enums from ~/paths
  // For each import (named or default) that references a ~/ path, try to read and parse the source
  // to extract const bindings from the imported file
  const resolvedImportPaths = new Set(); // avoid parsing same file twice
  for (const imp of result.imports) {
    if (!imp.importPath.startsWith('~/') && !imp.importPath.startsWith('.')) continue;
    // Only attempt cross-file resolution if the local name isn't already a local const binding
    if (imp.localName in constBindings) continue;

    // Resolve the import path to an absolute file path
    const baseUrl = parseOptions.baseUrl || path.dirname(filePath);
    let resolvedPath = null;
    try {
      resolvedPath = resolveSpecifier(imp.importPath, filePath, baseUrl);
    } catch (e) {
      // Skip unresolvable imports gracefully
      continue;
    }
    if (!resolvedPath) continue;
    if (resolvedImportPaths.has(resolvedPath)) continue;
    resolvedImportPaths.add(resolvedPath);

    // Read and parse the imported file to extract const bindings
    try {
      const importedSource = fs.readFileSync(resolvedPath, 'utf8');
      // Strip types if it's a TypeScript file
      let jsSource = importedSource;
      if (resolvedPath.endsWith('.ts') || resolvedPath.endsWith('.tsx')) {
        const stripResult = stripTypes(importedSource, resolvedPath);
        if (stripResult.error) continue; // Skip on strip failure
        jsSource = stripResult.code;
      }
      // Parse the stripped source to extract const bindings
      const importedAst = acorn.parse(jsSource, {
        ecmaVersion: 2020,
        sourceType: 'module',
        locations: true,
      });
      const importedBindings = buildConstBindings(importedAst);
      // Only import the specific named binding
      if (imp.localName in importedBindings) {
        constBindings[imp.localName] = importedBindings[imp.localName];
      } else if (!imp.named) {
        // Default import of a POM/module: expose any enum/const re-exported as a
        // property of its `export default { ... }` under the local namespace, so
        // three-level refs like `NewTaskPage.TaskTypes.KEY` resolve.
        const ns = resolveDefaultExportNamespace(importedAst, resolvedPath, baseUrl);
        if (ns && Object.keys(ns).length > 0) {
          constBindings[imp.localName] = Object.assign({}, constBindings[imp.localName], ns);
        }
      }
    } catch (e) {
      // Skip files that can't be read or parsed — don't fail compilation
      continue;
    }
  }

  // Walk the AST for Data() declarations: const X = Data({...})
  // Detects Data template declarations in any file type (.data.ts or .test.ts)
  // Incremental map of data variables seen SO FAR during the top-down walk, so a
  // later Data() can reference an earlier one's leaves (cross-Data reference).
  // Keyed by the declared variable name → { dataName, template }. Imported
  // `.data` vars are also seeded below so a Data() can reference them too.
  var walkDataVars = new Map();
  for (const imp of result.imports) {
    if (imp.importPath && imp.importPath.endsWith('.data')) {
      walkDataVars.set(imp.localName, { dataName: imp.localName, template: null });
    }
  }
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (const declarator of node.declarations) {
      const dataDecl = parseDataDeclaration(declarator, constBindings, filePath, result.warnings, walkDataVars);
      if (dataDecl) {
        result.dataTemplates.push(dataDecl);
        // Register this Data so subsequent Data() declarations can reference it.
        walkDataVars.set(dataDecl.varName || dataDecl.name, {
          dataName: dataDecl.name,
          template: dataDecl.template,
        });
      }
    }
  });

  // Build the map of variable names that are Data template instances to their
  // resolved Data_Name and (for inline declarations) their parsed template.
  // This includes:
  //   1. Local Data() declarations (const user = Data({...})), keyed by the
  //      declared variable name (varName), mapping to its Data_Name and template.
  //   2. Imports from .data.ts files (import user from '~/data/user.data'),
  //      keyed by the imported localName, with a null template (no local shape).
  var dataVars = new Map();
  for (const dt of result.dataTemplates) {
    var varKey = dt.varName || dt.name;
    dataVars.set(varKey, { dataName: dt.name, template: dt.template });
  }
  for (const imp of result.imports) {
    if (imp.importPath && imp.importPath.endsWith('.data')) {
      dataVars.set(imp.localName, { dataName: imp.localName, template: null });
    }
  }

  // ---------------------------------------------------------------------------
  // Data_Name conflict detection and resolution (E2 / E3) — Warn_And_Skip.
  // Requirements: 11.1, 11.2, 11.5, 11.6
  //
  // Two variables may resolve to the SAME Data_Name:
  //   E2: two inline Data() declarations resolve to the same Data_Name
  //       (e.g. `const a = Data({...}).as('user')` and
  //        `const b = Data({...}).as('user')`).
  //   E3: an inline Data() declaration collides with an imported `.data`
  //       Data_Name (e.g. inline `.as('user')` vs `import user from
  //       '~/data/user.data'`).
  //
  // Precedence rule (deterministic + stable per input):
  //   For each Data_Name, the WINNING Data_Template is chosen in a fixed
  //   candidate order:
  //     1. Inline Data() declarations, in source order (top-to-bottom; the
  //        order they appear in `result.dataTemplates`).
  //     2. Imported `.data` variables, in source order.
  //   The FIRST candidate in that order wins. Because `result.dataTemplates`
  //   and `result.imports` are both built by a top-down AST walk, this ordering
  //   is a pure function of the source text, so repeated compilation of the
  //   same input always picks the same winner.
  //
  // On conflict: push exactly one `{ message, filePath, line }` warning naming
  // the conflicting Data_Name and the file, keep the winning template, and
  // remap EVERY variable that resolves to that Data_Name onto the winning
  // `{ dataName, template }` entry so all references resolve identically.
  // Output is still emitted for every affected test/automation; nothing throws.
  (function resolveDataNameConflicts() {
    // Build the ordered candidate list: inline declarations first (source order),
    // then imported `.data` variables (source order). Each candidate records the
    // owning variable name, the resolved Data_Name, and the winning entry value.
    var candidates = [];
    for (var di = 0; di < result.dataTemplates.length; di++) {
      var dt = result.dataTemplates[di];
      var inlineKey = dt.varName || dt.name;
      candidates.push({
        varName: inlineKey,
        dataName: dt.name,
        entry: { dataName: dt.name, template: dt.template },
      });
    }
    for (var ii = 0; ii < result.imports.length; ii++) {
      var imp = result.imports[ii];
      if (imp.importPath && imp.importPath.endsWith('.data')) {
        candidates.push({
          varName: imp.localName,
          dataName: imp.localName,
          entry: { dataName: imp.localName, template: null },
        });
      }
    }

    // Group candidate variable names by Data_Name, preserving candidate order.
    var byDataName = {};
    var order = [];
    for (var ci = 0; ci < candidates.length; ci++) {
      var cand = candidates[ci];
      if (!Object.prototype.hasOwnProperty.call(byDataName, cand.dataName)) {
        byDataName[cand.dataName] = [];
        order.push(cand.dataName);
      }
      byDataName[cand.dataName].push(cand);
    }

    for (var oi = 0; oi < order.length; oi++) {
      var dataName = order[oi];
      var group = byDataName[dataName];
      if (group.length < 2) continue; // no conflict for this Data_Name

      // The first candidate in deterministic order wins.
      var winner = group[0];

      result.warnings.push({
        message:
          'Duplicate Data name "' + dataName + '" in ' + filePath + '; ' +
          'keeping the first declaration and ignoring ' + (group.length - 1) +
          ' later definition(s)',
        filePath: filePath,
        line: 0,
      });

      // Remap EVERY conflicting variable to the winning entry so all references
      // resolve to the same Data_Name and template.
      for (var gi = 0; gi < group.length; gi++) {
        dataVars.set(group[gi].varName, winner.entry);
      }
    }
  })();

  // Pre-collect declared task names so bare local task calls (e.g., login())
  // Pre-collect the declarators that live inside a Component factory body. A
  // Component's internal locators and `Task`-like actions are its own const
  // declarations nested in the factory arrow; the generic `walk` recurses into
  // that body, so without this set they would leak into the file-level
  // `declaredTaskNames` pre-scan and the element/task walks below. Collecting
  // them once here keeps Component internals out of the file's top-level
  // elements/tasks and task namespace (additive — no existing behavior changes
  // for component-free files, where this set stays empty).
  var componentInnerDeclarators = new Set();
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (var di = 0; di < node.declarations.length; di++) {
      var cd = node.declarations[di];
      if (!cd || cd.type !== 'VariableDeclarator') continue;
      if (!cd.init || cd.init.type !== 'CallExpression') continue;
      if (!cd.init.callee || cd.init.callee.type !== 'Identifier' || cd.init.callee.name !== 'Component') continue;
      var cFactory = cd.init.arguments && cd.init.arguments[0];
      if (!cFactory || (cFactory.type !== 'ArrowFunctionExpression' && cFactory.type !== 'FunctionExpression')) continue;
      if (!cFactory.body || cFactory.body.type !== 'BlockStatement') continue;
      for (var cb = 0; cb < cFactory.body.body.length; cb++) {
        var cInner = cFactory.body.body[cb];
        if (cInner.type !== 'VariableDeclaration') continue;
        for (var cid = 0; cid < cInner.declarations.length; cid++) {
          componentInnerDeclarators.add(cInner.declarations[cid]);
        }
      }
    }
  });

  // can be recognized during step extraction, including forward references.
  var declaredTaskNames = new Set();
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (const declarator of node.declarations) {
      if (!declarator || declarator.type !== 'VariableDeclarator') continue;
      if (!declarator.id || declarator.id.type !== 'Identifier') continue;
      if (!declarator.init || declarator.init.type !== 'CallExpression') continue;
      // A Component's `Task`-like actions must NOT enter the file-level task
      // namespace (they are the Component's actions, resolved per instance).
      if (componentInnerDeclarators.has(declarator)) continue;

      var isTaskDeclaration = false;

      // Pattern: const x = Task(fn)
      if (
        declarator.init.callee &&
        declarator.init.callee.type === 'Identifier' &&
        declarator.init.callee.name === 'Task'
      ) {
        isTaskDeclaration = true;
      }

      // Pattern: const x = Task(fn).as('Label')
      if (
        !isTaskDeclaration &&
        isMethodCall(declarator.init, 'as') &&
        declarator.init.callee.object &&
        declarator.init.callee.object.type === 'CallExpression' &&
        declarator.init.callee.object.callee &&
        declarator.init.callee.object.callee.type === 'Identifier' &&
        declarator.init.callee.object.callee.name === 'Task'
      ) {
        isTaskDeclaration = true;
      }

      if (isTaskDeclaration) {
        declaredTaskNames.add(declarator.id.name);
      }
    }
  });

  // Walk the AST for Component declarations: const X = Component(({ el }) => { ... }).
  // The factory body's inner locators/actions were pre-collected into
  // `componentInnerDeclarators` above so they are kept out of the top-level
  // element/task walks; `extractComponent` collects them as the Component's own
  // internal locators (classified root-scoped / static-childOf / document-scoped)
  // and `Task`-like actions.
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (var ci = 0; ci < node.declarations.length; ci++) {
      var cDeclarator = node.declarations[ci];
      const { component, error, warnings } = extractComponent(cDeclarator, filePath, source, constBindings);
      if (error) {
        result.warnings.push(error);
      }
      if (warnings && warnings.length > 0) {
        result.warnings.push.apply(result.warnings, warnings);
      }
      if (component) {
        result.components.push(component);
        result.type = 'pom';
      }
    }
  });

  // Walk the AST for Component_Instance declarations: const x = Component.in(root).
  // Collect each `.in(root)` binding into `result.instances` and build a lookup
  // map (instance variable name -> { component, root }) so component-action
  // invocations in test/automation bodies can be recognized and resolved during
  // step extraction. Each instance keeps its OWN root binding keyed by the
  // instance variable name, so two instances of the same Component bound to
  // different roots never collide (the flattener emits an independent per-instance
  // `scopeRoot` for each). Declarators inside a Component factory body are skipped
  // — `.in(root)` composition happens in tests/automations, not inside a factory.
  // Additive: for a component-free file this walk finds nothing and the lookup
  // map stays empty, so step extraction behaves exactly as before.
  // Build a lookup of locally-defined component action-name sets so a
  // component-action invocation can be validated against the actions the
  // Component actually declares (Requirement 3.4 Warn_And_Skip for unknown
  // actions). Components may be defined in another (imported) `*.com.ts` file, in
  // which case this file has no definition and the set is absent — the invocation
  // branch then stays best-effort (no skip) rather than falsely skipping.
  var componentActionNames = {};
  for (var cmi = 0; cmi < result.components.length; cmi++) {
    var cmComp = result.components[cmi];
    if (!cmComp || !cmComp.name) continue;
    var actionSet = new Set();
    if (Array.isArray(cmComp.actions)) {
      for (var cai = 0; cai < cmComp.actions.length; cai++) {
        var cmAction = cmComp.actions[cai];
        if (cmAction && typeof cmAction.name === 'string') {
          actionSet.add(cmAction.name);
        }
      }
    }
    componentActionNames[cmComp.name] = actionSet;
  }

  var componentInstances = new Map();
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (var ii = 0; ii < node.declarations.length; ii++) {
      var iDeclarator = node.declarations[ii];
      if (componentInnerDeclarators.has(iDeclarator)) continue;
      var instResult = extractComponentInstance(iDeclarator, filePath, result.warnings);
      if (instResult.instance) {
        result.instances.push(instResult.instance);
        // Key by instance variable name; keep each binding independent.
        componentInstances.set(instResult.instance.name, {
          component: instResult.instance.component,
          root: instResult.instance.root,
          actions: componentActionNames[instResult.instance.component],
        });
      }
    }
  });

  // Walk the AST for element declarations: const X = is.TAG.where(...).as('Label')
  // and XPath element declarations: const X = Element(xpath).as('Label') / is.ELEMENT(xpath).as('Label')
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (const declarator of node.declarations) {
      // Skip declarators that live inside a Component factory body — they belong
      // to the Component definition, not the file's top-level elements.
      if (componentInnerDeclarators.has(declarator)) continue;
      // Try tag-based element pattern first
      const { element, error } = extractElement(declarator, filePath, result.warnings, constBindings);
      if (error) {
        result.warnings.push(error);
      }
      if (element) {
        result.elements.push(element);
        result.type = 'pom';
        continue;
      }

      // Try XPath element pattern: Element(xpath).as('Label') / is.ELEMENT(xpath).as('Label')
      const { element: xpathElement, error: xpathError } = extractXPathElement(declarator, filePath);
      if (xpathError) {
        result.warnings.push(xpathError);
      }
      if (xpathElement) {
        result.elements.push(xpathElement);
        result.type = 'pom';
        continue;
      }

      // Check for bare XPath usage without .as() (only if neither pattern matched)
      if (!error && !xpathError) {
        const { error: bareError } = checkBareXPathElement(declarator, filePath);
        if (bareError) {
          result.warnings.push(bareError);
        }
      }
    }
  });

  // Walk the AST for Task declarations: const X = Task(fn).as('Label') / const X = Task(fn)
  //
  // Data resolution is lexically scoped to test/automation bodies. Task bodies
  // must NOT resolve bare identifiers (or their member chains) as data tokens:
  // a bare identifier inside a Task body is a param reference (`{{paramName}}`).
  // So task extraction is invoked with an EMPTY data-var map. Task INVOCATIONS
  // from a test/automation body are handled separately (extractTaskInvocationParams
  // receives the real dataVars via the test/automation extraction path), so
  // `login({ user: user.name })` still passes `{{data.user.name}}` as a param.
  var taskDataVars = new Map();
  walk(ast, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (const declarator of node.declarations) {
      // Skip declarators inside a Component factory body — a Component's
      // `Task`-like actions are collected as the Component's actions, not as
      // the file's top-level tasks.
      if (componentInnerDeclarators.has(declarator)) continue;
      const { task, error, warnings } = extractTask(declarator, filePath, source, declaredTaskNames, constBindings, taskDataVars, componentInstances);
      if (error) {
        result.warnings.push(error);
      }
      if (warnings) {
        result.warnings.push(...warnings);
      }
      if (task) {
        result.tasks.push(task);
        result.type = 'pom';
      }
    }
  });

  // Walk the AST for Test declarations: Test('name', fn)
  walk(ast, node => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (!callee || callee.type !== 'Identifier') return;

    if (callee.name === 'Test') {
      const { test, error, warnings } = extractTest(node, filePath, source, declaredTaskNames, constBindings, dataVars, componentInstances);
      if (error) {
        result.warnings.push(error);
      }
      if (warnings) {
        result.warnings.push(...warnings);
      }
      if (test) {
        result.tests.push(test);
        result.type = 'test';
      }
      return false; // don't recurse into Test() arguments
    }
  });

  // Walk the AST for Automation declarations: Automation('name', fn) or const X = Automation('name', fn)
  walk(ast, node => {
    // Pattern 1: Standalone call expression — Automation('name', fn)
    if (node.type === 'ExpressionStatement' && node.expression && node.expression.type === 'CallExpression') {
      var callExpr = node.expression;
      if (callExpr.callee && callExpr.callee.type === 'Identifier' && callExpr.callee.name === 'Automation') {
        var args = callExpr.arguments || [];
        var label = args.length >= 1 ? extractString(args[0]) : null;
        var fn = args.length >= 2 ? args[1] : null;
        var warnings = [];

        if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression')) {
          result.warnings.push({
            message: `Automation() at ${filePath}:${lineOf(callExpr)} requires a name and a function argument`,
            filePath,
            line: lineOf(callExpr),
          });
          return false;
        }

        // Extract param types from raw TypeScript source
        var params = [];
        if (rawSource) {
          var paramResult = extractAutomationParamTypes(rawSource, filePath);
          params = paramResult.params;
          if (paramResult.warnings.length > 0) {
            warnings.push.apply(warnings, paramResult.warnings);
          }
        }

        // Build tracked params set
        var trackedParams = new Set();
        for (var i = 0; i < params.length; i++) {
          trackedParams.add(params[i].name);
        }
        var fnParams = extractFnParams(fn.params);
        for (var j = 0; j < fnParams.length; j++) {
          trackedParams.add(fnParams[j]);
        }

        // Extract steps
        var steps = fn.body && fn.body.type === 'BlockStatement'
          ? extractSteps(fn.body, filePath, trackedParams, warnings, source, declaredTaskNames, constBindings, dataVars, componentInstances)
          : [];

        // Validation warnings
        if (!label) {
          warnings.push({
            message: `Automation at ${filePath}:${lineOf(callExpr)} is missing a name — a label string is required as the first argument`,
            filePath,
            line: lineOf(callExpr),
          });
        }
        if (params.length === 0) {
          warnings.push({
            message: `Automation '${label || '(unnamed)'}' at ${filePath}:${lineOf(callExpr)} has no parameters — consider using Test instead`,
            filePath,
            line: lineOf(callExpr),
          });
        }
        if (steps.length === 0) {
          warnings.push({
            message: `Automation '${label || '(unnamed)'}' at ${filePath}:${lineOf(callExpr)} has no recognizable steps`,
            filePath,
            line: lineOf(callExpr),
          });
        }

        if (warnings.length > 0) {
          result.warnings.push(...warnings);
        }

        result.automations.push({
          name: label || null,
          label: label || null,
          params: params,
          steps: steps,
          line: lineOf(callExpr),
        });

        return false;
      }
    }

    // Pattern 2: Variable declaration — const X = Automation('name', fn)
    if (node.type === 'VariableDeclaration') {
      for (const declarator of node.declarations) {
        const { automation, error, warnings } = extractAutomation(declarator, filePath, source, rawSource || null, declaredTaskNames, constBindings, dataVars, componentInstances);
        if (error) {
          result.warnings.push(error);
        }
        if (warnings) {
          result.warnings.push(...warnings);
        }
        if (automation) {
          result.automations.push(automation);
        }
      }
    }
  });

  return result;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = { parseFile, parseSource, extractElement, extractXPathElement, extractTask, extractTest, extractAutomation, extractComponent, extractComponentInstance, extractStep, extractElementRef, extractTableAccessor, normalizeCellSelector, resolveTarget, extractAssertRequestStep, extractApiCallStep, parseStatusCriterion, extractLiteralValue, extractRegexLiteral, extractIfStep, extractWhenStep, extractCondition, extractParamPath, resolveRhsReference, usesNewConditionConstruct, extractValueExpression, extractDateHelperCall, extractRuntimeTemplate, extractMatcherCall, extractAutomationParamTypes, parseDataDeclaration, unwrapDataCall, parseDataTemplate, buildConstBindings, buildEnumBindings, resolveConstMemberExpression, DAY_OFFSET_HELPERS, MONTH_BOUNDARY_HELPERS };

// Generic source mutation generators for safety / recall stress tests.
// Supports .ts/.tsx/.js/.jsx via TypeScript AST. Only mutations whose enclosing
// NAMED function is covered by the baseline suite are kept.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript');

export function scriptKindFor(fileName = 'x.js') {
  if (/\.tsx$/i.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.ts$/i.test(fileName)) return ts.ScriptKind.TS;
  if (/\.jsx$/i.test(fileName)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

export function parseSource(code, fileName) {
  return ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
}

// Top-level named function declarations / arrow-or-function-bound consts.
export function namedFunctions(sf) {
  const out = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) {
      out.push({ name: st.name.text, start: st.getStart(sf), end: st.getEnd() });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const init = d.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(d.name)) {
          out.push({ name: d.name.text, start: init.getStart(sf), end: init.getEnd() });
        }
      }
    }
  }
  return out;
}

export function enclosingFunction(funcs, pos) {
  return funcs
    .filter((f) => pos >= f.start && pos < f.end)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] || null;
}

function isPredicateLike(expr) {
  return ts.isCallExpression(expr) || ts.isBinaryExpression(expr) ||
    ts.isPrefixUnaryExpression(expr) || ts.isPropertyAccessExpression(expr);
}

// Generate candidate single-edit mutations inside covered named functions.
// ns: namespace recorded in coverage funcs (e.g. src/components/Foo.tsx)
// fileName: real file name used to choose the TS/JSX parser.
export function generateMutants(ns, code, coveredNames, operators, fileName = ns) {
  const sf = parseSource(code, fileName);
  const funcs = namedFunctions(sf);
  const candidates = [];
  const seen = new Set();

  const add = ({ start, end, replacement, operator, description, token = null }) => {
    if (!coveredNames || coveredNames.size === 0) return;
    const fn = enclosingFunction(funcs, start);
    if (!fn || !coveredNames.has(fn.name)) return;
    const mutated = code.slice(0, start) + replacement + code.slice(end);
    if (mutated === code) return;
    const key = `${start}:${end}:${replacement}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      file: ns, function: fn.name, operator, description,
      mutated_token: token,
      start, end, replacement, mutated_code: mutated,
    });
  };

  if (operators.includes('string')) {
    // 1) visible JSX text: >Some Visible Text<
    for (const m of code.matchAll(/>([A-Za-z][A-Za-z .!?']{2,40})</g)) {
      const token = m[1];
      const start = m.index + 1;
      add({ start, end: start + token.length, replacement: `${token} MUT`,
        operator: 'string_append', description: `可见文本 "${token}" -> "${token} MUT"`, token });
    }
    // 2) quoted UI/text string literals (skip attribute values like placeholder="...")
    for (const m of code.matchAll(/(['"`])([A-Za-z][A-Za-z .!?']{2,40})\1/g)) {
      const token = m[2];
      const before = code.slice(Math.max(0, m.index - 1), m.index);
      if (before === '=') continue;
      if (!token.includes(' ') && !/^[A-Z]/.test(token)) continue;
      const start = m.index + 1;
      add({ start, end: start + token.length, replacement: `${token} MUT`,
        operator: 'string_append', description: `字符串常量 "${token}" -> "${token} MUT"`, token });
    }
    // 3) common user-facing JSX attributes
    for (const m of code.matchAll(/\b(placeholder|aria-label|title|alt)=(["'])([A-Za-z][A-Za-z .!?']{2,40})\2/g)) {
      const token = m[3];
      const valueStart = m.index + m[0].indexOf(m[2] + token) + 1;
      add({ start: valueStart, end: valueStart + token.length, replacement: `${token} MUT`,
        operator: 'string_append', description: `${m[1]} "${token}" -> "${token} MUT"`, token });
    }
  }

  const visit = (node) => {
    if (operators.includes('condition')) {
      const invertCond = (cond, label) => {
        const text = cond.getText(sf);
        if (!text || text.length > 160) return;
        add({ start: cond.getStart(sf), end: cond.getEnd(), replacement: `!(${text})`,
          operator: 'condition_invert', description: `${label}反转: ${text} -> !(${text})`, token: text });
      };
      if (ts.isConditionalExpression(node)) invertCond(node.condition, '三目条件');
      if (ts.isIfStatement(node)) invertCond(node.expression, 'if 条件');
      if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && isPredicateLike(node.body)) {
        invertCond(node.body, '箭头谓词');
      }
    }
    if (operators.includes('return') && ts.isReturnStatement(node) && node.expression) {
      const expr = node.expression;
      const text = expr.getText(sf);
      add({ start: expr.getStart(sf), end: expr.getEnd(), replacement: "'MUT'",
        operator: 'return_value', description: `返回值替换: return ${text} -> return 'MUT'`, token: "'MUT'" });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return candidates;
}

// Syntax-check a mutated TS/TSX/JS file using transpile diagnostics.
export function syntaxOk(code, fileName) {
  const out = ts.transpileModule(code, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
      allowJs: true,
      isolatedModules: true,
    },
  });
  const errs = (out.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  return errs.length === 0;
}

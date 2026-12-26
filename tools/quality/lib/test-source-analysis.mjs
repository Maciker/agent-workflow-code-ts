/**
 * Reads a JavaScript or TypeScript test file and reports what it verifies: test cases, the
 * assertions inside each one, and the modifiers that stop a test from running or narrow the run.
 * With the TypeScript compiler available the file is parsed, so text inside strings or comments
 * is never mistaken for a test. Without it, a pattern scan of the raw text gives file-level counts.
 */
const TEST_CALLS = new Set(["it", "test", "specify", "bench"]);
const SUITE_CALLS = new Set(["describe", "suite", "context"]);
const SKIPPED_ALIASES = new Map([["xit", "it"], ["xtest", "test"], ["xspecify", "specify"], ["xdescribe", "describe"], ["xcontext", "context"]]);
const FOCUSED_ALIASES = new Map([["fit", "it"], ["fdescribe", "describe"], ["fcontext", "context"]]);
const SKIP_MODIFIERS = new Set(["skip", "todo", "skipIf", "runIf", "fixme", "fails", "failing"]);
const FOCUS_MODIFIERS = new Set(["only"]);
const TIMEOUT_MEMBERS = new Set(["setTimeout", "slow"]);
const NON_TEST_MEMBERS = new Set(["beforeEach", "afterEach", "beforeAll", "afterAll", "use", "step", "extend", "configure", "info", "expect"]);
const ASSERTION_EXPECT_MEMBERS = new Set(["soft", "poll", "element"]);
const ASSERTION_ROOTS = new Set(["assert", "expectTypeOf", "assertType"]);

export const ANALYZABLE_EXTENSIONS = Object.freeze([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export function isAnalyzableSource(filePath) {
  return ANALYZABLE_EXTENSIONS.some((extension) => filePath.endsWith(extension));
}

let cachedCompiler;

/** Returns the TypeScript compiler API, or null when it is not installed or text analysis is forced. */
export async function loadCompiler() {
  if (process.env.TEST_INTEGRITY_ANALYSIS === "text") return null;
  if (cachedCompiler !== undefined) return cachedCompiler;
  try {
    const module = await import("typescript");
    cachedCompiler = module.default ?? module;
  } catch {
    cachedCompiler = null;
  }
  return cachedCompiler;
}

function emptyAnalysis(mode) {
  return { mode, tests: [], comments: null, counts: { tests: 0, skipped: 0, focused: 0, assertions: 0, timeouts: 0 }, skippedLabels: [], focusedLabels: [] };
}

const countMatches = (text, pattern) => (text.match(pattern) ?? []).length;

function analyzeText(text) {
  const analysis = emptyAnalysis("text");
  // `(?<![.\w$])` keeps member calls such as `pattern.test(value)` out of the counts.
  analysis.counts = {
    tests: countMatches(text, /(?<![.\w$])(?:it|test|specify)(?:\.\w+)*\s*\(/g),
    skipped:
      countMatches(text, /(?<![.\w$])(?:it|test|describe|suite|context|specify)(?:\.\w+)*\.(?:skip|todo|skipIf|runIf|fixme|fails|failing)\b/g) +
      countMatches(text, /(?<![.\w$])x(?:it|test|describe|context|specify)\s*\(/g),
    focused:
      countMatches(text, /(?<![.\w$])(?:it|test|describe|suite|context|specify)(?:\.\w+)*\.only\b/g) +
      countMatches(text, /(?<![.\w$])f(?:it|describe|context)\s*\(/g),
    assertions:
      countMatches(text, /(?<![.\w$])expect(?:\.(?:soft|poll|element))?\s*\(/g) +
      countMatches(text, /(?<![.\w$])assert(?:\.\w+)*\s*\(/g) +
      countMatches(text, /\.should\b/g),
    timeouts: countMatches(text, /(?<![.\w$])(?:jest|test)\.(?:setTimeout|slow)\s*\(/g),
  };
  return analysis;
}

function scriptKind(ts, filePath) {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** `a.b.c` as ["a", "b", "c"]; null for anything that is not a plain member chain. */
function memberChain(ts, expression) {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression)) {
    const head = memberChain(ts, expression.expression);
    return head ? [...head, expression.name.text] : null;
  }
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
    const head = memberChain(ts, expression.expression);
    return head ? [...head, expression.argumentExpression.text] : null;
  }
  return null;
}

/** Resolves the callee of `it(...)`, `it.skip(...)`, `it.each(table)(...)` and `it.each\`table\`(...)`. */
function calleeChain(ts, call) {
  const callee = call.expression;
  if (ts.isCallExpression(callee)) return memberChain(ts, callee.expression);
  if (ts.isTaggedTemplateExpression(callee)) return memberChain(ts, callee.tag);
  return memberChain(ts, callee);
}

function classifyCall(chain) {
  const [root, ...members] = chain;
  const canonicalRoot = SKIPPED_ALIASES.get(root) ?? FOCUSED_ALIASES.get(root) ?? root;
  if (!TEST_CALLS.has(canonicalRoot) && !SUITE_CALLS.has(canonicalRoot)) return null;
  if (members.some((member) => TIMEOUT_MEMBERS.has(member))) return { kind: "timeout" };
  if (members.some((member) => NON_TEST_MEMBERS.has(member))) return null;
  return {
    kind: SUITE_CALLS.has(canonicalRoot) || members.includes("describe") ? "suite" : "test",
    skipped: SKIPPED_ALIASES.has(root) || members.some((member) => SKIP_MODIFIERS.has(member)),
    focused: FOCUSED_ALIASES.has(root) || members.some((member) => FOCUS_MODIFIERS.has(member)),
    label: chain.join("."),
  };
}

function isAssertionCall(ts, call) {
  const chain = memberChain(ts, call.expression);
  if (!chain) return false;
  const [root, ...members] = chain;
  if (root === "expect") return members.length === 0 || (members.length === 1 && ASSERTION_EXPECT_MEMBERS.has(members[0]));
  return ASSERTION_ROOTS.has(root);
}

function collectComments(ts, sourceFile, text) {
  const comments = new Map();
  const remember = (ranges) => {
    for (const range of ranges ?? []) comments.set(range.pos, text.slice(range.pos, range.end));
  };
  const visit = (node) => {
    remember(ts.getLeadingCommentRanges(text, node.getFullStart()));
    remember(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(sourceFile)) visit(child);
  };
  visit(sourceFile);
  return [...comments.entries()].sort((left, right) => left[0] - right[0]).map(([position, comment]) => ({
    line: sourceFile.getLineAndCharacterOfPosition(position).line + 1,
    text: comment,
  }));
}

function analyzeSyntax(ts, text, filePath) {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind(ts, filePath));
  const analysis = emptyAnalysis("ast");
  const usedKeys = new Map();
  const suiteTitles = [];
  let currentTest = null;
  let skippedSuites = 0;

  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const titleOf = (call) => {
    const first = call.arguments[0];
    return first && ts.isStringLiteralLike(first) ? first.text : null;
  };
  const uniqueKey = (title, line) => {
    const base = [...suiteTitles, title ?? `<dynamic title at line ${line}>`].join(" > ");
    const seen = (usedKeys.get(base) ?? 0) + 1;
    usedKeys.set(base, seen);
    return seen === 1 ? base : `${base} #${seen}`;
  };
  const visitChildren = (node) => ts.forEachChild(node, visit);

  function visitDefinition(call, classification) {
    const line = lineOf(call);
    const hasBody = call.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
    const title = titleOf(call);
    if (classification.skipped) {
      analysis.counts.skipped += 1;
      analysis.skippedLabels.push({ line, label: classification.label, title });
    }
    if (classification.focused) {
      analysis.counts.focused += 1;
      analysis.focusedLabels.push({ line, label: classification.label, title });
    }

    // `test.skip()` or `test.skip(({ browserName }) => ..., "reason")` inside a body disables the
    // enclosing test; it defines nothing.
    if (title === null && (!hasBody || classification.skipped)) {
      if (currentTest && classification.skipped) currentTest.skipped = true;
      visitChildren(call);
      return;
    }

    if (classification.kind === "suite") {
      suiteTitles.push(title ?? `<dynamic suite at line ${line}>`);
      if (classification.skipped) skippedSuites += 1;
      visitChildren(call);
      if (classification.skipped) skippedSuites -= 1;
      suiteTitles.pop();
      return;
    }

    const test = { key: uniqueKey(title, line), line, skipped: classification.skipped || skippedSuites > 0, focused: classification.focused, assertions: 0 };
    analysis.tests.push(test);
    analysis.counts.tests += 1;
    const enclosing = currentTest;
    currentTest = test;
    visitChildren(call);
    currentTest = enclosing;
  }

  function visit(node) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "should") {
      analysis.counts.assertions += 1;
      if (currentTest) currentTest.assertions += 1;
    }
    if (!ts.isCallExpression(node)) return visitChildren(node);

    if (isAssertionCall(ts, node)) {
      analysis.counts.assertions += 1;
      if (currentTest) currentTest.assertions += 1;
      return visitChildren(node);
    }

    // `it.each(table)` is only the first half of a definition: the outer call carries title and body.
    const isCurriedHalf = ts.isCallExpression(node.parent) && node.parent.expression === node;
    const chain = isCurriedHalf ? null : calleeChain(ts, node);
    const classification = chain ? classifyCall(chain) : null;
    if (!classification) {
      const direct = memberChain(ts, node.expression);
      if (direct && direct.join(".") === "jest.setTimeout") analysis.counts.timeouts += 1;
      return visitChildren(node);
    }
    if (classification.kind === "timeout") {
      analysis.counts.timeouts += 1;
      return visitChildren(node);
    }
    return visitDefinition(node, classification);
  }

  visit(sourceFile);
  analysis.comments = collectComments(ts, sourceFile, text);
  return analysis;
}

/**
 * Analyzes one version of a source file. `text` is null when the file does not exist at that
 * commit; the result is then an empty analysis so that additions and deletions compare cleanly.
 */
export function analyzeSource(ts, text, filePath) {
  if (text === null || text === undefined) return emptyAnalysis(ts ? "ast" : "text");
  if (!ts) return analyzeText(text);
  try {
    return analyzeSyntax(ts, text, filePath);
  } catch {
    return analyzeText(text);
  }
}

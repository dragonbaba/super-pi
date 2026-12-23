import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

test("authorization scanners and cache methods add no callbacks, promises or Buffer copies", () => {
  const targets = new Map([
    ["shell-analysis.ts", new Set(["analyzeShellSource", "get", "assertCurrent", "release", "markScanIncomplete", "observeMutation", "observeMutationTarget", "takeNativeTargets"])],
    ["native-mutations.ts", new Set(["inspectNativeShellMutations"])],
    ["shell-substitution.ts", new Set(["prepareShellAnalysis", "removeHeredocContinuations", "heredocDeclarationEnd", "collectHereDelimiters", "isShellWordBoundary", "isFunctionSubstitutionStart", "extractCommandSubstitutions", "commandSubstitutionEnd"])],
    ["core.ts", new Set(["inspectBashResourceLifecycle", "inspectLifecycleScript", "inspectHighRiskBashMutation", "inspectShellScript", "heredocScriptLanguages", "hasFunctionDeclaration", "shellHasAliasRisk", "hasUninspectableBashState", "uninspectableBashStateStart", "parseShellSegments", "literalProcessSources", "literalStoredScripts", "literalAdjacentSource", "literalPreviousAssignment", "literalEvalScript", "literalAliasSource", "addMutationPrimitive", "inspectEmbeddedCode", "inspectCodeCall", "inspectOutputRedirections", "inspectPowerShellRemove", "inspectWindowsRmdir", "inspectXargs", "collectPositionalTargets", "addPrimitive", "addTarget", "addResolvedTarget", "markUncertainScope", "markUnverifiable", "maskCodeStringsAndComments", "literalFirstArgument", "inspectFind"])],
    ["code-method-names.ts", new Set(["isCodeMethodNamePart", "hexDigit", "writeCodeMethodName", "writeEscapedNodeMethodKey", "nodeDeletionName", "nodeKeyTriviaEnd", "hasBracketReceiver", "keyWhitespace", "failedName", "decodeNodeName", "writeName"])],
    ["permission-bash.ts", new Set(["inspectScript", "inspectBashPermissionScope", "inspectKnownMutation", "markMutation", "markIncomplete", "markUncertainContext", "addResolvedTarget", "addTarget"])],
    ["shell-redirection.ts", new Set(["isShellOutputFileRedirection", "isShellFileDescriptor", "shellRedirectionLength", "hasUnsafeBashTestOperand", "isBashIntegerLiteral", "hasOnlySimpleQueryVariables", "isQueryVariableStart", "isQueryVariablePart", "isQueryVariableDigit", "isReadOnlySpecialParameter", "bashPipelinePrefixEnd", "bashTimeOptionsEnd", "isQuotedBashWord"])],
    ["readonly-find.ts", new Set(["findPredicateHasOperand", "isFindSearchRoot", "findFollowsLinks"])],
    ["sort-options.ts", new Set(["sortLongOption", "sortOptionRequiresValue", "sortHasTerminalOption"])],
    ["timeout-wrapper.ts", new Set(["parseTimeoutInvocation"])],
  ]);
  for (const name of ["hasUnsafeBashBuiltinOperand", "hasNonliteralBashSubscript", "skipRedirections", "afterLeadingRedirection"]) targets.get("core.ts")!.add(name);
  targets.get("core.ts")!.add("hasBareBashArithmeticCommand");
  targets.get("core.ts")!.add("shellSegmentsHaveAliasRisk");
  targets.get("code-method-names.ts")!.add("plainNodeDeletionName");
  targets.get("core.ts")!.add("findSearchRootIndex");
  targets.get("core.ts")!.add("nodeHasRecursiveOption");
  targets.get("core.ts")!.add("pythonPathArgumentOpen");
  targets.get("core.ts")!.add("coprocBodyIndex");
  for (const name of ["nodeIndirectCall", "nodeLiteralMethodKeyEnd", "isCodeWhitespace", "hasUninspectableEnvLauncher", "commandTokenIndex"]) targets.get("core.ts")!.add(name);
  for (const name of ["addPositionalTargets", "findSearchRootIndex", "inspectTokenBuffer", "inspectRsync", "isRemoteRsyncOperand", "inspectTarExtract", "chainTarDirectory"]) targets.get("permission-bash.ts")!.add(name);
  // Native PowerShell and cmd scripts: one cached token table per source, one word buffer per script.
  targets.get("permission-bash.ts")!.add("inspectWindowsScript");
  targets.get("core.ts")!.add("inspectWindowsShellScript");
  targets.get("shell-analysis.ts")!.add("windowsTable");
  targets.set("syntax/windows.ts", new Set(["lexWindowsScript", "windowsWordText", "fillWindowsSegment"]));
  targets.set("syntax/token-table.ts", new Set(["fillSegmentWords", "isNullDevice", "pushToken", "endSegment", "pushNested", "segmentStart"]));
  // Bash: one cached table per source, read by the lifecycle, mutation and scope scanners.
  for (const name of ["pushText", "closeSegment", "markSubshellClosed"]) targets.get("syntax/token-table.ts")!.add(name);
  targets.set("syntax/bash.ts", new Set(["lexBash", "clearHead", "pushWord", "bashWordText", "fillBashSegment", "newBashSegment"]));
  for (const name of ["bashTable", "table"]) targets.get("shell-analysis.ts")!.add(name);
  targets.get("core.ts")!.add("shellSegment");
  // One read-only judgment for Plan mode, the PowerShell scope and the host-restricted class, read from the same tables.
  targets.set("readonly-command.ts", new Set(["findNonReadOnlyShellSegment", "firstNonReader", "canShareShellReadLease", "findUnsafePowerShellSegment", "classifySegment", "isReadOnlyRedirection",
    "isDescriptor", "isAssignment", "hasFileProviderArguments", "hasSafeArguments", "isOutputOption", "isReadOnlyStructuredCommand", "isPrintOnlySed",
    "isLineRangePrint", "isNoEmitTsc", "isReadOnlyGit", "isReadOnlyGitAt", "isUnsafeGitArgument", "matchesLongOption", "isReadOnlyGitBranch", "hasBranchWriteFlag",
    "isReadOnlyGitRemote", "isReadOnlyGh", "classifyHostShellCommand", "commandTable", "isLiteralFileRedirection", "hasKnownFileCommandOptions", "hasPlainItemType",
    "shellRuleVerdict", "suggestShellRules", "prefixRule", "ruleWords", "isCommandPrefix", "strongerRuleVerdict", "dispatchedCommandStart", "matchCommandWords", "assignmentOperatorLength", "castPrefixLength", "wrapperOptions", "hasBashHeredoc", "dispatchedRuleVerdict", "findActionVerdict", "hashtableKey", "endsCaseArm", "closesCasePattern", "opensEmptyParens", "isQuoteCode", "isStringStart", "unquotedEquals", "rawValueQuoted", "isInvokedWord", "hasQuote", "hasStructuralBrace", "unquotedText", "isSwitchKeyword", "isDeclarationKeyword", "scriptOperandVerdict", "nestedScriptVerdict", "isLauncherSuffix", "envSplitWords", "powerShellLocationTarget"]));
  // Project rules (R4): built once per file version, matched without closures or temporary containers.
  targets.set("../project-permissions.ts", new Set(["foldCode", "foldWord", "wordMatches", "wordsMatch", "match", "hasShellRules", "hasRestrictiveShellRules", "toolDecision", "matchShellWords"]));
  // Sandbox command facts (R5): one tokenization, module tables and a reused word buffer.
  targets.set("sandbox-command.ts", new Set(["inspectSandboxCommand", "wordText", "inspectSegment", "programStart", "programName", "networkCommand", "isDriveAbsolute",
    "inspectScript", "fillWords", "scriptOperand", "assignmentEquals", "informational", "versionedPackage", "loopbackOnly", "isLoopbackHost", "explicitlyOffline", "searchPaths", "addSearchPath"]));
  for (const [file, names] of targets) {
    const source = ts.createSourceFile(file, readFileSync(`packages/coding-agent/src/core/shell-policy/${file}`, "utf8"), ts.ScriptTarget.Latest, true);
    const seen = new Set<string>();
    function audit(node: ts.Node): void {
      assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isAwaitExpression(node), false, node.getText(source));
      if (ts.isNewExpression(node)) assert.ok(!["Promise", "AbortController", "Buffer"].includes(node.expression.getText(source)));
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        assert.ok(!["then", "catch", "finally", "bind", "map", "filter", "flatMap"].includes(node.expression.name.text));
        assert.notEqual(node.expression.getText(source), "Buffer.from");
      }
      ts.forEachChild(node, audit);
    }
    function visit(node: ts.Node): void {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && names.has(node.name.getText(source)) && node.body) {
        seen.add(node.name.getText(source)); ts.forEachChild(node.body, audit);
      } else ts.forEachChild(node, visit);
    }
    visit(source);
    assert.deepEqual(seen, names, file);
  }
});

test("builtin and coproc checks use primitive state without source copies or temporary containers", () => {
  const source = ts.createSourceFile("core.ts", readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set(["hasUnsafeBashBuiltinOperand", "hasNonliteralBashSubscript", "skipRedirections", "afterLeadingRedirection", "coprocBodyIndex", "hasUninspectableEnvLauncher"]), seen = new Set<string>();
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node), false, node.getText(source));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) assert.ok(["charCodeAt", "startsWith", "includes", "test", "has"].includes(node.expression.name.text), node.getText(source));
    ts.forEachChild(node, audit);
  }
  for (const statement of source.statements) if (ts.isFunctionDeclaration(statement) && statement.name && names.has(statement.name.text)) {
    seen.add(statement.name.text); ts.forEachChild(statement.body!, audit);
  }
  assert.deepEqual(seen, names);
  for (const name of ["inspectLifecycleScript"]) {
    const caller = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
    assert.ok(caller?.getText(source).includes("hasUninspectableEnvLauncher("), `${name} must share the env uncertainty condition`);
  }
});

test("sort terminal preflight adds no source copies or temporary containers", () => {
  const source = ts.createSourceFile("sort-options.ts", readFileSync("packages/coding-agent/src/core/shell-policy/sort-options.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const helper = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "sortHasTerminalOption");
  assert.ok(helper && ts.isFunctionDeclaration(helper));
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node), false, node.getText(source));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) assert.ok(["charCodeAt", "startsWith", "indexOf"].includes(node.expression.name.text), node.getText(source));
    ts.forEachChild(node, audit);
  }
  ts.forEachChild(helper.body!, audit);
});

test("Python deletion matchers remain module literals without per-call construction", () => {
  const source = ts.createSourceFile("regex.ts", readFileSync("packages/coding-agent/src/core/shell-policy/regex.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set(["PYTHON_RMTREE_PATTERN", "PYTHON_UNLINK_PATTERN"]), seen = new Set<string>();
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
    if (names.has(declaration.name.getText(source))) { assert.ok(declaration.initializer && ts.isRegularExpressionLiteral(declaration.initializer)); seen.add(declaration.name.getText(source)); }
  }
  assert.deepEqual(seen, names);
  const core = ts.createSourceFile("core.ts", readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const scan = core.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "inspectCodeCall");
  assert.ok(scan && ts.isFunctionDeclaration(scan));
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isRegularExpressionLiteral(node) || ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node), false, node.getText(core));
    ts.forEachChild(node, audit);
  }
  ts.forEachChild(scan.body!, audit);
});

test("interpreter call helpers allocate no per-call regexes, strings or containers", () => {
  const source = ts.createSourceFile("core.ts", readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set(["nodeIndirectCall", "nodeLiteralMethodKeyEnd", "isCodeWhitespace"]), seen = new Set<string>();
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateExpression(node), false, node.getText(source));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) assert.ok(["charCodeAt", "endsWith", "test"].includes(node.expression.name.text), node.getText(source));
    ts.forEachChild(node, audit);
  }
  for (const statement of source.statements) if (ts.isFunctionDeclaration(statement) && statement.name && names.has(statement.name.text)) { seen.add(statement.name.text); ts.forEachChild(statement.body!, audit); }
  assert.deepEqual(seen, names);
  for (const file of ["core.ts", "permission-bash.ts"]) assert.ok(readFileSync(`packages/coding-agent/src/core/shell-policy/${file}`, "utf8").includes("PYTHON_COMMAND_PATTERN.test("));
  for (const file of ["core.ts", "permission-bash.ts"]) assert.ok(readFileSync(`packages/coding-agent/src/core/shell-policy/${file}`, "utf8").includes("NODE_COMMAND_PATTERN.test("));
  assert.equal(readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8").includes("PYTHON_COMMANDS"), false);
  assert.equal(readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8").includes("NODE_COMMANDS"), false);
});

test("method-name ASCII helpers contain no string construction or per-call allocation", () => {
  const source = ts.createSourceFile("code-method-names.ts", readFileSync("packages/coding-agent/src/core/shell-policy/code-method-names.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set(["isCodeMethodNamePart", "hexDigit", "nodeDeletionName", "keyWhitespace", "failedName", "writeName"]), seen = new Set<string>();
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateExpression(node) || ts.isCallExpression(node), false, node.getText(source));
    ts.forEachChild(node, audit);
  }
  for (const statement of source.statements) if (ts.isFunctionDeclaration(statement) && statement.name && names.has(statement.name.text)) { seen.add(statement.name.text); ts.forEachChild(statement.body!, audit); }
  assert.deepEqual(seen, names);
  const literal = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "plainNodeDeletionName");
  assert.ok(literal && ts.isFunctionDeclaration(literal));
  function auditLiteral(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateExpression(node), false, node.getText(source));
    if (ts.isCallExpression(node)) assert.ok(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "startsWith", node.getText(source));
    ts.forEachChild(node, auditLiteral);
  }
  ts.forEachChild(literal.body!, auditLiteral);
});

test("Node call-boundary checks allocate no source copies or temporary containers", () => {
  const source = ts.createSourceFile("core.ts", readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const helper = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "nodeHasRecursiveOption");
  assert.ok(helper && ts.isFunctionDeclaration(helper));
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node), false, node.getText(source));
    if (ts.isCallExpression(node)) assert.ok(ts.isPropertyAccessExpression(node.expression) && ["charCodeAt", "test"].includes(node.expression.name.text), node.getText(source));
    ts.forEachChild(node, audit);
  }
  ts.forEachChild(helper.body!, audit);
});

test("Python unlink receiver checks allocate no source copies or temporary containers", () => {
  const source = ts.createSourceFile("core.ts", readFileSync("packages/coding-agent/src/core/shell-policy/core.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const helper = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "pythonPathArgumentOpen");
  assert.ok(helper && ts.isFunctionDeclaration(helper));
  function audit(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node), false, node.getText(source));
    if (ts.isCallExpression(node)) assert.ok(ts.isPropertyAccessExpression(node.expression) && ["charCodeAt", "endsWith"].includes(node.expression.name.text), node.getText(source));
    ts.forEachChild(node, audit);
  }
  ts.forEachChild(helper.body!, audit);
});

test("builtin heredoc gate allocates no AST, source copy, container or callback", () => {
  const file = "packages/coding-agent/src/core/tools/shell-heredoc-gate.ts";
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set(["shellHeredocKind", "scanHeredocSyntax", "classifyBoundedBody"]), seen = new Set<string>();
  function audit(node: ts.Node): void {
    assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isTemplateExpression(node) || ts.isRegularExpressionLiteral(node), false, node.getText(source));
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee)) assert.ok(["charCodeAt", "startsWith"].includes(callee.name.text), node.getText(source));
      else assert.ok(names.has(callee.getText(source)), node.getText(source));
    }
    ts.forEachChild(node, audit);
  }
  for (const statement of source.statements) if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
    assert.ok(names.has(statement.name.text)); seen.add(statement.name.text); ts.forEachChild(statement.body, audit);
  }
  assert.deepEqual(seen, names);
});

test("continued heredoc decision adds only primitive locals in the existing scan", () => {
  const file = "packages/coding-agent/src/core/shell-policy/shell-substitution.ts";
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const prepare = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "prepareShellAnalysis") as ts.FunctionDeclaration;
  const loop = prepare.body!.statements.find(ts.isForStatement)!;
  const statements = (loop.statement as ts.Block).statements;
  const start = statements.findIndex(node => ts.isIfStatement(node) && node.expression.getText(source) === 'c !== "<"');
  const end = statements.findIndex((node, index) => index > start && ts.isExpressionStatement(node) && node.expression.getText(source) === "hasHeredoc = true");
  assert.ok(start >= 0 && end > start);
  function primitive(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateExpression(node), false, node.getText(source));
    if (ts.isCallExpression(node)) assert.ok(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "charCodeAt", node.getText(source));
    ts.forEachChild(node, primitive);
  }
  for (let index = start; index < end; index++) primitive(statements[index]!);
});

test("function-boundary and CR decisions add no source copies or temporary objects", () => {
  const file = "packages/coding-agent/src/core/shell-policy/shell-substitution.ts";
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  let prefix = 0, crLoop = 0, guardedLegacyCopies = 0;
  function primitive(node: ts.Node): void {
    assert.equal(ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node), false, node.getText(source));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) assert.equal(node.expression.name.text, "charCodeAt", node.getText(source));
    ts.forEachChild(node, primitive);
  }
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "isFunctionSubstitutionStart") { prefix++; ts.forEachChild(node.body!, primitive); }
    if (ts.isForStatement(node) && node.condition?.getText(source) === "cursor < contentEnd") { crLoop++; primitive(node.statement); }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "slice") {
      let parent: ts.Node | undefined = node.parent, guarded = false;
      while (parent && !ts.isFunctionDeclaration(parent)) {
        if (ts.isIfStatement(parent) && parent.expression.getText(source) === "!functionBody") guarded = true;
        parent = parent.parent;
      }
      if (parent && ts.isFunctionDeclaration(parent) && parent.name?.text === "commandSubstitutionEnd") { assert.equal(guarded, true); guardedLegacyCopies++; }
    }
    ts.forEachChild(node, visit);
  }
  visit(source); assert.equal(prefix, 1); assert.equal(crLoop, 1); assert.equal(guardedLegacyCopies, 1);
});

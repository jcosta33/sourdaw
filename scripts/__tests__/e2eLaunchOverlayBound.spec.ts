import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { isPlaywrightCollected } from '../vitestCollectionPatterns';

/**
 * `tests/e2e/e2eUtils.ts` declares that every spec waiting for the launch
 * overlay to appear owes `LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS`. Playwright
 * owns `tests/e2e/`, so Vitest collects this census from `scripts/__tests__/`
 * and reads exactly the files Playwright collects through the TypeScript
 * parser. A wait is judged by the locator it waits on, resolved through `const`
 * aliases in their own scope, so comments, strings, sibling tests, and child
 * locators of the overlay never count as overlay waits.
 */
const repositoryRoot = resolve(import.meta.dirname, '../..');
const e2eDirectory = join(repositoryRoot, 'tests/e2e');
const E2E_PATH_PREFIX = 'tests/e2e';
const BOUND_NAME = 'LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS';
const OVERLAY_LABEL = 'Sourdaw — start a project';
const OVERLAY_LABEL_CONSTANT = 'LAUNCH_SCREEN_NAME';
const ALIAS_DEPTH_LIMIT = 8;
const DISAPPEARANCE_STATES = new Set(['hidden', 'detached']);
const UNRESOLVED_OPTIONS = '<unresolved options>';

type OverlayWait = { line: number; timeout: string | undefined };
type FirstPaintArgument = { line: number; milliseconds: number };
type SourceAnalysis = { waits: OverlayWait[]; firstPaintArguments: FirstPaintArgument[] };
type WaitOptions = { options: ts.Expression | undefined };

function createCheckedSource(text: string, fileName: string): { sourceFile: ts.SourceFile; checker: ts.TypeChecker } {
    const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, languageVersion, ...rest) => {
        if (name === fileName) {
            return ts.createSourceFile(name, text, languageVersion, true);
        }
        return read(name, languageVersion, ...rest);
    };
    const program = ts.createProgram([fileName], options, host);
    const sourceFile = program.getSourceFile(fileName);
    if (sourceFile === undefined) {
        throw new Error(`${fileName} did not parse`);
    }
    return { sourceFile, checker: program.getTypeChecker() };
}

function unwrap(expression: ts.Expression): ts.Expression {
    if (
        ts.isParenthesizedExpression(expression) ||
        ts.isAwaitExpression(expression) ||
        ts.isNonNullExpression(expression) ||
        ts.isAsExpression(expression) ||
        ts.isSatisfiesExpression(expression)
    ) {
        return unwrap(expression.expression);
    }
    return expression;
}

function isOverlayLabel(expression: ts.Expression | undefined): boolean {
    if (expression === undefined) {
        return false;
    }
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
        return expression.text === OVERLAY_LABEL;
    }
    return ts.isIdentifier(expression) && expression.text === OVERLAY_LABEL_CONSTANT;
}

function namedPropertyValue(property: ts.ObjectLiteralElementLike, name: string): ts.Expression | undefined {
    if (
        ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
        property.name.text === name
    ) {
        return property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) {
        return property.name;
    }
    return undefined;
}

function propertyInitializer(options: ts.Expression | undefined, name: string): ts.Expression | undefined {
    if (options === undefined || !ts.isObjectLiteralExpression(options)) {
        return undefined;
    }
    for (const property of options.properties) {
        const value = namedPropertyValue(property, name);
        if (value !== undefined) {
            return value;
        }
    }
    return undefined;
}

function constInitializerOf(identifier: ts.Identifier, checker: ts.TypeChecker): ts.Expression | undefined {
    let symbol = checker.getSymbolAtLocation(identifier);
    if (ts.isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier) {
        symbol = checker.getShorthandAssignmentValueSymbol(identifier.parent);
    }
    const declaration = symbol?.declarations?.[0];
    if (
        declaration === undefined ||
        !ts.isVariableDeclaration(declaration) ||
        (declaration.parent.flags & ts.NodeFlags.Const) === 0
    ) {
        return undefined;
    }
    return declaration.initializer;
}

/**
 * The overlay locator is `getByLabel(<label>)` or `getByRole(<role>, { name:
 * <label> })` on any receiver, or a `const` bound to one in its own scope. A
 * locator chained after the overlay (`.locator(...)`, `.getByRole(...)`) is a
 * child, not the overlay.
 */
function isOverlayLocator(expression: ts.Expression, checker: ts.TypeChecker, depth = 0): boolean {
    const subject = unwrap(expression);
    if (ts.isIdentifier(subject)) {
        const initializer = constInitializerOf(subject, checker);
        return (
            depth < ALIAS_DEPTH_LIMIT && initializer !== undefined && isOverlayLocator(initializer, checker, depth + 1)
        );
    }
    if (!ts.isCallExpression(subject) || !ts.isPropertyAccessExpression(subject.expression)) {
        return false;
    }
    const method = subject.expression.name.text;
    if (method === 'getByLabel') {
        return isOverlayLabel(subject.arguments[0]);
    }
    if (method === 'getByRole') {
        return isOverlayLabel(propertyInitializer(subject.arguments[1], 'name'));
    }
    return false;
}

function isExpectCall(expression: ts.Expression): expression is ts.CallExpression {
    return (
        ts.isCallExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === 'expect'
    );
}

function containsNode(node: ts.Node, predicate: (candidate: ts.Node) => boolean): boolean {
    return predicate(node) || ts.forEachChild(node, (child) => containsNode(child, predicate) || undefined) === true;
}

function pollsOverlayVisibility(callback: ts.Expression | undefined, checker: ts.TypeChecker): boolean {
    if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        return false;
    }
    return containsNode(
        callback.body,
        (node) =>
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'isVisible' &&
            isOverlayLocator(node.expression.expression, checker)
    );
}

function resolveConstExpression(
    expression: ts.Expression | undefined,
    checker: ts.TypeChecker,
    depth = 0
): ts.Expression | undefined {
    if (expression === undefined) {
        return undefined;
    }
    const subject = unwrap(expression);
    if (ts.isIdentifier(subject)) {
        if (depth >= ALIAS_DEPTH_LIMIT) {
            return undefined;
        }
        const initializer = constInitializerOf(subject, checker);
        if (initializer === undefined) {
            return undefined;
        }
        return resolveConstExpression(initializer, checker, depth + 1);
    }
    return subject;
}

function objectPropertyOf(
    options: ts.Expression | undefined,
    name: string,
    checker: ts.TypeChecker,
    depth = 0
): ts.Expression | undefined {
    if (depth >= ALIAS_DEPTH_LIMIT) {
        return undefined;
    }
    const subject = resolveConstExpression(options, checker, depth);
    if (subject === undefined || !ts.isObjectLiteralExpression(subject)) {
        return undefined;
    }
    let value: ts.Expression | undefined;
    for (const property of subject.properties) {
        if (ts.isSpreadAssignment(property)) {
            value = objectPropertyOf(property.expression, name, checker, depth + 1) ?? value;
        } else {
            value = namedPropertyValue(property, name) ?? value;
        }
    }
    return value;
}

function resolveTimeoutText(
    expression: ts.Expression,
    checker: ts.TypeChecker,
    sourceFile: ts.SourceFile,
    depth = 0
): string {
    const resolvesToBound = (candidate: ts.Expression, remainingDepth: number): boolean => {
        const subject = unwrap(candidate);
        if (!ts.isIdentifier(subject)) {
            return false;
        }
        if (subject.text === BOUND_NAME) {
            return true;
        }
        if (remainingDepth >= ALIAS_DEPTH_LIMIT) {
            return false;
        }
        const initializer = constInitializerOf(subject, checker);
        return initializer !== undefined && resolvesToBound(initializer, remainingDepth + 1);
    };
    if (resolvesToBound(expression, depth)) {
        return BOUND_NAME;
    }
    return expression.getText(sourceFile);
}

function waitsForDisappearance(options: ts.Expression | undefined, checker: ts.TypeChecker): boolean {
    const state = resolveConstExpression(objectPropertyOf(options, 'state', checker), checker);
    return state !== undefined && ts.isStringLiteralLike(state) && DISAPPEARANCE_STATES.has(state.text);
}

/**
 * The timeout an options argument carries, as source text. Options reached
 * through a `const` or an object spread are followed; options the census cannot
 * resolve to an object literal read as `UNRESOLVED_OPTIONS`, never as "no
 * explicit timeout".
 */
function timeoutOf(
    options: ts.Expression | undefined,
    checker: ts.TypeChecker,
    sourceFile: ts.SourceFile,
    depth = 0
): string | undefined {
    if (options === undefined) {
        return undefined;
    }
    const subject = unwrap(options);
    if (ts.isIdentifier(subject)) {
        const initializer = constInitializerOf(subject, checker);
        if (depth >= ALIAS_DEPTH_LIMIT || initializer === undefined) {
            return UNRESOLVED_OPTIONS;
        }
        return timeoutOf(initializer, checker, sourceFile, depth + 1);
    }
    if (!ts.isObjectLiteralExpression(subject)) {
        return UNRESOLVED_OPTIONS;
    }
    let timeout: string | undefined;
    for (const property of subject.properties) {
        if (ts.isSpreadAssignment(property)) {
            timeout = timeoutOf(property.expression, checker, sourceFile, depth + 1) ?? timeout;
        } else {
            const value = namedPropertyValue(property, 'timeout');
            if (value !== undefined) {
                timeout = resolveTimeoutText(value, checker, sourceFile, depth);
            }
        }
    }
    return timeout;
}

function callbackPollsNegated(callback: ts.Expression | undefined): boolean {
    if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        return false;
    }
    let returned: ts.Expression | undefined;
    if (ts.isArrowFunction(callback) && !ts.isBlock(callback.body)) {
        returned = callback.body;
    } else if (
        ts.isBlock(callback.body) &&
        callback.body.statements.length === 1 &&
        ts.isReturnStatement(callback.body.statements[0])
    ) {
        returned = callback.body.statements[0].expression;
    } else {
        return false;
    }
    let negated = false;
    let current: ts.Expression | undefined;
    if (returned !== undefined) {
        current = unwrap(returned);
    }
    while (
        current !== undefined &&
        ts.isPrefixUnaryExpression(current) &&
        current.operator === ts.SyntaxKind.ExclamationToken
    ) {
        negated = !negated;
        current = unwrap(current.operand);
    }
    return negated;
}

function chainAssertsDisappearance(root: ts.Node, callbackNegated: boolean): boolean {
    let notNegated = false;
    let node: ts.Node = root;
    while (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
        const access: ts.PropertyAccessExpression = node.parent;
        if (access.name.text === 'not') {
            notNegated = true;
            node = access;
            continue;
        }
        const matcher = access.parent;
        if (!ts.isCallExpression(matcher) || matcher.expression !== access) {
            return !callbackNegated && notNegated;
        }
        let expected: ts.Expression | undefined;
        if (matcher.arguments[0] !== undefined) {
            expected = unwrap(matcher.arguments[0]);
        }
        const matchesFalse =
            access.name.text === 'toBeFalsy' ||
            ((access.name.text === 'toBe' || access.name.text === 'toEqual' || access.name.text === 'toStrictEqual') &&
                expected?.kind === ts.SyntaxKind.FalseKeyword);
        const matchesTrue =
            access.name.text === 'toBeTruthy' ||
            ((access.name.text === 'toBe' || access.name.text === 'toEqual' || access.name.text === 'toStrictEqual') &&
                expected?.kind === ts.SyntaxKind.TrueKeyword);
        if (callbackNegated) {
            return notNegated ? matchesFalse : matchesTrue;
        }
        return notNegated || matchesFalse;
    }
    return !callbackNegated && notNegated;
}

function collectIdentifierUsages(
    scope: ts.Node,
    symbol: ts.Symbol,
    declarationName: ts.Identifier,
    checker: ts.TypeChecker,
    usages: ts.Identifier[]
): void {
    ts.forEachChild(scope, (child) => {
        if (ts.isIdentifier(child) && child !== declarationName && checker.getSymbolAtLocation(child) === symbol) {
            usages.push(child);
        }
        collectIdentifierUsages(child, symbol, declarationName, checker, usages);
    });
}

/**
 * `expect.poll(...)` reads as an appearance wait unless its terminal matcher
 * asserts the overlay is gone: any `.not`, `.toBe(false)`, `.toEqual(false)`,
 * `.toStrictEqual(false)`, or `.toBeFalsy()` (and the inverted polarity when
 * the callback itself negates `isVisible()`). A poll with no terminal matcher,
 * or one the census does not recognise, stays judged.
 */
function pollAssertsDisappearance(poll: ts.CallExpression, checker: ts.TypeChecker, callbackNegated: boolean): boolean {
    if (ts.isPropertyAccessExpression(poll.parent) && poll.parent.expression === poll) {
        return chainAssertsDisappearance(poll, callbackNegated);
    }
    let wrapped: ts.Node = poll;
    while (
        ts.isParenthesizedExpression(wrapped.parent) ||
        ts.isNonNullExpression(wrapped.parent) ||
        ts.isAsExpression(wrapped.parent) ||
        ts.isSatisfiesExpression(wrapped.parent)
    ) {
        wrapped = wrapped.parent;
    }
    if (
        ts.isVariableDeclaration(wrapped.parent) &&
        wrapped.parent.initializer === wrapped &&
        (wrapped.parent.parent.flags & ts.NodeFlags.Const) !== 0 &&
        ts.isIdentifier(wrapped.parent.name)
    ) {
        const declarationName = wrapped.parent.name;
        const symbol = checker.getSymbolAtLocation(declarationName);
        if (symbol === undefined) {
            return false;
        }
        let scope: ts.Node | undefined = wrapped.parent.parent;
        while (scope !== undefined && !ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isModuleBlock(scope)) {
            scope = scope.parent;
        }
        if (scope === undefined) {
            return false;
        }
        const usages: ts.Identifier[] = [];
        collectIdentifierUsages(scope, symbol, declarationName, checker, usages);
        if (usages.length === 0) {
            return false;
        }
        return usages.every((usage) => chainAssertsDisappearance(usage, callbackNegated));
    }
    return false;
}

/**
 * The three first-paint forms: `expect(<overlay>).toBeVisible(opts)`,
 * `<overlay>.waitFor(opts)` for the visible state, and `expect.poll(() =>
 * <overlay>.isVisible(), opts)`. Disappearance matchers, states, and poll
 * outcomes are not waits for the overlay to appear, and are not judged.
 */
function describeFirstPaintWait(call: ts.CallExpression, checker: ts.TypeChecker): WaitOptions | undefined {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) {
        return undefined;
    }
    const method = callee.name.text;
    if (method === 'toBeVisible') {
        const subject = callee.expression;
        const target = isExpectCall(subject) ? subject.arguments[0] : undefined;
        if (target === undefined || !isOverlayLocator(target, checker)) {
            return undefined;
        }
        const visible = resolveConstExpression(objectPropertyOf(call.arguments[0], 'visible', checker), checker);
        if (visible?.kind === ts.SyntaxKind.FalseKeyword) {
            return undefined;
        }
        return { options: call.arguments[0] };
    }
    if (method === 'waitFor') {
        const appears = !waitsForDisappearance(call.arguments[0], checker);
        return appears && isOverlayLocator(callee.expression, checker) ? { options: call.arguments[0] } : undefined;
    }
    if (method === 'poll') {
        const isExpectPoll = ts.isIdentifier(callee.expression) && callee.expression.text === 'expect';
        if (
            !isExpectPoll ||
            !pollsOverlayVisibility(call.arguments[0], checker) ||
            pollAssertsDisappearance(call, checker, callbackPollsNegated(call.arguments[0]))
        ) {
            return undefined;
        }
        return { options: call.arguments[1] };
    }
    return undefined;
}

function firstPaintArgumentOf(node: ts.Node): number | undefined {
    if (
        !ts.isPropertyAssignment(node) ||
        !ts.isIdentifier(node.name) ||
        node.name.text !== 'firstPaintTimeoutMs' ||
        !ts.isNumericLiteral(node.initializer)
    ) {
        return undefined;
    }
    return Number(node.initializer.text.replaceAll('_', ''));
}

function analyzeSource(text: string, fileName: string): SourceAnalysis {
    const { sourceFile, checker } = createCheckedSource(text, fileName);
    const lineOf = (node: ts.Node): number =>
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const waits: OverlayWait[] = [];
    const firstPaintArguments: FirstPaintArgument[] = [];

    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            const wait = describeFirstPaintWait(node, checker);
            if (wait !== undefined) {
                waits.push({
                    line: lineOf(node),
                    timeout: timeoutOf(wait.options, checker, sourceFile),
                });
            }
        }
        const milliseconds = firstPaintArgumentOf(node);
        if (milliseconds !== undefined) {
            firstPaintArguments.push({ line: lineOf(node), milliseconds });
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    return { waits, firstPaintArguments };
}

/** An explicit timeout on a judged wait must be the shared bound; no timeout rides the suite ceiling. */
function waitsOffTheBound(waits: OverlayWait[]): OverlayWait[] {
    return waits.filter((wait) => wait.timeout !== undefined && wait.timeout !== BOUND_NAME);
}

/** The repository-relative paths Playwright collects out of a list of paths. */
function selectPlaywrightCollected(paths: string[]): string[] {
    return paths.filter((path) => isPlaywrightCollected(path));
}

function listE2ePaths(): string[] {
    return readdirSync(e2eDirectory, { recursive: true, encoding: 'utf8' }).map(
        (path) => `${E2E_PATH_PREFIX}/${path.replaceAll('\\', '/')}`
    );
}

function readBoundMilliseconds(): number {
    const declaration = new RegExp(`export const ${BOUND_NAME} = ([\\d_]+);`).exec(
        readFileSync(join(e2eDirectory, 'e2eUtils.ts'), 'utf8')
    );
    expect(declaration, `${BOUND_NAME} declaration in e2eUtils.ts`).not.toBeNull();
    return Number((declaration?.[1] ?? '').replaceAll('_', ''));
}

function scanSpecs() {
    return selectPlaywrightCollected(listE2ePaths()).map((file) => ({
        file,
        ...analyzeSource(readFileSync(join(repositoryRoot, file), 'utf8'), file),
    }));
}

function analyzeSynthetic(...lines: string[]): SourceAnalysis {
    return analyzeSource(lines.join('\n'), 'synthetic.spec.ts');
}

describe('launch overlay first-paint bound', () => {
    const scanned = scanSpecs();

    it('finds the overlay waits and launch arguments the census exists to hold', () => {
        const filesWithWaits = scanned.filter((entry) => entry.waits.length > 0).map((entry) => entry.file);
        const filesWithBoundedWaits = scanned
            .filter((entry) => entry.waits.some((wait) => wait.timeout === BOUND_NAME))
            .map((entry) => entry.file);
        const filesWithLaunchArguments = scanned
            .filter((entry) => entry.firstPaintArguments.length > 0)
            .map((entry) => entry.file);

        // smoke.spec.ts opens its initial project through launch_new_project,
        // which bypasses the overlay and has no direct waits or first-paint
        // options. Its separate project-reopen flow still uses the bounded
        // wait_for_launch_first_paint helper.
        expect(filesWithWaits).toEqual(
            expect.arrayContaining([
                'tests/e2e/launchFlows.spec.ts',
                'tests/e2e/promptBarCancelRecentTestId.spec.ts',
                'tests/e2e/statusBarResponsive.spec.ts',
            ])
        );
        expect(filesWithBoundedWaits).toEqual(
            expect.arrayContaining([
                'tests/e2e/exportAudioEvidence.spec.ts',
                'tests/e2e/promptBarCancelRecentTestId.spec.ts',
                'tests/e2e/statusBarResponsive.spec.ts',
            ])
        );
        expect(filesWithLaunchArguments).toEqual(
            expect.arrayContaining(['tests/e2e/browserAiAdmittedPresentation.spec.ts'])
        );

        const smoke = scanned.find((entry) => entry.file === 'tests/e2e/smoke.spec.ts');
        expect(smoke).toMatchObject({ waits: [], firstPaintArguments: [] });

        const admittedPresentation = scanned.find(
            (entry) => entry.file === 'tests/e2e/browserAiAdmittedPresentation.spec.ts'
        );
        expect(admittedPresentation?.firstPaintArguments.map((argument) => argument.milliseconds)).toContain(90_000);
    });

    it('gives every explicit overlay wait the shared first-paint bound', () => {
        const offenders = scanned.flatMap((entry) =>
            waitsOffTheBound(entry.waits).map((wait) => `${entry.file}:${wait.line} timeout: ${wait.timeout}`)
        );

        expect(offenders).toEqual([]);
    });

    it('keeps launch_new_project_via_ui first-paint bounds at or above the shared one', () => {
        const bound = readBoundMilliseconds();
        const offenders = scanned.flatMap((entry) =>
            entry.firstPaintArguments
                .filter((argument) => argument.milliseconds < bound)
                .map((argument) => `${entry.file}:${argument.line} firstPaintTimeoutMs: ${argument.milliseconds}`)
        );

        expect(offenders).toEqual([]);
    });

    describe('file selection', () => {
        it('scans exactly the paths Playwright collects, including .test.ts files', () => {
            expect(
                selectPlaywrightCollected([
                    'tests/e2e/smoke.spec.ts',
                    'tests/e2e/legacyFlow.test.ts',
                    'tests/e2e/nested/deepFlow.spec.ts',
                    'tests/e2e/e2eUtils.ts',
                    'tests/e2e/firstPaintWarmup.ts',
                    'tests/e2e/__tests__/helper.spec.ts',
                    'tests/e2e/nested',
                ])
            ).toEqual(['tests/e2e/smoke.spec.ts', 'tests/e2e/legacyFlow.test.ts', 'tests/e2e/nested/deepFlow.spec.ts']);
        });

        it('lists every collected spec in the e2e directory', () => {
            const collected = scanned.map((entry) => entry.file);

            expect(collected).toContain('tests/e2e/smoke.spec.ts');
            expect(collected).not.toContain('tests/e2e/e2eUtils.ts');
        });
    });

    describe('wait detection', () => {
        it('flags a short timeout on a label passed as LAUNCH_SCREEN_NAME', () => {
            const { waits } = analyzeSynthetic(
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({',
                '    timeout: 5_000,',
                '});'
            );

            expect(waitsOffTheBound(waits)).toEqual([{ line: 1, timeout: '5_000' }]);
        });

        it('flags a short timeout on a label written as a template literal', () => {
            const { waits } = analyzeSynthetic(
                'await page.getByLabel(`Sourdaw — start a project`).waitFor({ timeout: 5_000 });',
                "await expect(page.getByRole('dialog', { name: `Sourdaw — start a project` })).toBeVisible({ timeout: 5_000 });"
            );

            expect(waitsOffTheBound(waits).map((wait) => wait.timeout)).toEqual(['5_000', '5_000']);
        });

        it('flags a short timeout on an expect.poll over isVisible', () => {
            const { waits } = analyzeSynthetic(
                "const overlay = page.getByLabel('Sourdaw — start a project');",
                'await expect.poll(async () => (await overlay.isVisible()), { timeout: 5_000 }).toBe(true);'
            );

            expect(waitsOffTheBound(waits)).toEqual([{ line: 2, timeout: '5_000' }]);
        });

        it('flags a short timeout reached through a frame locator', () => {
            const { waits } = analyzeSynthetic(
                "const frame = page.frameLocator('iframe');",
                'await expect(frame.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ timeout: 5_000 });'
            );

            expect(waitsOffTheBound(waits)).toEqual([{ line: 2, timeout: '5_000' }]);
        });

        it('flags a short timeout through an alias declared in the same test', () => {
            const { waits } = analyzeSynthetic(
                "test('opens', async ({ page }) => {",
                '    const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                '    await expect(overlay).toBeVisible({ timeout: 5_000 });',
                '    await overlay.waitFor({ state: "visible", timeout: 5_000 });',
                '});'
            );

            expect(waitsOffTheBound(waits).map((wait) => wait.line)).toEqual([3, 4]);
        });

        it('flags a short timeout passed through an options variable', () => {
            const { waits } = analyzeSynthetic(
                'const opts = { timeout: 5_000 };',
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible(opts);',
                'const nested = { ...opts };',
                'await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor({ ...nested, state: "visible" });'
            );

            expect(waitsOffTheBound(waits)).toEqual([
                { line: 2, timeout: '5_000' },
                { line: 4, timeout: '5_000' },
            ]);
        });

        it('accepts the shared bound passed through an options variable', () => {
            const { waits } = analyzeSynthetic(
                'const opts = { timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS };',
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible(opts);',
                'const ceiling = { state: "visible" } as const;',
                'await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor(ceiling);'
            );

            expect(waits).toHaveLength(2);
            expect(waitsOffTheBound(waits)).toEqual([]);
        });

        it('keeps a same-named options variable in a sibling test bound to its own object', () => {
            const { waits } = analyzeSynthetic(
                "test('first', async ({ page }) => {",
                '    const opts = { timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS };',
                '    await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible(opts);',
                '});',
                "test('second', async ({ page }) => {",
                '    const opts = { timeout: 5_000 };',
                '    await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible(opts);',
                '});'
            );

            expect(waitsOffTheBound(waits)).toEqual([{ line: 7, timeout: '5_000' }]);
        });

        it('flags options the census cannot resolve to an object literal', () => {
            const { waits } = analyzeSynthetic(
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible(launchOptions());',
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ ...unknownOptions });',
                'let reassigned = { timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS };',
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible(reassigned);',
                'async function waitForLaunch(page, options) {',
                '    await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor(options);',
                '}'
            );

            expect(waitsOffTheBound(waits).map((wait) => wait.timeout)).toEqual([
                '<unresolved options>',
                '<unresolved options>',
                '<unresolved options>',
                '<unresolved options>',
            ]);
        });

        it('accepts the shared bound and the suite ceiling', () => {
            const { waits } = analyzeSynthetic(
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS });',
                'await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor({ state: "visible" });'
            );

            expect(waits).toHaveLength(2);
            expect(waitsOffTheBound(waits)).toEqual([]);
        });

        it('ignores a comment or string naming the label above an unrelated short wait', () => {
            const { waits } = analyzeSynthetic(
                '// Sourdaw — start a project appears first; LAUNCH_SCREEN_NAME is the label.',
                "const note = 'Sourdaw — start a project';",
                'await expect(page.locator("#other")).toBeVisible({ timeout: 5_000 });'
            );

            expect(waits).toEqual([]);
        });

        it('keeps a same-named const in a sibling test bound to its own locator', () => {
            const { waits } = analyzeSynthetic(
                "test('first', async ({ page }) => {",
                '    const screen = page.getByLabel(LAUNCH_SCREEN_NAME);',
                '    await expect(screen).toBeVisible();',
                '});',
                "test('second', async ({ page }) => {",
                "    const screen = page.getByRole('button', { name: 'Play' });",
                '    await expect(screen).toBeVisible({ timeout: 5_000 });',
                '});'
            );

            expect(waits).toEqual([{ line: 3, timeout: undefined }]);
        });

        it('does not judge an unrelated wait inside an overlay isVisible branch', () => {
            const { waits } = analyzeSynthetic(
                "const overlay = page.getByLabel('Sourdaw — start a project');",
                'if (await overlay.isVisible()) {',
                "    await expect(page.getByRole('button', { name: 'Play' })).toBeVisible({ timeout: 5_000 });",
                '}'
            );

            expect(waits).toEqual([]);
        });

        it('does not judge a wait on a child locator of the overlay', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                "await expect(overlay.getByRole('button', { name: 'New' })).toBeVisible({ timeout: 5_000 });",
                "await overlay.locator('#launch-new-project').waitFor({ timeout: 5_000 });"
            );

            expect(waits).toEqual([]);
        });

        it('does not judge waits for the overlay to disappear', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'await expect(overlay).toBeHidden({ timeout: 5_000 });',
                'await expect(overlay).not.toBeVisible({ timeout: 5_000 });',
                'await expect(overlay).toHaveCount(0, { timeout: 5_000 });',
                "await overlay.waitFor({ state: 'hidden', timeout: 5_000 });",
                "await overlay.waitFor({ state: 'detached', timeout: 5_000 });"
            );

            expect(waits).toEqual([]);
        });

        it('does not judge an expect.poll that waits for the overlay to disappear', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toBe(false);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toBeFalsy();',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).not.toBe(true);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).not.toBeTruthy();'
            );

            expect(waits).toEqual([]);
        });

        it('judges an expect.poll whose terminal matcher asserts the overlay is visible', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toBe(true);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toBeTruthy();'
            );

            expect(waitsOffTheBound(waits).map((wait) => wait.line)).toEqual([2, 3]);
        });

        it('keeps judging an expect.poll with no terminal matcher or an unrecognised one', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'const pending = expect.poll(() => overlay.isVisible(), { timeout: 5_000 });',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toEqual(expected);'
            );

            expect(waitsOffTheBound(waits).map((wait) => wait.line)).toEqual([2, 3]);
        });

        it('accepts shorthand and aliased timeouts bound to the shared bound', () => {
            const { waits } = analyzeSynthetic(
                'const timeout = LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS;',
                'const boundAlias = LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS;',
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ timeout });',
                'await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor({ timeout: boundAlias });'
            );

            expect(waits).toHaveLength(2);
            expect(waitsOffTheBound(waits)).toEqual([]);
        });

        it('flags shorthand and aliased short timeouts with their original source text', () => {
            const { waits } = analyzeSynthetic(
                'const SHORT_MS = 5_000;',
                'const timeout = 5_000;',
                'await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ timeout: SHORT_MS });',
                'await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor({ timeout });'
            );

            expect(waitsOffTheBound(waits)).toEqual([
                { line: 3, timeout: 'SHORT_MS' },
                { line: 4, timeout: 'timeout' },
            ]);
        });

        it('flags quoted timeout keys', () => {
            const { waits } = analyzeSynthetic(
                "await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ 'timeout': 5_000 });",
                'await page.getByLabel(LAUNCH_SCREEN_NAME).waitFor({ "timeout": 5_000 });'
            );

            expect(waitsOffTheBound(waits)).toEqual([
                { line: 1, timeout: '5_000' },
                { line: 2, timeout: '5_000' },
            ]);
        });

        it('does not judge disappearance waitFor calls with non-inline state', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                "const hiddenState = 'hidden';",
                "const hiddenOpts = { state: 'hidden', timeout: 5_000 };",
                "await overlay.waitFor({ state: 'hidden' as const, timeout: 5_000 });",
                'await overlay.waitFor({ state: hiddenState });',
                'await overlay.waitFor(hiddenOpts);'
            );

            expect(waits).toEqual([]);
        });

        it('does not judge toBeVisible with visible set to false', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'const opts = { visible: false, timeout: 5_000 };',
                'await expect(overlay).toBeVisible({ visible: false, timeout: 5_000 });',
                'await expect(overlay).toBeVisible(opts);'
            );

            expect(waits).toEqual([]);
        });

        it('does not judge disappearance polls using toEqual, toStrictEqual, negated callbacks, or const pollers', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toEqual(false);',
                'await expect.poll(() => overlay.isVisible(), { timeout: 5_000 }).toStrictEqual(false);',
                'await expect.poll(async () => !(await overlay.isVisible()), { timeout: 5_000 }).toBe(true);',
                'const poller = expect.poll(() => overlay.isVisible(), { timeout: 5_000 });',
                'await poller.toBe(false);'
            );

            expect(waits).toEqual([]);
        });

        it('judges a negated expect.poll callback asserting false', () => {
            const { waits } = analyzeSynthetic(
                'const overlay = page.getByLabel(LAUNCH_SCREEN_NAME);',
                'await expect.poll(async () => !(await overlay.isVisible()), { timeout: 5_000 }).toBe(false);'
            );

            expect(waitsOffTheBound(waits)).toEqual([{ line: 2, timeout: '5_000' }]);
        });

        it('reads the first-paint argument of launch_new_project from code, not comments', () => {
            const { firstPaintArguments } = analyzeSynthetic(
                '// firstPaintTimeoutMs: 1_000 is the old value',
                'await openNewProject(page, { firstPaintTimeoutMs: 90_000 });'
            );

            expect(firstPaintArguments).toEqual([{ line: 2, milliseconds: 90_000 }]);
        });
    });
});

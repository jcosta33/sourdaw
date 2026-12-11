import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

import ts from 'typescript';
import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, type YAMLMap } from 'yaml';

import { git, parseChangedRecords, SELECTION_INPUTS, type ChangedRecord } from './prValidationScopeCheckout.ts';

export const VALIDATION_WORKFLOW = '.github/workflows/validation.yml';

const SNAPSHOT = 'scripts/__tests__/fixtures/health-gate-workflows.snapshot.json';
const STATIC_JOBS = new Set(['static', 'lint', 'boundaries']);
const JOB_KEYS = new Set(['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'steps']);
const RUN_STEP_KEYS = new Set(['name', 'run', 'if', 'env', 'timeout-minutes']);
const WORKFLOW_KEYS = new Set(['name', 'on', 'permissions', 'env', 'jobs']);
const CALL_KEYS = new Set(['inputs', 'outputs']);
const BROWSER_SOURCE_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'json'];
const BROWSER_SOURCE_PATHS = [
    ...['src', 'public', 'tests', 'electron'].flatMap((directory) =>
        BROWSER_SOURCE_EXTENSIONS.map((extension) => `:(glob)${directory}/**/*.${extension}`)
    ),
    ':(icase,glob)scripts/*e2e*',
    '*playwright.config.*',
    '*vite.config.*',
    'tsconfig.json',
    'tsconfig.app.json',
    'tsconfig.e2e.json',
];
const HTML_SOURCE_PATHS = [':(icase)*.html', ':(icase)*.htm'];
const SCRIPTS_DIRECTORY = '(^|[^[:alnum:]_-])scripts';
const SCRIPT_QUOTE = '["\'`]';
const AMBIGUOUS_SCRIPT_REFERENCE = [
    `${SCRIPTS_DIRECTORY}/(check|(c|ch|che|chec)([^[:alnum:]_./-]|$))`,
    `${SCRIPTS_DIRECTORY}/[^"'\`[:space:]]*[][?*{}$\\\\]`,
    `${SCRIPTS_DIRECTORY}(/?["']|[$])`,
    `${SCRIPT_QUOTE}([.][.]?/|/)+scripts/?${SCRIPT_QUOTE}`,
].join('|');
const CHECKER = /^node (scripts\/check[A-Z][a-zA-Z0-9]*\.ts)$/;
const PACKAGE_CHECK =
    /^pnpm (?:run )?(?:deps:validate|lint(?::full)?|typecheck(?::(?:test|scripts|e2e|electron))?|test:(?:barrel-mocks|collection-scope|command-schema|health-gates|release-inventory)|wasm:verify)$/;
const UNIT_CHECK =
    /^pnpm (?:run )?test:run (?:scripts|src)\/[\w./-]+\.spec\.ts(?: -t '[\w -]+')?(?: --maxWorkers=[12])?$/;
const FORMAT_CHECK = /^pnpm exec prettier --check(?: (?:[\w.][\w./-]*|"[\w.][\w./,{}*?-]*"))+$/;

function hasKnownKeys(map: YAMLMap, allowed: ReadonlySet<string>): boolean {
    return map.items.every(({ key }) => isScalar(key) && typeof key.value === 'string' && allowed.has(key.value));
}

function isOrdinaryCommand(command: string): boolean {
    return (
        command === 'node scripts/prLintScope.ts' ||
        [CHECKER, PACKAGE_CHECK, UNIT_CHECK, FORMAT_CHECK].some((pattern) => pattern.test(command))
    );
}

function isUnambiguousYaml(node: unknown): boolean {
    if (isAlias(node) || (isNode(node) && (node.anchor || node.tag))) {
        return false;
    }
    if (isSeq(node)) {
        return node.items.every(isUnambiguousYaml);
    }
    if (!isMap(node)) {
        return true;
    }
    const keys = new Set<string>();
    for (const { key, value } of node.items) {
        if (!isScalar(key) || typeof key.value !== 'string' || !isUnambiguousYaml(key) || !isUnambiguousYaml(value)) {
            return false;
        }
        const name = key.value.toLowerCase();
        if (name === '<<' || keys.has(name)) {
            return false;
        }
        keys.add(name);
    }
    return true;
}

function readWorkflow(source: string): YAMLMap | undefined {
    if (source.includes('\uFFFD')) {
        return undefined;
    }
    const parsed = parseDocument(source, { strict: true, stringKeys: true, uniqueKeys: true });
    const { contents, directives } = parsed;
    if (
        parsed.errors.length > 0 ||
        parsed.warnings.length > 0 ||
        directives.docStart ||
        directives.docEnd ||
        !isMap(contents) ||
        contents.flow ||
        !hasKnownKeys(contents, WORKFLOW_KEYS)
    ) {
        return undefined;
    }
    return isUnambiguousYaml(contents) ? contents : undefined;
}

function staticResultsOnlyReachGate(jobs: YAMLMap): boolean {
    return jobs.items.every(({ key, value }) => {
        if (!isScalar(key) || !isMap(value)) {
            return false;
        }
        if (key.value === 'validation-gate' || !value.has('needs')) {
            return true;
        }
        const needs = value.get('needs', true);
        const dependencies = isSeq(needs) ? needs.items : [needs];
        return dependencies.every(
            (dependency) =>
                isScalar(dependency) &&
                typeof dependency.value === 'string' &&
                /^[a-zA-Z_][\w-]*$/.test(dependency.value) &&
                !STATIC_JOBS.has(dependency.value.toLowerCase())
        );
    });
}

function onlyDecideExposesOutputs(workflow: YAMLMap): boolean {
    const triggers = workflow.get('on', true);
    if (!isMap(triggers) || triggers.items.length !== 1) {
        return false;
    }
    const call = triggers.get('workflow_call', true);
    if (!isMap(call) || !hasKnownKeys(call, CALL_KEYS)) {
        return false;
    }
    const outputs = call.get('outputs', true);
    return (
        isMap(outputs) &&
        outputs.items.every(({ value: output }) => {
            const value = isMap(output) ? output.get('value') : undefined;
            return typeof value === 'string' && /^\$\{\{ jobs\.decide\.outputs\.[\w-]+ \}\}$/.test(value);
        })
    );
}

type Command = { start: number; end: number; value: string };

function readCommand(source: string, step: unknown): Command | undefined {
    if (!isMap(step) || step.flow || !hasKnownKeys(step, RUN_STEP_KEYS) || typeof step.get('name') !== 'string') {
        return undefined;
    }
    const run = step.get('run', true);
    if (!isScalar(run) || run.type !== 'PLAIN' || typeof run.value !== 'string' || !run.range) {
        return undefined;
    }
    const [start, end] = run.range;
    const line = source.lastIndexOf('\n', start - 1) + 1;
    if (
        source.slice(line, start) !== '        run: ' ||
        source.slice(start, end) !== run.value ||
        !isOrdinaryCommand(run.value)
    ) {
        return undefined;
    }
    return { start, end, value: run.value };
}

function staticCommands(source: string): Command[] | undefined {
    const workflow = readWorkflow(source);
    if (!workflow || !onlyDecideExposesOutputs(workflow)) {
        return undefined;
    }
    const jobs = workflow.get('jobs', true);
    const permissions = workflow.get('permissions', true);
    if (
        !isMap(jobs) ||
        !staticResultsOnlyReachGate(jobs) ||
        !isMap(permissions) ||
        permissions.items.length !== 2 ||
        permissions.get('contents') !== 'read' ||
        permissions.get('pull-requests') !== 'read'
    ) {
        return undefined;
    }
    const commands: Command[] = [];
    for (const name of STATIC_JOBS) {
        const job = jobs.get(name, true);
        if (
            !isMap(job) ||
            job.flow ||
            !hasKnownKeys(job, JOB_KEYS) ||
            job.get('needs') !== 'decide' ||
            job.get('runs-on') !== 'ubuntu-latest'
        ) {
            continue;
        }
        const steps = job.get('steps', true);
        if (!isSeq(steps) || steps.flow) {
            continue;
        }
        for (const step of steps.items) {
            const command = readCommand(source, step);
            if (command) {
                commands.push(command);
            }
        }
    }
    return commands.sort((left, right) => left.start - right.start);
}

function workflowFragments(source: string, commands: readonly Command[]): string[] {
    let cursor = 0;
    const fragments = commands.map(({ start, end }) => {
        const fragment = source.slice(cursor, start);
        cursor = end;
        return fragment;
    });
    fragments.push(source.slice(cursor));
    return fragments;
}

/** Match the original file byte for byte outside ordinary run scalars in independent jobs. */
export function changedStaticCheckers(before: string, after: string): Set<string> | undefined {
    if (before === after) {
        return undefined;
    }
    const previous = staticCommands(before);
    const current = staticCommands(after);
    if (
        !previous ||
        !current ||
        !isDeepStrictEqual(workflowFragments(before, previous), workflowFragments(after, current))
    ) {
        return undefined;
    }
    const checkers = new Set<string>();
    for (const [index, command] of current.entries()) {
        const script = CHECKER.exec(command.value)?.[1];
        if (script !== undefined && command.value !== previous[index]?.value) {
            checkers.add(script);
        }
    }
    return checkers;
}

function isRegularBlob(root: string, revision: string, path: string): boolean {
    const tree = git(root, ['ls-tree', revision, '--', path]);
    const tab = tree.indexOf('\t');
    return /^100644 blob [a-f0-9]{40}$/.test(tree.slice(0, tab)) && tree.slice(tab + 1) === `${path}\n`;
}

function checkerSpec(path: string): string {
    return path.replace('scripts/', 'scripts/__tests__/').replace(/\.ts$/, '.spec.ts');
}

function checkoutHasNoMatch(
    root: string,
    revision: string,
    mode: '-E' | '-F',
    pattern: string,
    paths: readonly string[]
): boolean {
    const result = spawnSync('git', ['grep', '--quiet', '-I', mode, '-e', pattern, revision, '--', ...paths], {
        cwd: root,
    });
    return result.status === 1;
}

function containsAddition(node: ts.Node): boolean {
    return (
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
        ts.forEachChild(node, containsAddition) === true
    );
}

function hasConcatenatedImport(path: string, contents: string): boolean {
    const source = ts.createSourceFile(path, contents, ts.ScriptTarget.Latest);
    const visit = (node: ts.Node): boolean => {
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const argument = node.arguments[0];
            if (argument && containsAddition(argument)) {
                return true;
            }
        }
        return ts.forEachChild(node, visit) === true;
    };
    return visit(source);
}

function hasConcatenatedHtmlImport(contents: string): boolean {
    const tags = contents.matchAll(/<script\b(?:[^>'"]|'[^']*'|"[^"]*")*>([\s\S]*?)<\/script\s*>/gi);
    return [...tags].some(([, script]) => script !== undefined && hasConcatenatedImport('inline.js', script));
}

function checkoutHasNoConcatenatedImports(root: string, revision: string): boolean {
    const candidates = spawnSync(
        'git',
        [
            'grep',
            '-lzI',
            '--all-match',
            '-E',
            '-e',
            '(^|[^[:alnum:]_$])import[[:space:]]*([(/]|$)',
            '-e',
            '[+]',
            revision,
            '--',
            ...BROWSER_SOURCE_PATHS,
            ...HTML_SOURCE_PATHS,
        ],
        { cwd: root, encoding: 'utf8' }
    );
    if (candidates.status === 1) {
        return true;
    }
    if (candidates.status !== 0) {
        return false;
    }
    const files = candidates.stdout.split('\0');
    if (files.pop() !== '' || files.length === 0) {
        return false;
    }
    const prefix = `${revision}:`;
    return files.every((file) => {
        if (!file.startsWith(prefix)) {
            return false;
        }
        const path = file.slice(prefix.length);
        const contents = git(root, ['show', file]);
        return /\.html?$/i.test(path) ? !hasConcatenatedHtmlImport(contents) : !hasConcatenatedImport(path, contents);
    });
}

function isDedicatedChecker(root: string, revision: string, path: string): boolean {
    const stem = path.slice('scripts/'.length, -'.ts'.length);
    const allowed = [VALIDATION_WORKFLOW, SNAPSHOT, path, checkerSpec(path)];
    const exclusions = allowed.map((item) => `:(exclude,literal)${item}`);
    return checkoutHasNoMatch(root, revision, '-F', stem, exclusions);
}

function allowedCompanions(
    root: string,
    checkout: string,
    companions: ChangedRecord[],
    checkers: ReadonlySet<string>
): boolean {
    const added = companions.filter(({ status, path }) => status === 'A' && checkers.has(path));
    const specs = new Set(added.map(({ path }) => checkerSpec(path)));
    const allowed = companions.every(
        ({ path, status }) =>
            (status === 'A' && checkers.has(path)) ||
            (path === SNAPSHOT && status === 'M') ||
            (specs.has(path) && (status === 'A' || status === 'M'))
    );
    if (!allowed || added.length === 0) {
        return allowed;
    }
    // Computed loads may omit the checker name. Veto HTML scripts-directory references and visible
    // checker prefixes, globs, templates, or directory paths in browser source and config.
    return (
        checkoutHasNoMatch(root, checkout, '-E', `${SCRIPTS_DIRECTORY}([^[:alnum:]_-]|$)`, HTML_SOURCE_PATHS) &&
        checkoutHasNoMatch(root, checkout, '-E', AMBIGUOUS_SCRIPT_REFERENCE, BROWSER_SOURCE_PATHS) &&
        // Parse direct import arguments to catch split strings without inferring values through other code.
        checkoutHasNoConcatenatedImports(root, checkout) &&
        added.every(({ path }) => isDedicatedChecker(root, checkout, path))
    );
}

/** A mixed or unproven workflow edit keeps the existing full browser route. */
export function hasIsolatedValidationCommandChange(
    root: string,
    { firstParent, checkout, diff }: { firstParent: string; checkout: string; diff: string }
): boolean {
    try {
        const records = parseChangedRecords(diff);
        const workflow = records.find(({ path }) => path === VALIDATION_WORKFLOW);
        if (workflow?.status !== 'M' || git(root, ['merge-base', firstParent, checkout]).trim() !== firstParent) {
            return false;
        }
        if (
            git(root, ['status', '--porcelain', '--untracked-files=no']) !== '' ||
            git(root, [
                'status',
                '--porcelain',
                '--untracked-files=all',
                '--',
                '.github',
                'scripts',
                ...SELECTION_INPUTS,
            ]) !== '' ||
            !isRegularBlob(root, checkout, VALIDATION_WORKFLOW) ||
            !isRegularBlob(root, firstParent, VALIDATION_WORKFLOW)
        ) {
            return false;
        }
        const before = git(root, ['show', `${firstParent}:${VALIDATION_WORKFLOW}`]);
        const after = git(root, ['show', `${checkout}:${VALIDATION_WORKFLOW}`]);
        const checkers = changedStaticCheckers(before, after);
        const companions = records.filter((record) => record !== workflow);
        return (
            checkers !== undefined &&
            allowedCompanions(root, checkout, companions, checkers) &&
            companions.every(
                ({ path, status }) =>
                    isRegularBlob(root, checkout, path) && (status === 'A' || isRegularBlob(root, firstParent, path))
            )
        );
    } catch {
        return false;
    }
}

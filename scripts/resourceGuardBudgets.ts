import { posix, win32 } from 'node:path';

export type ResourceProfile = 'focused' | 'broad' | 'extended';

export const profiles: Record<ResourceProfile, { maxRssBytes: number; timeoutMs: number }> = {
    focused: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 10 * 60_000 },
    broad: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 30 * 60_000 },
    extended: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 60 * 60_000 },
};

const focusedSingleSpecBudgetBytes = 3072 * 1024 ** 2;

// Budgets sized above peaks measured under the guard on this repository.
const measuredScriptBudgets = new Map<string, number>([
    // A cold private frozen install peaked at 2057 MiB under the guard.
    ['install', 2304 * 1024 ** 2],
    // A dependency add peaked at 2360 MiB under the guard.
    ['add', 3072 * 1024 ** 2],
    // Directory lints peaked at 4528, 5787 and 6010 MiB under the guard; one was killed at 6184 MiB still climbing.
    ['lint', 7168 * 1024 ** 2],
    // lint:fix runs the same lint pipeline with --fix, so it carries the same budget.
    ['lint:fix', 7168 * 1024 ** 2],
    // A full lint (node scripts/runLint.ts --full) peaked at 6201 MiB under the guard.
    ['lint:full', 6500 * 1024 ** 2],
    // The agent campaign harness and acceptance corpora specs run together peaked at 6794 MiB.
    ['test:run', 7680 * 1024 ** 2],
    // A focused single-crate cargo:test filter peaked at about 4710 MiB under the guard.
    ['cargo:test', 5632 * 1024 ** 2],
    ['test:command-schema', 2 * 1024 ** 3],
    // A guarded pnpm typecheck peaked at 4101 MiB under the guard.
    ['typecheck', 4864 * 1024 ** 2],
    // A guarded pnpm typecheck:test on main peaked at 8574 MiB under the guard on 2026-12-18.
    ['typecheck:test', 10240 * 1024 ** 2],
    // A single-worker targeted browser diagnostic peaked at 7034 MiB under the guard.
    ['test:e2e', 8 * 1024 ** 3],
    ['test:e2e:browser-ai-webgpu-admission', 5.5 * 1024 ** 3],
    // A guarded pnpm deps:validate peaked at 8001 MiB phys_footprint on 2026-12-25 (RSS read 4567-5438 MiB under macOS swap).
    ['deps:validate', 9472 * 1024 ** 2],
]);

const measuredExecToolBudgets = new Map<string, number>([
    // A focused pnpm exec eslint invocation over seven files peaked at 4015 MiB.
    ['eslint', 4608 * 1024 ** 2],
]);

// The shared E2E build peaked at 4559 MiB under the guard.
const sharedE2eBuildBudgetBytes = 5632 * 1024 ** 2;

const heavyVitestSpecBasenames = new Set<string>([
    'agentSystemAcceptance.spec.ts',
    'mixRecipeRenderLaw.spec.ts',
    'exportStreamingMemory.spec.tsx',
    'oxlintPluginMigration.spec.ts',
]);

const heavyVitestSpecBasenamesLower = new Set(Array.from(heavyVitestSpecBasenames, (name) => name.toLowerCase()));

// The most memory any admitted command can reserve.
export const largestGrantableRssBytes = Math.max(
    ...Object.values(profiles).map((profile) => profile.maxRssBytes),
    ...measuredScriptBudgets.values(),
    ...measuredExecToolBudgets.values(),
    sharedE2eBuildBudgetBytes
);

const pnpmOptionsWithArgument = new Set(['-C', '--dir', '-F', '--filter', '--filter-prod', '--reporter', '--loglevel']);

const WINDOWS_DRIVE_PATH = /^(?:(?:\\\\|\/\/)\?[\\/])?[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH =
    /^(?:\\\\|\/\/)(?:\?[\\/]UNC[\\/])?(?![.?][\\/])(?!\.\.[\\/])[^\\/]+[\\/](?!\.\.?[\\/])[^\\/]+[\\/]/i;
const WINDOWS_PNPM_LAUNCHERS = new Set(['pnpm', 'pnpm.cmd', 'pnpm.exe']);

function isPnpmLauncher(command: string): boolean {
    if (command === 'pnpm') {
        return true;
    }
    if (command.length === 0 || command.endsWith('/') || command.endsWith('\\')) {
        return false;
    }
    if (WINDOWS_DRIVE_PATH.test(command) || WINDOWS_UNC_PATH.test(command)) {
        return WINDOWS_PNPM_LAUNCHERS.has(win32.basename(command).toLowerCase());
    }
    if (!command.startsWith('//') && posix.isAbsolute(command)) {
        return posix.basename(command) === 'pnpm';
    }
    return false;
}

const heavyVitestLongFlags = new Set([
    '--coverage',
    '--related',
    '--changed',
    '--ui',
    '--open',
    '--typecheck',
    '--benchmark',
    '--browser',
    '--watch',
]);

const vitestValueFlags = new Set([
    '-t',
    '--testNamePattern',
    '--test-name-pattern',
    '-r',
    '--root',
    '-c',
    '--config',
    '--reporter',
    '--outputFile',
    '--output-file',
    '-p',
    '--project',
    '--pool',
    '--maxWorkers',
    '--max-workers',
    '--minWorkers',
    '--min-workers',
    '--maxConcurrency',
    '--max-concurrency',
    '--testTimeout',
    '--test-timeout',
    '--hookTimeout',
    '--hook-timeout',
    '--teardownTimeout',
    '--teardown-timeout',
    '--bail',
    '--shard',
    '--retry',
    '--sequence',
    '--environment',
    '--dir',
    '--mode',
    '--exclude',
    '--include',
    '--grep',
]);

const vitestOptionalValueFlags = new Set([
    '-u',
    '--update',
    '--api',
    '--inspect',
    '--inspect-brk',
    '--inspectBrk',
    '--silent',
]);

const vitestBooleanFlags = new Set([
    '--run',
    '--no-watch',
    '--verbose',
    '--passWithNoTests',
    '--no-file-parallelism',
    '--fileParallelism',
    '--isolate',
    '--no-isolate',
    '--globals',
    '--clearCache',
    '--color',
    '--no-color',
    '--hideSkippedTests',
    '--allowOnly',
    '--expandSnapshotDiff',
    '--printConsoleTrace',
    '--disableConsoleIntercept',
    '--no-coverage',
]);

const anchoredPathPrefixes = ['src/', 'scripts/', 'electron/', 'tests/', '/'];
const windowsDrivePrefix = /^[a-zA-Z]:\//;
const vitestGlobMetacharacters = /[*?[\]{}]/;
const vitestSpecBasename = /^[^/]+\.(?:spec|test)\.[cm]?[jt]sx?$/i;

function skipPnpmOptions(args: readonly string[], startIndex: number): number {
    let index = startIndex;
    while (index < args.length) {
        const arg = args[index];
        if (arg === undefined) {
            return index;
        }
        if (pnpmOptionsWithArgument.has(arg)) {
            index += 2;
            continue;
        }
        if (
            arg.startsWith('--config.') ||
            arg.startsWith('--filter=') ||
            arg.startsWith('--filter-prod=') ||
            arg.startsWith('-F=') ||
            arg.startsWith('--dir=') ||
            arg.startsWith('-C=') ||
            arg.startsWith('--reporter=') ||
            arg.startsWith('--loglevel=') ||
            arg === '--silent' ||
            arg === '-s' ||
            arg === '--stream' ||
            arg === '-w' ||
            arg === '--workspace-root'
        ) {
            index++;
            continue;
        }
        return index;
    }
    return index;
}

function pnpmScriptCommand(
    command: string,
    args: readonly string[]
): { script: string; scriptArgs: readonly string[] } | undefined {
    if (!isPnpmLauncher(command)) {
        return undefined;
    }
    let index = 0;
    while (index < args.length) {
        index = skipPnpmOptions(args, index);
        const arg = args[index];
        if (arg === undefined || arg === '--') {
            return undefined;
        }
        if (arg === 'run') {
            index++;
            continue;
        }
        return { script: arg, scriptArgs: args.slice(index + 1) };
    }
    return undefined;
}

export function pnpmScriptName(command: string, args: readonly string[]): string | undefined {
    return pnpmScriptCommand(command, args)?.script;
}

function isAllowedVitestFlagAssignment(token: string): boolean {
    const eqIndex = token.indexOf('=');
    if (!token.startsWith('--') || eqIndex < 0) {
        return false;
    }
    const flagName = token.slice(0, eqIndex);
    const flagValue = token.slice(eqIndex + 1);
    if ((vitestValueFlags.has(flagName) || vitestOptionalValueFlags.has(flagName)) && flagValue.length > 0) {
        return true;
    }
    if (vitestBooleanFlags.has(flagName) && (flagValue === 'true' || flagValue === 'false')) {
        return true;
    }
    return heavyVitestLongFlags.has(flagName) && flagValue === 'false';
}

function consumeVitestFlagToken(vitestArgs: readonly string[], index: number): number | undefined {
    const token = vitestArgs[index];
    if (token === undefined) {
        return undefined;
    }
    if (vitestValueFlags.has(token)) {
        const nextToken = vitestArgs[index + 1];
        if (nextToken === undefined || nextToken.startsWith('-')) {
            return undefined;
        }
        return index + 2;
    }
    if (vitestOptionalValueFlags.has(token)) {
        const nextToken = vitestArgs[index + 1];
        if (nextToken !== undefined && !nextToken.startsWith('-')) {
            return index + 2;
        }
        return index + 1;
    }
    if (vitestBooleanFlags.has(token) || isAllowedVitestFlagAssignment(token)) {
        return index + 1;
    }
    return undefined;
}

function normalizeAnchoredSpecPath(target: string): string | undefined {
    if (vitestGlobMetacharacters.test(target)) {
        return undefined;
    }
    const slashTarget = target.replaceAll('\\', '/');
    if (windowsDrivePrefix.test(slashTarget)) {
        const normalizedRest = posix.normalize(slashTarget.slice(2));
        if (!normalizedRest.startsWith('/')) {
            return undefined;
        }
        return `${slashTarget.slice(0, 2)}${normalizedRest}`;
    }
    const normalizedPath = posix.normalize(slashTarget);
    if (!anchoredPathPrefixes.some((prefix) => normalizedPath.startsWith(prefix))) {
        return undefined;
    }
    return normalizedPath;
}

function isFocusedOrdinarySpecTarget(target: string): boolean {
    const normalizedPath = normalizeAnchoredSpecPath(target);
    if (normalizedPath === undefined) {
        return false;
    }
    const basename = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1);
    return vitestSpecBasename.test(basename) && !heavyVitestSpecBasenamesLower.has(basename.toLowerCase());
}

export function resolveVitestBudgetBytes(
    vitestArgs: readonly string[],
    options?: { allowSubcommand?: boolean }
): number {
    const heavyDefaultBudgetBytes = measuredScriptBudgets.get('test:run') ?? 7680 * 1024 ** 2;
    let index = options?.allowSubcommand === true && vitestArgs[0] === 'run' ? 1 : 0;

    const targets: string[] = [];
    while (index < vitestArgs.length) {
        const token = vitestArgs[index];
        if (token === undefined || token === '--') {
            break;
        }
        if (token.startsWith('-')) {
            const nextIndex = consumeVitestFlagToken(vitestArgs, index);
            if (nextIndex === undefined) {
                return heavyDefaultBudgetBytes;
            }
            index = nextIndex;
            continue;
        }
        targets.push(token);
        index += 1;
    }

    const target = targets.length === 1 ? targets[0] : undefined;
    if (target === undefined || !isFocusedOrdinarySpecTarget(target)) {
        return heavyDefaultBudgetBytes;
    }
    return focusedSingleSpecBudgetBytes;
}

function normalizeExecToolName(rawTool: string): string {
    const normalized = rawTool.replaceAll('\\', '/');
    const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
    return base.replace(/\.(?:cmd|exe|bat|ps1)$/, '');
}

export function resolveDefaultMaxRssBytes(input: {
    profile: ResourceProfile;
    command: string;
    args: readonly string[];
}): number {
    if (
        input.command === 'node' &&
        input.args.length === 2 &&
        input.args[0] === 'scripts/sharedE2eBuild.ts' &&
        input.args[1] === 'build'
    ) {
        return sharedE2eBuildBudgetBytes;
    }
    const parsed = pnpmScriptCommand(input.command, input.args);
    if (parsed === undefined) {
        return profiles[input.profile].maxRssBytes;
    }
    if (parsed.script === 'test:run') {
        return resolveVitestBudgetBytes(parsed.scriptArgs);
    }
    if (parsed.script === 'exec') {
        let execIndex = skipPnpmOptions(parsed.scriptArgs, 0);
        if (parsed.scriptArgs[execIndex] === '--') {
            execIndex += 1;
        }
        const rawTool = parsed.scriptArgs[execIndex];
        if (rawTool === undefined) {
            return profiles[input.profile].maxRssBytes;
        }
        const tool = normalizeExecToolName(rawTool);
        const toolArgs = parsed.scriptArgs.slice(execIndex + 1);
        if (tool === 'vitest') {
            return resolveVitestBudgetBytes(toolArgs, { allowSubcommand: true });
        }
        return measuredExecToolBudgets.get(tool) ?? profiles[input.profile].maxRssBytes;
    }
    return measuredScriptBudgets.get(parsed.script) ?? profiles[input.profile].maxRssBytes;
}

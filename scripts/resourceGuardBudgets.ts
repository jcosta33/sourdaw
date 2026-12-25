export type ResourceProfile = 'focused' | 'broad' | 'extended';

export const profiles: Record<ResourceProfile, { maxRssBytes: number; timeoutMs: number }> = {
    focused: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 10 * 60_000 },
    broad: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 30 * 60_000 },
    extended: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 60 * 60_000 },
};

export const focusedSingleSpecBudgetBytes = 3072 * 1024 ** 2;

// Budgets sized above peaks measured under the guard on this repository; the profile ceiling alone would kill these runs.
export const measuredScriptBudgets = new Map<string, number>([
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

export const measuredExecToolBudgets = new Map<string, number>([
    // A focused pnpm exec eslint invocation over seven files peaked at 4015 MiB.
    ['eslint', 4608 * 1024 ** 2],
]);

export const heavyVitestSpecBasenames = new Set<string>([
    'agentSystemAcceptance.spec.ts',
    'agentCampaignHarness.spec.ts',
    'mixRecipeRenderLaw.spec.ts',
    'exportStreamingMemory.spec.tsx',
    'oxlintPluginMigration.spec.ts',
]);

const heavyVitestSpecBasenamesLower = new Set(Array.from(heavyVitestSpecBasenames, (name) => name.toLowerCase()));

// The most memory any admitted command can reserve: a profile ceiling, measured script budget, or measured exec tool budget.
export const largestGrantableRssBytes = Math.max(
    ...Object.values(profiles).map((profile) => profile.maxRssBytes),
    ...measuredScriptBudgets.values(),
    ...measuredExecToolBudgets.values()
);

const pnpmOptionsWithArgument = new Set(['-C', '--dir', '-F', '--filter', '--filter-prod', '--reporter', '--loglevel']);

const heavyVitestSubcommands = new Set(['watch', 'bench', 'typecheck', 'list', 'related', 'init', 'dev']);

const heavyVitestSingleFlags = new Set([
    '--coverage',
    '--related',
    '--changed',
    '--ui',
    '--open',
    '--typecheck',
    '--benchmark',
    '--browser',
    '-w',
    '--watch',
]);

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
    '--api',
    '--inspect',
    '--inspect-brk',
]);

const vitestBooleanFlags = new Set([
    '--run',
    '--no-watch',
    '--silent',
    '--verbose',
    '--passWithNoTests',
    '--pass-with-no-tests',
    '--no-file-parallelism',
    '--fileParallelism',
    '--file-parallelism',
    '--isolate',
    '--no-isolate',
    '--globals',
    '--clearCache',
    '--clear-cache',
    '--update',
    '-u',
    '--color',
    '--no-color',
    '--hideSkippedTests',
    '--hide-skipped-tests',
    '--allowOnly',
    '--allow-only',
    '--expandSnapshotDiff',
    '--printConsoleTrace',
    '--disableConsoleIntercept',
    '--no-coverage',
]);

const vitestGlobMetacharacters = /[*?[\]{}]/;
const vitestSpecFileExtension = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;

function isHeavyVitestModeToken(token: string): boolean {
    if (heavyVitestSingleFlags.has(token)) {
        return true;
    }
    const eqIndex = token.indexOf('=');
    if (eqIndex <= 2) {
        return false;
    }
    const flagName = token.slice(0, eqIndex);
    const flagValue = token.slice(eqIndex + 1);
    return heavyVitestLongFlags.has(flagName) && flagValue !== 'false';
}

export function pnpmScriptCommand(
    command: string,
    args: readonly string[]
): { script: string; scriptArgs: readonly string[] } | undefined {
    if (command !== 'pnpm') {
        return undefined;
    }
    let index = 0;
    while (index < args.length) {
        const arg = args[index];
        if (arg === undefined || arg === '--') {
            return undefined;
        }
        if (arg === 'run') {
            index++;
            continue;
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
        return { script: arg, scriptArgs: args.slice(index + 1) };
    }
    return undefined;
}

export function pnpmScriptName(command: string, args: readonly string[]): string | undefined {
    return pnpmScriptCommand(command, args)?.script;
}

export function resolveVitestBudgetBytes(
    vitestArgs: readonly string[],
    options?: { allowSubcommand?: boolean }
): number {
    const heavyDefaultBudgetBytes = measuredScriptBudgets.get('test:run') ?? 7680 * 1024 ** 2;
    let index = 0;
    if (options?.allowSubcommand === true) {
        if (vitestArgs[index] === '--') {
            index += 1;
        }
        const subcommand = vitestArgs[index];
        if (subcommand === 'run') {
            index += 1;
        } else if (subcommand !== undefined && heavyVitestSubcommands.has(subcommand)) {
            return heavyDefaultBudgetBytes;
        }
    }

    const targets: string[] = [];
    while (index < vitestArgs.length) {
        const token = vitestArgs[index];
        if (token === undefined) {
            break;
        }
        if (isHeavyVitestModeToken(token)) {
            return heavyDefaultBudgetBytes;
        }
        if (token === '--') {
            index += 1;
            continue;
        }
        if (vitestValueFlags.has(token)) {
            if (index + 1 >= vitestArgs.length) {
                return heavyDefaultBudgetBytes;
            }
            index += 2;
            continue;
        }
        if (vitestBooleanFlags.has(token)) {
            index += 1;
            continue;
        }
        if (token.startsWith('--') && token.includes('=')) {
            index += 1;
            continue;
        }
        if (token.startsWith('-')) {
            return heavyDefaultBudgetBytes;
        }
        targets.push(token);
        index += 1;
    }

    if (targets.length !== 1) {
        return heavyDefaultBudgetBytes;
    }
    const target = targets[0];
    if (target === undefined || vitestGlobMetacharacters.test(target) || !vitestSpecFileExtension.test(target)) {
        return heavyDefaultBudgetBytes;
    }
    const pathSegments = target.split(/[\\/]/);
    const basenameLower = (pathSegments[pathSegments.length - 1] ?? '').toLowerCase();
    if (heavyVitestSpecBasenamesLower.has(basenameLower)) {
        return heavyDefaultBudgetBytes;
    }
    return focusedSingleSpecBudgetBytes;
}

export function resolveDefaultMaxRssBytes(input: {
    profile: ResourceProfile;
    command: string;
    args: readonly string[];
}): number {
    const parsed = pnpmScriptCommand(input.command, input.args);
    if (parsed === undefined) {
        return profiles[input.profile].maxRssBytes;
    }
    if (parsed.script === 'test:run') {
        return resolveVitestBudgetBytes(parsed.scriptArgs);
    }
    if (parsed.script === 'exec') {
        const execArgs = parsed.scriptArgs[0] === '--' ? parsed.scriptArgs.slice(1) : parsed.scriptArgs;
        const tool = execArgs[0];
        if (tool === undefined) {
            return profiles[input.profile].maxRssBytes;
        }
        const toolArgs = execArgs.slice(1);
        if (tool === 'vitest') {
            return resolveVitestBudgetBytes(toolArgs, { allowSubcommand: true });
        }
        return measuredExecToolBudgets.get(tool) ?? profiles[input.profile].maxRssBytes;
    }
    return measuredScriptBudgets.get(parsed.script) ?? profiles[input.profile].maxRssBytes;
}

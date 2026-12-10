#!/usr/bin/env node
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerCustomLane, resolveExplicitLanePath } from './customLanePath.ts';
import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    assertTrustedImportClosure,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
} from './githubAppIdentity.ts';
import {
    nodeModulesLinkTarget as resolveNodeModulesLinkTarget,
    outsideSymlinkRefusal,
} from './pnpmModulesPreflight.ts';
import {
    LANE_CHANGE_TYPES,
    assertIssueNumber,
    assertLaneChangeType,
    assertLaneSlug,
    fail,
    isIssueArgument,
    isLaneBranch,
    laneBranchName,
    type LaneChangeType,
} from './prContract.ts';
import { assertStackAcyclic, readLaneStack, writeLaneStack, type LaneStack } from './stackedLanes.ts';
import { snapshotImportSpecifiers } from './trustedGithubWriteBootstrap.ts';

export const OPEN_LANE_USAGE =
    'usage: pnpm lane:open [issue-number] [slug] --type <type> --model <model> [--stack-on <absolute-parent-lane>] [--path <absolute-checkout-path>]';

const DEFAULT_LANE_SLUG = 'work';

export const AUTHOR_MODEL_PATTERN = /^(?=.*\d|.*-(?:flash|mini|pro|air|codex|thinking)$)[a-z0-9][a-z0-9.+-]{0,39}$/;

/**
 * The token names the model, not the family: capability variants within one family
 * (glm-5.3-flash versus glm-5.3) are distinct models, and collapsing them to the family would
 * make the bare authorship labels misattribute pull requests. Only deployment-routing prefixes
 * and date snapshots are dropped, because they change under the same model.
 */
export const AUTHOR_MODEL_RULE =
    'the lowercase public name of the model itself, keeping every qualifier that distinguishes capability or edition within the family (flash, mini, pro, air, codex, thinking) and dropping only deployment-routing prefixes and date-snapshot suffixes, e.g. glm-5.3-flash, glm-5.3, claude-sonnet-4.5, gpt-5.2-codex, kimi-k2.5';

export function normalizeAuthorModel(token: string): string {
    const normalized = token.trim().toLowerCase();
    if (!AUTHOR_MODEL_PATTERN.test(normalized)) {
        fail(`--model must be ${AUTHOR_MODEL_RULE}`);
    }
    return normalized;
}

/**
 * The config writes that aim a lane worktree's commits at the author App. `extensions.worktreeConfig`
 * must be on before any `--worktree` read or write works; it lives in the primary checkout's common
 * config, shared by every worktree, so enabling it from one lane covers them all and the write is
 * idempotent. The rest land in the lane's own `config.worktree`. `commit.gpgsign false` is
 * deliberate: the App holds no signing key, and the operator's personal key must never sign
 * bot-authored commits, so the lane disables signing rather than inheriting it — no signingkey is set.
 */
export function authorIdentityExtensionArgs(): string[] {
    return ['config', 'extensions.worktreeConfig', 'true'];
}

export function authorIdentityWorktreeArgs(): string[][] {
    return [
        ['config', '--worktree', 'user.name', AUTHOR_BOT_COMMIT_NAME],
        ['config', '--worktree', 'user.email', AUTHOR_BOT_COMMIT_EMAIL],
        ['config', '--worktree', 'commit.gpgsign', 'false'],
    ];
}

/**
 * Reads the shared extension raw from the repository's own config, empty when unset. Git honours
 * `extensions.*` only there, so a value an include or `-c` supplies does not count as enabled.
 */
export function authorIdentityExtensionReadArgs(): string[] {
    return ['config', '--local', '--default=', '--get', 'extensions.worktreeConfig'];
}

// Git's words when another process holds a config file's `.lock` (#7606). Concurrent lane opens,
// author-model records and stack records all take the shared `.git/config` lock, each for
// milliseconds, so a write that meets one waits and tries again instead of failing.
const CONFIG_LOCK_CONTENDED = 'could not lock config file';
const CONFIG_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600, 3200];

function waitMilliseconds(milliseconds: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isConfigLockContended(error: unknown): boolean {
    return error instanceof Error && error.message.includes(CONFIG_LOCK_CONTENDED);
}

/**
 * The environment a shared config write runs git in. Git words the lock error in the caller's
 * locale, so the C locale keeps the words the retry recognises.
 */
export function sharedConfigWriteEnv(): NodeJS.ProcessEnv {
    return { ...process.env, LC_ALL: 'C' };
}

/**
 * Runs one write to the shared git config, retrying while another writer holds its lock: about
 * six seconds in all, then the last attempt's error stands. Any other failure throws at once.
 */
export function runSharedConfigWrite(write: () => void, wait: (milliseconds: number) => void = waitMilliseconds): void {
    for (const delay of CONFIG_LOCK_RETRY_DELAYS_MS) {
        try {
            write();
            return;
        } catch (error) {
            if (!isConfigLockContended(error)) {
                throw error;
            }
            wait(delay);
        }
    }
    write();
}

/**
 * Enables the shared extension unless the repository's own config already holds `true`. It is read
 * first because every write takes the lock all lanes share, and any other value is rewritten.
 */
export function enableSharedWorktreeConfig(
    readExtension: () => string | undefined,
    writeExtension: () => void,
    wait?: (milliseconds: number) => void
): void {
    if (readExtension() === 'true') {
        return;
    }
    runSharedConfigWrite(writeExtension, wait);
}

/** Applies the whole stamp to one lane through the caller's runner. */
export function runAuthorIdentityStamp(
    lanePath: string,
    run: (command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => void,
    capture: (command: string, args: string[], options: { cwd: string }) => string,
    wait?: (milliseconds: number) => void
): void {
    enableSharedWorktreeConfig(
        () => capture('git', authorIdentityExtensionReadArgs(), { cwd: lanePath }),
        () => run('git', authorIdentityExtensionArgs(), { cwd: lanePath, env: sharedConfigWriteEnv() }),
        wait
    );
    for (const args of authorIdentityWorktreeArgs()) {
        run('git', args, { cwd: lanePath });
    }
}

export type OpenLanePort = {
    primaryRoot: () => string;
    pathExists: (path: string) => boolean;
    assertUnusedStackNamespace: (branch: string) => void;
    explicitLanePath?: (path: string) => string;
    registerExplicitLane?: (path: string) => void;
    ensureWorktreeParent: (path: string) => void;
    fetchMain: () => void;
    worktreeAdd: (path: string, branch: string, reservedBranch?: boolean) => void;
    /** Stamps the lane worktree's git config so its commits author as the author App. */
    stampAuthorIdentity: (lanePath: string) => void;
    /** Records `branch.<branch>.sourdaw-author-model` in the primary checkout's git config. */
    saveAuthorModel: (branch: string, model: string) => void;
    stackParent?: (path: string, childBranch: string) => LaneStack;
    saveStack?: (descriptor: LaneStack) => void;
    reserveStackBranch?: (branch: string, head: string) => void;
    /** Realpath of the lane's node_modules when it is a symlink; undefined when absent or a real directory. */
    nodeModulesLinkTarget: (lanePath: string) => string | undefined;
    lock: (path: string) => void;
    guidanceWarning: (lanePath: string) => string | undefined;
    log: (message: string) => void;
};

/** Removes `--type <type>` at `typeIndex` from `args`, validating the type and refusing a repeat. */
function takeTypeOption(args: string[], typeIndex: number): { type: LaneChangeType; rest: string[] } {
    const token = args[typeIndex + 1];
    if (token === undefined || token.startsWith('--')) {
        fail(`--type requires the conventional-commit type of the change, one of ${LANE_CHANGE_TYPES.join(', ')}`);
    }
    const rest = [...args.slice(0, typeIndex), ...args.slice(typeIndex + 2)];
    if (rest.includes('--type')) {
        fail(OPEN_LANE_USAGE);
    }
    return { type: assertLaneChangeType(token), rest };
}

function takeAbsolutePathOption(
    args: string[],
    option: '--path' | '--stack-on',
    description: string
): { path: string; rest: string[] } | undefined {
    const index = args.indexOf(option);
    if (index === -1) {
        return undefined;
    }
    const path = args[index + 1];
    if (path === undefined || !isAbsolute(path)) {
        fail(`${option} requires an absolute ${description}`);
    }
    const rest = [...args.slice(0, index), ...args.slice(index + 2)];
    if (rest.includes(option) || rest.includes('--help')) {
        fail(OPEN_LANE_USAGE);
    }
    return { path, rest };
}

export function parseOpenLaneArgs(args: string[]): {
    issue?: number;
    slug: string;
    help: boolean;
    stackOn?: string;
    path?: string;
    model?: string;
    type?: LaneChangeType;
} {
    const explicit = takeAbsolutePathOption(args, '--path', 'checkout path');
    if (explicit !== undefined) {
        return { ...parseOpenLaneArgs(explicit.rest), path: explicit.path };
    }
    const parent = takeAbsolutePathOption(args, '--stack-on', 'parent lane path');
    if (parent !== undefined) {
        return { ...parseOpenLaneArgs(parent.rest), stackOn: parent.path };
    }
    const modelIndex = args.indexOf('--model');
    if (modelIndex !== -1) {
        const token = args[modelIndex + 1];
        if (token === undefined || token.startsWith('--')) {
            fail('--model requires the authoring model, e.g. glm-5.3-flash');
        }
        const rest = [...args.slice(0, modelIndex), ...args.slice(modelIndex + 2)];
        if (rest.includes('--model')) {
            fail(OPEN_LANE_USAGE);
        }
        return { ...parseOpenLaneArgs(rest), model: normalizeAuthorModel(token) };
    }
    const typeIndex = args.indexOf('--type');
    if (typeIndex !== -1) {
        const { type, rest } = takeTypeOption(args, typeIndex);
        return { ...parseOpenLaneArgs(rest), type };
    }
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true, slug: DEFAULT_LANE_SLUG };
    }
    const first = args[0];
    if (first === undefined) {
        return { slug: DEFAULT_LANE_SLUG, help: false };
    }
    if (isIssueArgument(first)) {
        if (args.length > 2) {
            fail(`unknown option: ${args[2] ?? ''}`);
        }
        const slug = args[1] ?? DEFAULT_LANE_SLUG;
        assertLaneSlug(slug);
        return { issue: assertIssueNumber(first, OPEN_LANE_USAGE), slug, help: false };
    }
    if (args.length > 1) {
        fail(`unknown option: ${args[1] ?? ''}`);
    }
    assertLaneSlug(first);
    return { slug: first, help: false };
}

/**
 * One directory per branch, both ways. `fix/12/beat` and `fix/12-beat` are different lanes, so
 * flattening both to `fix-12-beat` would make the second `lane:open` fail as "lane already
 * exists". A slug never contains a doubled dash and the issue form always puts a digit straight
 * after `<type>-`, so the doubled dash is free to mark the issueless form. The type leads the name
 * because the directory follows its branch: the same slug under two types is two lanes. Lanes
 * opened before types existed keep their `agent-` directories; nothing parses a directory name.
 */
export function laneDirectoryName(type: LaneChangeType, issue: number | undefined, slug: string): string {
    return issue === undefined ? `${type}--${slug}` : `${type}-${issue}-${slug}`;
}

function createStackWorktree(stack: LaneStack, lanePath: string, port: OpenLanePort): void {
    if (port.reserveStackBranch === undefined || port.saveStack === undefined) {
        fail('stack creation unavailable');
    }
    // Git's non-force branch creation is the ownership boundary; a preflight ref read cannot reserve it.
    port.reserveStackBranch(stack.childBranch, stack.forkHead);
    try {
        port.saveStack(stack);
        port.worktreeAdd(lanePath, stack.childBranch, true);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fail(
            `stack creation failed; reserved branch ${stack.childBranch} remains at ${stack.forkHead}; preserve its evidence and choose a new slug: ${message}`
        );
    }
}

function resolveLanePath(port: OpenLanePort, defaultDirectory: string, explicitPath?: string): string {
    if (explicitPath === undefined) {
        return join(port.primaryRoot(), '.agents', 'worktrees', defaultDirectory);
    }
    const lanePath = port.explicitLanePath?.(explicitPath);
    if (lanePath === undefined || port.registerExplicitLane === undefined) {
        fail('explicit lane checkout paths are unavailable');
    }
    return lanePath;
}

export function openLane(
    type: LaneChangeType,
    issue: number | undefined,
    slug: string,
    model: string,
    port: OpenLanePort,
    stackOn?: string,
    explicitPath?: string
): string {
    const branch = laneBranchName(type, issue, slug);
    const lanePath = resolveLanePath(port, laneDirectoryName(type, issue, slug), explicitPath);
    if (port.pathExists(lanePath)) {
        fail(`lane already exists: ${lanePath}`);
    }
    port.assertUnusedStackNamespace(branch);
    port.ensureWorktreeParent(lanePath);
    port.fetchMain();
    const stack = stackOn === undefined ? undefined : port.stackParent?.(stackOn, branch);
    if (stackOn !== undefined && (stack === undefined || port.saveStack === undefined)) {
        fail('stack creation unavailable');
    }
    if (explicitPath !== undefined && port.explicitLanePath?.(lanePath) !== lanePath) {
        fail('explicit lane path changed during creation');
    }
    if (stack !== undefined) {
        createStackWorktree(stack, lanePath, port);
    } else {
        port.worktreeAdd(lanePath, branch);
    }
    // The stamp precedes the model record and the lock, so a failure here leaves the worktree
    // created but unlocked — the same refusal-before-lock shape as the node_modules check below.
    port.stampAuthorIdentity(lanePath);
    // The branch records its authoring model the same way it records stack lineage: in the primary
    // checkout's git config, where lane:publish reads it back at publication time.
    port.saveAuthorModel(branch, model);
    // Issue #4118: a lane node_modules that symlinks into another checkout makes every pnpm run
    // through it rewrite that checkout's install metadata, which later aborts every trusted
    // delivery script. Refusing before the lock leaves the created worktree unlocked, so the fix
    // (the lane's own install) or `git worktree remove` stays uncomplicated; a link created after
    // opening is caught by the guard preflight instead.
    const linkTarget = port.nodeModulesLinkTarget(lanePath);
    if (linkTarget !== undefined) {
        const refusal = outsideSymlinkRefusal({
            laneRoot: lanePath,
            linkPath: join(lanePath, 'node_modules'),
            linkTarget,
        });
        if (refusal !== undefined) {
            fail(refusal);
        }
    }
    if (explicitPath !== undefined) {
        port.registerExplicitLane?.(lanePath);
    }
    port.lock(lanePath);
    // The declaring session sees its own attribution; the path stays the final line because
    // consumers parse it from the tail of the output.
    port.log(`authoring model: ${model}`);
    const guidanceWarning = port.guidanceWarning(lanePath);
    if (guidanceWarning !== undefined) {
        port.log(guidanceWarning);
    }
    // lane:open stays offline by design — no credential is minted or read here — so the claim is
    // the trusted script the operator runs next, from the protected primary checkout this command
    // itself ran in.
    if (issue !== undefined) {
        port.log(`claim the issue before starting work: pnpm issue:claim ${issue}`);
    }
    port.log(lanePath);
    return lanePath;
}

function guidanceFileSize(path: string): number | undefined {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) {
        return undefined;
    }
    if (!stat.isFile() || realpathSync(path) !== path) {
        fail('agent guidance is not a regular file under its tracked path');
    }
    return stat.size;
}

const GUIDANCE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function trackedGuidancePaths(root: string, revision: string, capture: typeof spawnCapture): string[] {
    // Include paths in either the commit or the index so a staged addition or deletion stays visible.
    return capture(
        'git',
        [
            '--no-optional-locks',
            '-c',
            'core.fsmonitor=false',
            'ls-files',
            '--cached',
            '--deduplicate',
            `--with-tree=${revision}`,
            '-z',
            '--',
            ':(top,glob)**/AGENTS.md',
            ':(top,glob).agents/skills/**/*.md',
        ],
        { cwd: root, trim: false }
    )
        .split('\0')
        .filter(Boolean);
}

function compareGuidance(primaryRoot: string, lanePath: string, capture: typeof spawnCapture): string | undefined {
    let revision = 'HEAD';
    const readAdvice = () =>
        `Read AGENTS.md and applicable nested AGENTS.md and .agents/skills Markdown at ${revision} in ${JSON.stringify(lanePath)} before proceeding.`;
    try {
        const head = capture('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: lanePath });
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) {
            fail('could not resolve the opened lane commit');
        }
        revision = head;
        const lanePaths = new Set(trackedGuidancePaths(lanePath, head, capture));
        const paths = new Set([...lanePaths, ...trackedGuidancePaths(primaryRoot, 'HEAD', capture)]);
        // Compare the actual files in each checkout without running Git content filters.
        for (const path of paths) {
            const primaryFile = join(primaryRoot, path);
            const laneFile = join(lanePath, path);
            const primarySize = guidanceFileSize(primaryFile);
            const laneTracksFile = lanePaths.has(path);
            const laneSize = laneTracksFile ? guidanceFileSize(laneFile) : undefined;
            if (laneTracksFile && laneSize === undefined) {
                fail('tracked agent guidance is missing from the opened lane');
            }
            if (
                primarySize !== laneSize ||
                (primarySize !== undefined &&
                    !readFileSync(primaryFile, { flag: GUIDANCE_READ_FLAGS }).equals(
                        readFileSync(laneFile, { flag: GUIDANCE_READ_FLAGS })
                    ))
            ) {
                return `warning: agent guidance in the primary checkout differs from the opened lane at ${JSON.stringify(path)}. ${readAdvice()}`;
            }
        }
        return undefined;
    } catch {
        return `warning: could not compare agent guidance in the primary checkout with the opened lane. ${readAdvice()}`;
    }
}

function inspectStackParent(
    path: string,
    childBranch: string,
    primaryRoot: string,
    capture: typeof spawnCapture
): LaneStack {
    if (!isAbsolute(path)) {
        fail('--stack-on requires an absolute parent lane path');
    }
    const parentPath = realpathSync(path);
    const worktrees = capture('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: primaryRoot });
    const record = worktrees.split('\0\0').find((entry) => entry.split('\0').includes(`worktree ${parentPath}`));
    const fields = record?.split('\0') ?? [];
    const parentBranch = fields
        .find((field) => field.startsWith('branch refs/heads/'))
        ?.slice('branch refs/heads/'.length);
    if (
        parentPath === realpathSync(primaryRoot) ||
        parentBranch === undefined ||
        !isLaneBranch(parentBranch) ||
        !fields.includes(`locked ${AUTHOR_LOCK_REASON}`)
    ) {
        fail('stack parent must be an exact author-locked lane in this primary repository');
    }
    if (capture('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: parentPath }) !== '') {
        fail('stack parent has uncommitted changes');
    }
    const forkHead = capture('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: parentPath });
    if (
        capture('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: parentPath }) !== parentBranch ||
        capture('git', ['rev-parse', '--verify', `refs/heads/${parentBranch}^{commit}`], {
            cwd: primaryRoot,
        }) !== forkHead
    ) {
        fail('stack parent branch changed during creation');
    }
    const descriptor: LaneStack = { version: 1, childBranch, parentBranch, forkHead, parentHead: forkHead };
    assertStackAcyclic(descriptor, (branch) => readLaneStack(primaryRoot, branch));
    return descriptor;
}

export function shellPort(
    capture: typeof spawnCapture = spawnCapture,
    run: typeof spawnRun = spawnRun,
    cwd: string = process.cwd()
): OpenLanePort {
    const primaryRoot = resolvePrimaryRoot(
        (command, args, directory) => capture(command, args, { cwd: directory }),
        cwd
    );
    return {
        primaryRoot: () => primaryRoot,
        pathExists: (path) => existsSync(path),
        assertUnusedStackNamespace: (branch) => {
            const refusal = `${branch} has retained stack evidence; preserve it and choose a new slug`;
            let descriptor: LaneStack | undefined;
            try {
                descriptor = readLaneStack(primaryRoot, branch);
            } catch {
                fail(refusal);
            }
            const keys = capture('git', ['config', '--name-only', '--list'], { cwd: primaryRoot }).split('\n');
            if (descriptor !== undefined || keys.includes(`branch.${branch}.sourdaw-stack-fork`)) {
                fail(refusal);
            }
        },
        explicitLanePath: (path) => {
            const registered = capture('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: primaryRoot });
            const paths = registered
                .split('\0')
                .flatMap((field) => (field.startsWith('worktree ') ? [field.slice('worktree '.length)] : []));
            return resolveExplicitLanePath(path, primaryRoot, paths);
        },
        registerExplicitLane: (path) => registerCustomLane(primaryRoot, path),
        ensureWorktreeParent: (path) => {
            mkdirSync(join(path, '..'), { recursive: true });
        },
        fetchMain: () => {
            run('git', ['fetch', 'origin', 'main'], { cwd: primaryRoot });
        },
        worktreeAdd: (path, branch, reservedBranch = false) => {
            if (reservedBranch) {
                run('git', ['worktree', 'add', path, branch], { cwd: primaryRoot });
            } else {
                // Tracking origin/main would write the branch's remote and merge into the shared
                // config under the lock other lanes contend for (#7606); lane tooling pushes explicit refs.
                run('git', ['worktree', 'add', '--no-track', '-b', branch, path, 'origin/main'], {
                    cwd: primaryRoot,
                });
            }
        },
        stampAuthorIdentity: (path) => {
            runAuthorIdentityStamp(path, run, capture);
        },
        saveAuthorModel: (branch, model) => {
            runSharedConfigWrite(() =>
                run('git', ['config', `branch.${branch}.sourdaw-author-model`, model], {
                    cwd: primaryRoot,
                    env: sharedConfigWriteEnv(),
                })
            );
        },
        reserveStackBranch: (branch, head) => {
            run('git', ['branch', branch, head], { cwd: primaryRoot });
        },
        stackParent: (path, childBranch) => inspectStackParent(path, childBranch, primaryRoot, capture),
        saveStack: (descriptor) => {
            writeLaneStack(primaryRoot, descriptor);
            runSharedConfigWrite(() =>
                run('git', ['config', `branch.${descriptor.childBranch}.sourdaw-stack-fork`, descriptor.forkHead], {
                    cwd: primaryRoot,
                    env: sharedConfigWriteEnv(),
                })
            );
        },
        nodeModulesLinkTarget: (path) => resolveNodeModulesLinkTarget(path),
        lock: (path) => {
            run('git', ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, path], { cwd: primaryRoot });
        },
        guidanceWarning: (path) => compareGuidance(primaryRoot, path, capture),
        log: (message) => {
            console.log(message);
        },
    };
}

/**
 * Everything `lane:open` does that leaves the process. `verifyTrustedBlob` reads `origin/main`
 * through git and `createPort` resolves the primary root the same way, so a test that imported the
 * real pair would run git for real; taking them as a parameter is what gives a test a whole CLI
 * with no path outward at all.
 */
export type OpenLaneCli = {
    verifyTrustedBlob: (cwd: string) => void;
    createPort: (cwd: string) => OpenLanePort;
};

export const shellCli: OpenLaneCli = {
    // `lane:open` holds no GitHub credential, so it runs outside the launcher; it still refuses
    // unless its whole relative-import closure matches origin/main. The check runs after the module
    // graph is evaluated, so it guards the modules' behaviour, not their import-time side effects.
    verifyTrustedBlob: (cwd) => {
        assertTrustedImportClosure(fileURLToPath(import.meta.url), cwd, snapshotImportSpecifiers);
    },
    createPort: (cwd) => shellPort(spawnCapture, spawnRun, cwd),
};

export function runCli(argv: string[], cli: OpenLaneCli = shellCli, cwd: string = process.cwd()): number {
    try {
        const parsed = parseOpenLaneArgs(argv);
        if (parsed.help) {
            console.log(OPEN_LANE_USAGE.replace('usage:', 'Usage:'));
            return 0;
        }
        // Refused before the port exists, so a missing type or model can leave no worktree or branch behind.
        const type = assertLaneChangeType(parsed.type);
        if (parsed.model === undefined) {
            fail(`lane:open requires --model <model>: ${AUTHOR_MODEL_RULE}`);
        }
        cli.verifyTrustedBlob(cwd);
        openLane(type, parsed.issue, parsed.slug, parsed.model, cli.createPort(cwd), parsed.stackOn, parsed.path);
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exit(runCli(process.argv.slice(2)));
}

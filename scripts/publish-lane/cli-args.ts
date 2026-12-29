import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { resolvePrimaryRoot, spawnCapture } from '../githubAppIdentity.ts';
import {
    assertConventionalSubject,
    assertIssueNumber,
    fail,
    parseLaneAdoptionArgs,
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    type IssueRelationship,
} from '../prContract.ts';
import type { ReviewChangedPath, ReviewDiffGroup } from '../reviewDiffSummary.ts';
import { bindPublishLauncher } from '../trustedLauncherBinding.ts';

import type { TrustedPublishRuntime } from './contracts.ts';

export const PUBLISH_LANE_USAGE =
    'usage: pnpm lane:publish <issue-number | --lane <absolute-path>> [--relates] [--title <conventional-subject>] [--summary <text>] [--test <instructions>] [--model <model>] [--milestone <title>] [--project <title>] [--label <name>]\n       pnpm lane:publish <issue-number | --lane <absolute-path>> --ready\n       pnpm lane:publish --adopt-pr <pr> --expected-head <full-sha> --model <model> (local custody only; no App mint, source push or PR write)';

/**
 * The source trees whose changes a user runs in the app: a lane touching any of them is product
 * scope, and its How-to-test section has to teach an observable step, not recite checks. Declared
 * above the guidance so the printed tree list is derived from it rather than retyped beside it.
 */
export const PRODUCT_SCOPE_PREFIXES = ['src/modules/', 'src/components/', 'electron/'] as const;

/**
 * The `--test` contract the usage line has no room to state, printed under it by `--help`. Usage
 * stays one line because refusals embed it verbatim; the rule rides beside it.
 */
export const PUBLISH_LANE_TEST_GUIDANCE = `--test teaches how a reviewer verifies the change; for product-scope changes (${PRODUCT_SCOPE_PREFIXES.join(', ')}) write user/reviewer-observable steps and their expected result, with no command, spec, or CI check narration beside them.`;

/**
 * The same authoring-model rule `lane:open` enforces, mirrored here rather than imported: the
 * trusted publish snapshot's dependency graph is closed, so `publishLane.ts` cannot take a new
 * local dependency to reach `openLane.ts`'s copy. The specs hold the two spellings to one rule.
 */
export const AUTHOR_MODEL_PATTERN = /^(?=.*\d|.*-(?:flash|mini|pro|air|codex|thinking)$)[a-z0-9][a-z0-9.+-]{0,39}$/;

const AUTHOR_MODEL_RULE =
    'the lowercase public name of the model itself, keeping every qualifier that distinguishes capability or edition within the family (flash, mini, pro, air, codex, thinking) and dropping only deployment-routing prefixes and date-snapshot suffixes, e.g. glm-5.3-flash, glm-5.3, claude-sonnet-4.5, gpt-5.2-codex, kimi-k2.5';

export function normalizeAuthorModel(token: string): string {
    const normalized = token.trim().toLowerCase();
    if (!AUTHOR_MODEL_PATTERN.test(normalized)) {
        fail(`--model must be ${AUTHOR_MODEL_RULE}`);
    }
    return normalized;
}

export function trustedPublishRuntime(env: NodeJS.ProcessEnv = process.env): TrustedPublishRuntime {
    const primaryRoot = env[TRUSTED_PRIMARY_ROOT_ENV];
    const commonDir = env[TRUSTED_COMMON_DIR_ENV];
    const gitPath = env[TRUSTED_GIT_PATH_ENV];
    const ghPath = env[TRUSTED_GH_PATH_ENV];
    const originCommit = env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (
        primaryRoot === undefined ||
        commonDir === undefined ||
        gitPath === undefined ||
        ghPath === undefined ||
        originCommit === undefined ||
        !isAbsolute(primaryRoot) ||
        !isAbsolute(commonDir) ||
        !isAbsolute(gitPath) ||
        !isAbsolute(ghPath) ||
        !/^[0-9a-f]{40,64}$/.test(originCommit)
    ) {
        fail('lane:publish must run through the protected primary checkout launcher');
    }
    return { primaryRoot, commonDir, gitPath, ghPath, originCommit };
}

/**
 * Product scope means a *handwritten* change under a product tree. Test, docs, and generated paths
 * under the same trees have no user-observable surface of their own, so they never fire the gate.
 * A rename record names its source beside its destination, and both classify: the gate must fire
 * when the moved file's source sat in a product tree, exactly as deleting that file would.
 */
function isProductScopePath(path: string, group: ReviewDiffGroup): boolean {
    return group === 'handwritten' && PRODUCT_SCOPE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isProductScopeChange(paths: readonly ReviewChangedPath[]): boolean {
    return paths.some(
        (entry) =>
            isProductScopePath(entry.path, entry.group) ||
            (entry.previous !== undefined && isProductScopePath(entry.previous.path, entry.previous.group))
    );
}

export function parsePublishLaneArgs(args: string[]): {
    issue?: number;
    lanePath?: string;
    relationship?: IssueRelationship;
    testInstructions?: string;
    summary?: string;
    title?: string;
    model?: string;
    milestone?: string;
    projects?: string[];
    labels?: string[];
    help: boolean;
    ready?: boolean;
    adoptPr?: number;
    expectedHead?: string;
} {
    return parsePublishLaneArgsCore(args);
}

type ParsedPublishLaneArgs = {
    issue?: number;
    lanePath?: string;
    relationship?: IssueRelationship;
    testInstructions?: string;
    summary?: string;
    title?: string;
    model?: string;
    milestone?: string;
    projects?: string[];
    labels?: string[];
    help: boolean;
    ready?: boolean;
    adoptPr?: number;
    expectedHead?: string;
};

type PublishArgsState = {
    issue?: number;
    lanePath?: string;
    relationship?: IssueRelationship;
    testInstructions?: string;
    summary?: string;
    title?: string;
    model?: string;
    milestone?: string;
    ready: boolean;
    projects: string[];
    labels: string[];
};

function requireOptionValue(args: string[], index: number): string {
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
        fail(PUBLISH_LANE_USAGE);
    }
    return value;
}

function uniqueOptionValue(args: string[], index: number, current: string | undefined): string {
    if (current !== undefined) {
        fail(PUBLISH_LANE_USAGE);
    }
    return requireOptionValue(args, index);
}

function consumeReadyOrRelationshipOption(
    arg: string,
    index: number,
    state: PublishArgsState
): number | undefined {
    if (arg === '--ready') {
        if (state.ready) {
            fail(PUBLISH_LANE_USAGE);
        }
        state.ready = true;
        return index;
    }
    if (arg === '--relates') {
        if (state.relationship !== undefined) {
            fail(PUBLISH_LANE_USAGE);
        }
        state.relationship = 'relates';
        return index;
    }
    return undefined;
}

function consumeSingleValueOption(
    arg: string,
    args: string[],
    index: number,
    state: PublishArgsState
): number | undefined {
    switch (arg) {
        case '--test': {
            state.testInstructions = uniqueOptionValue(args, index, state.testInstructions);
            return index + 1;
        }
        case '--summary': {
            state.summary = uniqueOptionValue(args, index, state.summary);
            return index + 1;
        }
        case '--title': {
            const value = uniqueOptionValue(args, index, state.title);
            assertConventionalSubject(value, 'pull-request title');
            state.title = value;
            return index + 1;
        }
        case '--model': {
            state.model = normalizeAuthorModel(uniqueOptionValue(args, index, state.model));
            return index + 1;
        }
        case '--milestone': {
            state.milestone = uniqueOptionValue(args, index, state.milestone);
            return index + 1;
        }
        default:
            return undefined;
    }
}

function consumeListOption(
    arg: string,
    args: string[],
    index: number,
    state: PublishArgsState
): number | undefined {
    switch (arg) {
        case '--project': {
            state.projects.push(requireOptionValue(args, index));
            return index + 1;
        }
        case '--label': {
            state.labels.push(requireOptionValue(args, index));
            return index + 1;
        }
        default:
            return undefined;
    }
}

function consumeLaneOption(
    arg: string,
    args: string[],
    index: number,
    state: PublishArgsState
): number | undefined {
    if (arg !== '--lane') {
        return undefined;
    }
    if (state.lanePath !== undefined || state.issue !== undefined) {
        fail(PUBLISH_LANE_USAGE);
    }
    const value = requireOptionValue(args, index);
    if (!isAbsolute(value)) {
        fail('--lane requires an absolute path');
    }
    state.lanePath = value;
    return index + 1;
}

function assertReadyCombination(state: PublishArgsState): void {
    if (!state.ready) {
        return;
    }
    if (
        [state.relationship, state.title, state.summary, state.testInstructions, state.model, state.milestone].some(
            (value) => value !== undefined
        ) ||
        state.projects.length > 0 ||
        state.labels.length > 0
    ) {
        fail('--ready cannot be combined with body, title, or metadata flags');
    }
}

function buildParsedPublishLaneArgs(state: PublishArgsState): ParsedPublishLaneArgs {
    const result: ParsedPublishLaneArgs = { help: false };
    if (state.issue !== undefined) {
        result.issue = state.issue;
    }
    if (state.lanePath !== undefined) {
        result.lanePath = state.lanePath;
    }
    if (state.relationship !== undefined) {
        result.relationship = state.relationship;
    }
    if (state.testInstructions !== undefined) {
        result.testInstructions = state.testInstructions;
    }
    if (state.summary !== undefined) {
        result.summary = state.summary;
    }
    if (state.title !== undefined) {
        result.title = state.title;
    }
    if (state.model !== undefined) {
        result.model = state.model;
    }
    if (state.milestone !== undefined) {
        result.milestone = state.milestone;
    }
    if (state.projects.length > 0) {
        result.projects = [...new Set(state.projects)];
    }
    if (state.ready) {
        result.ready = true;
    }
    if (state.labels.length > 0) {
        result.labels = [...new Set(state.labels)];
    }
    return result;
}

function parsePublishLaneArgsCore(args: string[]): ParsedPublishLaneArgs {
    const adoption = parseLaneAdoptionArgs(args, PUBLISH_LANE_USAGE);
    if (adoption !== undefined) {
        return { ...adoption, model: normalizeAuthorModel(adoption.model), help: false };
    }
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const state: PublishArgsState = { ready: false, projects: [], labels: [] };
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) {
            fail(PUBLISH_LANE_USAGE);
        }
        const next =
            consumeReadyOrRelationshipOption(arg, index, state) ??
            consumeSingleValueOption(arg, args, index, state) ??
            consumeListOption(arg, args, index, state) ??
            consumeLaneOption(arg, args, index, state);
        if (next !== undefined) {
            index = next;
            continue;
        }
        if (arg.startsWith('--')) {
            fail(`unknown option: ${arg}`);
        }
        if (state.issue !== undefined || state.lanePath !== undefined) {
            fail(PUBLISH_LANE_USAGE);
        }
        state.issue = assertIssueNumber(arg, PUBLISH_LANE_USAGE);
    }
    assertReadyCombination(state);
    return buildParsedPublishLaneArgs(state);
}

export function trustedPublicationContext() {
    const cwd = process.cwd();
    const runtime = trustedPublishRuntime();
    const authorizationEnv = bindPublishLauncher(runtime);
    const primaryRoot = resolvePrimaryRoot(
        (_command, commandArgs, directory) =>
            spawnCapture(runtime.gitPath, commandArgs, { cwd: directory, env: authorizationEnv }),
        cwd
    );
    const resolvedCommonDir = spawnCapture(runtime.gitPath, ['rev-parse', '--git-common-dir'], {
        cwd: primaryRoot,
        env: authorizationEnv,
    });
    const absoluteCommonDir = realpathSync(
        isAbsolute(resolvedCommonDir) ? resolvedCommonDir : resolve(primaryRoot, resolvedCommonDir)
    );
    if (
        realpathSync(primaryRoot) !== realpathSync(runtime.primaryRoot) ||
        absoluteCommonDir !== realpathSync(runtime.commonDir)
    ) {
        fail('lane:publish trusted repository binding does not match the protected primary checkout');
    }
    return { runtime, authorizationEnv, primaryRoot };
}

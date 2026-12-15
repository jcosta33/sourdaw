#!/usr/bin/env node
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { REQUIRED_BASE_BRANCH, REQUIRED_REPOSITORY, spawnCapture, spawnRun } from './githubAppIdentity.ts';
import { AUTHOR_MODEL_RULE, normalizeAuthorModel, openLane } from './openLane.ts';
import {
    MAX_LANE_BRANCH_LENGTH,
    PR_STATE,
    TITLE_PATTERN,
    assertConventionalSubject,
    assertLaneSlug,
    fail,
    laneBranchName,
} from './prContract.ts';
import { assertAllowedManifestEdit, isManifestPath } from './relandDependabotManifests.ts';
import { shellPort } from './relandDependabotPort.ts';

import type { DependabotPullRequest, RelandDependabotPort, StagedDiffEntry } from './relandDependabotPort.ts';

export {
    parsePorcelainStatusPaths,
    parsePullRequestRestPayload,
    parseRawStagedEntries,
    shellPort,
    type DependabotPullRequest,
    type RelandDependabotPort,
    type StagedDiffEntry,
} from './relandDependabotPort.ts';

export const RELAND_DEPENDABOT_TYPES = ['build', 'fix'] as const;
export type RelandDependabotType = (typeof RELAND_DEPENDABOT_TYPES)[number];

export const RELAND_DEPENDABOT_USAGE =
    'usage: pnpm lane:reland-dependabot <pr-number> --model <model> [--type <build|fix>] [--slug <slug>] [--path <absolute-checkout-path>]';

const DEPENDABOT_LOGIN = 'dependabot[bot]';
const DEPENDABOT_USER_TYPE = 'Bot';
const DEPENDABOT_BRANCH_PREFIX = 'dependabot/';
const MAX_COMMIT_SUBJECT_LENGTH = 100;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;
const SHA1_HEX_PATTERN = /^[0-9a-f]{40}$/;
const COMMIT_MSG_CONVENTIONAL_PATTERN =
    /^(?:feat|fix|chore|docs|test|refactor|perf|build|ci)(?:\([a-z0-9,._/-]+\))?!?: .+/u;

const CARGO_MANIFEST_PATTERN = /^(?:crates\/[^/]+\/)?Cargo\.toml$/;

const ALLOWED_DEPENDENCY_FILE_PATTERNS = [
    /^(?:server\/)?package\.json$/,
    /^pnpm-lock\.yaml$/,
    /^server\/package-lock\.json$/,
    CARGO_MANIFEST_PATTERN,
    /^Cargo\.lock$/,
] as const;

export type ParsedRelandDependabotArgs =
    | { help: true }
    | {
          help: false;
          prNumber: number;
          model: string;
          type: RelandDependabotType;
          slug?: string;
          path?: string;
      };

export type RelandDependabotOptions = {
    prNumber: number;
    model: string;
    type: RelandDependabotType;
    slug?: string;
    path?: string;
};

export type RelandDependabotResult = {
    prNumber: number;
    branch: string;
    lanePath: string;
    commitSha: string;
    subject: string;
    changedFiles: string[];
};

type ArgAccumulator = {
    prNumber?: number;
    model?: string;
    type?: RelandDependabotType;
    slug?: string;
    path?: string;
};

function assertRelandType(value: string): RelandDependabotType {
    if (value === 'build' || value === 'fix') {
        return value;
    }
    return fail(`--type must be build or fix, got ${JSON.stringify(value)}`);
}

function parsePositivePullRequestNumber(token: string): number {
    if (!POSITIVE_INTEGER_PATTERN.test(token)) {
        fail(`<pr-number> must be a positive safe integer (${RELAND_DEPENDABOT_USAGE})`);
    }
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        fail(`<pr-number> must be a positive safe integer (${RELAND_DEPENDABOT_USAGE})`);
    }
    return parsed;
}

function requireFlagToken(
    args: readonly string[],
    index: number,
    flag: string,
    existing: unknown,
    missingMessage: string
): string {
    if (existing !== undefined) {
        fail(`duplicate ${flag} (${RELAND_DEPENDABOT_USAGE})`);
    }
    const token = args[index + 1];
    if (token === undefined || token.startsWith('--')) {
        fail(missingMessage);
    }
    return token;
}

function applyOption(args: readonly string[], index: number, acc: ArgAccumulator): boolean {
    const arg = args[index];
    if (arg === '--model') {
        const token = requireFlagToken(
            args,
            index,
            '--model',
            acc.model,
            `--model requires the authoring model (${AUTHOR_MODEL_RULE})`
        );
        acc.model = normalizeAuthorModel(token);
        return true;
    }
    if (arg === '--type') {
        const token = requireFlagToken(args, index, '--type', acc.type, '--type requires build or fix');
        acc.type = assertRelandType(token);
        return true;
    }
    if (arg === '--slug') {
        const token = requireFlagToken(
            args,
            index,
            '--slug',
            acc.slug,
            '--slug requires a lowercase [a-z0-9-]+ lane slug'
        );
        assertLaneSlug(token);
        acc.slug = token;
        return true;
    }
    if (arg === '--path') {
        if (acc.path !== undefined) {
            fail(`duplicate --path (${RELAND_DEPENDABOT_USAGE})`);
        }
        const token = args[index + 1];
        if (token === undefined || !isAbsolute(token)) {
            fail('--path requires an absolute checkout path');
        }
        acc.path = token;
        return true;
    }
    return false;
}

export function parseRelandDependabotArgs(args: readonly string[]): ParsedRelandDependabotArgs {
    if (args.includes('--help')) {
        if (args.length !== 1 || args[0] !== '--help') {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    if (args.length === 0) {
        fail(RELAND_DEPENDABOT_USAGE);
    }

    const acc: ArgAccumulator = {};
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) {
            continue;
        }
        if (applyOption(args, index, acc)) {
            index += 1;
            continue;
        }
        if (arg.startsWith('-')) {
            fail(`unknown option: ${arg}`);
        }
        if (acc.prNumber !== undefined) {
            fail(`unexpected argument: ${arg} (${RELAND_DEPENDABOT_USAGE})`);
        }
        acc.prNumber = parsePositivePullRequestNumber(arg);
    }

    if (acc.prNumber === undefined) {
        fail(`<pr-number> is required (${RELAND_DEPENDABOT_USAGE})`);
    }
    if (acc.model === undefined) {
        fail(`--model is required: ${AUTHOR_MODEL_RULE}`);
    }

    const effectiveType = acc.type ?? 'build';
    if (acc.slug !== undefined) {
        laneBranchName(effectiveType, undefined, acc.slug);
    }

    const result: ParsedRelandDependabotArgs = {
        help: false,
        prNumber: acc.prNumber,
        model: acc.model,
        type: effectiveType,
    };
    if (acc.slug !== undefined) {
        result.slug = acc.slug;
    }
    if (acc.path !== undefined) {
        result.path = acc.path;
    }
    return result;
}

export function deriveDependabotLaneSlug(
    prNumber: number,
    headRefName: string,
    type: RelandDependabotType = 'build'
): string {
    let trimmedHead = headRefName;
    if (headRefName.startsWith(DEPENDABOT_BRANCH_PREFIX)) {
        trimmedHead = headRefName.slice(DEPENDABOT_BRANCH_PREFIX.length);
    }
    const sanitizedTail = trimmedHead
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, '-')
        .replaceAll(/^-+|-+$/g, '');
    const prefix = `dependabot-${prNumber}`;
    const rawSlug = sanitizedTail === '' ? `${prefix}-update` : `${prefix}-${sanitizedTail}`;
    const maxSlugLength = MAX_LANE_BRANCH_LENGTH - type.length - 1;
    let bounded = rawSlug;
    if (rawSlug.length > maxSlugLength) {
        bounded = rawSlug.slice(0, maxSlugLength).replaceAll(/-+$/g, '');
    }
    const finalSlug = bounded === '' ? `${prefix}-update` : bounded;
    assertLaneSlug(finalSlug);
    laneBranchName(type, undefined, finalSlug);
    return finalSlug;
}

export function deriveDependabotCommitSubject(prTitle: string, type: RelandDependabotType): string {
    const cleaned = prTitle
        .replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
        .replaceAll(/\s+/g, ' ')
        .trim();
    if (cleaned === '') {
        fail('Dependabot pull-request title is empty');
    }

    let subject: string;
    if (TITLE_PATTERN.test(cleaned) && COMMIT_MSG_CONVENTIONAL_PATTERN.test(cleaned)) {
        subject = cleaned;
    } else {
        const normalizedSummary = cleaned.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
        subject = `${type}(deps): ${normalizedSummary}`;
    }

    // Check closing references before length truncation so a keyword past column 100 cannot slip through.
    assertConventionalSubject(subject, 'commit subject');
    if (subject.length > MAX_COMMIT_SUBJECT_LENGTH) {
        subject = subject.slice(0, MAX_COMMIT_SUBJECT_LENGTH).trimEnd();
    }
    assertConventionalSubject(subject, 'commit subject');
    return subject;
}

export function assertDependabotPullRequest(pr: DependabotPullRequest, expectedPrNumber: number): void {
    if (pr.number !== expectedPrNumber) {
        fail(`expected PR #${expectedPrNumber}, got #${pr.number}`);
    }
    if (pr.state.trim().toUpperCase() !== PR_STATE.OPEN) {
        fail(`PR #${expectedPrNumber} state must be ${PR_STATE.OPEN}, got ${JSON.stringify(pr.state)}`);
    }
    if (pr.mergedAt !== null) {
        fail(`PR #${expectedPrNumber} is already merged (${pr.mergedAt})`);
    }
    if (pr.baseRepo !== REQUIRED_REPOSITORY) {
        fail(
            `PR #${expectedPrNumber} base repository must be ${REQUIRED_REPOSITORY}, got ${JSON.stringify(pr.baseRepo)}`
        );
    }
    if (pr.baseRef !== REQUIRED_BASE_BRANCH) {
        fail(`PR #${expectedPrNumber} base branch must be ${REQUIRED_BASE_BRANCH}, got ${JSON.stringify(pr.baseRef)}`);
    }
    if (!pr.headRef.startsWith(DEPENDABOT_BRANCH_PREFIX)) {
        fail(
            `PR #${expectedPrNumber} head branch must start with ${DEPENDABOT_BRANCH_PREFIX}, got ${JSON.stringify(pr.headRef)}`
        );
    }
    if (pr.authorLogin !== DEPENDABOT_LOGIN || pr.authorType !== DEPENDABOT_USER_TYPE) {
        fail(
            `PR #${expectedPrNumber} author must be ${DEPENDABOT_LOGIN} (${DEPENDABOT_USER_TYPE}), got ${JSON.stringify(pr.authorLogin)} (${JSON.stringify(pr.authorType)})`
        );
    }
    if (!SHA1_HEX_PATTERN.test(pr.headSha)) {
        fail(
            `PR #${expectedPrNumber} head SHA must be a 40-character lowercase hexadecimal SHA, got ${JSON.stringify(pr.headSha)}`
        );
    }
}

export function isAllowedDependencyFile(path: string): boolean {
    return ALLOWED_DEPENDENCY_FILE_PATTERNS.some((pattern) => pattern.test(path));
}

function hasRootNpmChanges(paths: readonly string[]): boolean {
    return paths.some((path) => path === 'pnpm-lock.yaml' || path === 'package.json');
}

function hasServerNpmChanges(paths: readonly string[]): boolean {
    return paths.some((path) => path === 'server/package.json' || path === 'server/package-lock.json');
}

function hasCargoChanges(paths: readonly string[]): boolean {
    return paths.some((path) => path === 'Cargo.lock' || CARGO_MANIFEST_PATTERN.test(path));
}

function resetLaneAndFail(port: RelandDependabotPort, lanePath: string, message: string): never {
    let resetWarning = '';
    try {
        port.resetMerge(lanePath);
    } catch (resetError) {
        const resetDetail = resetError instanceof Error ? resetError.message : String(resetError);
        resetWarning = `\nNote: git reset --merge also failed: ${resetDetail}`;
    }
    return fail(`${message}${resetWarning}`);
}

function assertAllowedStagedEntry(
    port: RelandDependabotPort,
    lanePath: string,
    pr: DependabotPullRequest,
    entry: StagedDiffEntry
): void {
    if (entry.status !== 'M' && entry.status !== 'A') {
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} staged disallowed status ${entry.status} for ${entry.path} in ${lanePath}`
        );
    }
    if (entry.newMode !== '100644') {
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} staged disallowed file mode ${entry.newMode} for ${entry.path} in ${lanePath}`
        );
    }
    if (entry.oldMode !== '000000' && entry.oldMode !== '100644') {
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} staged disallowed prior file mode ${entry.oldMode} for ${entry.path} in ${lanePath}`
        );
    }
    if (entry.oldPath !== undefined && !isAllowedDependencyFile(entry.oldPath)) {
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} modified unexpected non-dependency files in ${lanePath}: ${entry.oldPath}`
        );
    }
}

function assertAllowedStagedManifests(
    port: RelandDependabotPort,
    lanePath: string,
    pr: DependabotPullRequest,
    stagedEntries: readonly StagedDiffEntry[]
): void {
    for (const entry of stagedEntries) {
        if (!isManifestPath(entry.path)) {
            continue;
        }
        if (entry.status !== 'M') {
            resetLaneAndFail(
                port,
                lanePath,
                `Dependabot PR #${pr.number} attempted to stage ${entry.status} manifest ${entry.path} in ${lanePath}; only modifications are allowed`
            );
        }
        try {
            const before = port.readHeadFile(lanePath, entry.path);
            const after = port.readStagedFile(lanePath, entry.path);
            assertAllowedManifestEdit(entry.path, before, after);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            resetLaneAndFail(
                port,
                lanePath,
                `Dependabot PR #${pr.number} failed manifest validation in ${lanePath}: ${detail}`
            );
        }
    }
}

function cherryPickPullRequest(
    port: RelandDependabotPort,
    lanePath: string,
    pr: DependabotPullRequest,
    subject: string
): string[] {
    port.fetchPullRequestHead(lanePath, pr.number, pr.headSha);
    const mergeBase = port.resolveMergeBase(lanePath, pr.headSha);
    if (!port.hasDiff(lanePath, mergeBase, pr.headSha)) {
        fail(`Dependabot PR #${pr.number} (${pr.headSha}) introduces no changes relative to merge-base ${mergeBase}`);
    }
    const commits = port.listNonMergeCommits(lanePath, mergeBase, pr.headSha);
    if (commits.length === 0) {
        fail(`Dependabot PR #${pr.number} (${pr.headSha}) has no non-merge commits to cherry-pick`);
    }

    try {
        port.cherryPickNoCommit(lanePath, commits);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        resetLaneAndFail(
            port,
            lanePath,
            `cherry-pick failed for Dependabot PR #${pr.number} (${pr.headSha}) in ${lanePath}: ${detail}\n` +
                `To resolve manually:\n` +
                `  1. cd ${lanePath}\n` +
                `  2. Apply or resolve the dependency bump from PR #${pr.number} (${pr.headSha})\n` +
                `  3. Run pnpm release:restamp && pnpm test:release-inventory\n` +
                `  4. Commit via node scripts/gitCheckpoint.ts add -- <paths> and commit -m ${JSON.stringify(subject)}`
        );
    }

    let stagedEntries: StagedDiffEntry[];
    try {
        stagedEntries = port.listStagedEntries(lanePath);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} (${pr.headSha}) produced unreadable staged entries in ${lanePath}: ${detail}`
        );
    }
    if (stagedEntries.length === 0) {
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} (${pr.headSha}) produced no staged files in ${lanePath}`
        );
    }
    for (const entry of stagedEntries) {
        assertAllowedStagedEntry(port, lanePath, pr, entry);
    }
    const unexpectedFiles = stagedEntries
        .filter((entry) => !isAllowedDependencyFile(entry.path))
        .map((entry) => entry.path);
    if (unexpectedFiles.length > 0) {
        resetLaneAndFail(
            port,
            lanePath,
            `Dependabot PR #${pr.number} modified unexpected non-dependency files in ${lanePath}: ${unexpectedFiles.join(', ')}`
        );
    }
    assertAllowedStagedManifests(port, lanePath, pr, stagedEntries);
    return stagedEntries.map((entry) => entry.path);
}

function prepareAndRestampLane(port: RelandDependabotPort, lanePath: string, stagedFiles: readonly string[]): void {
    if (hasRootNpmChanges(stagedFiles) || !port.hasRootNodeModules(lanePath)) {
        port.prepareRootNpm(lanePath);
    }
    if (hasServerNpmChanges(stagedFiles)) {
        port.prepareServerNpm(lanePath);
    }
    if (hasCargoChanges(stagedFiles)) {
        port.prepareCargo(lanePath);
    }

    const restampResult = port.restampDependencyBump(lanePath);
    if (!restampResult.ok) {
        fail(
            `restampDependencyBump failed in ${lanePath}:\n${restampResult.output.trim()}\n` +
                `Resolve the remaining release-inventory or dependency-license issues manually in ${lanePath} before committing.`
        );
    }

    try {
        port.checkReleaseInventory(lanePath);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fail(
            `checkReleaseInventory failed in ${lanePath}: ${detail}\n` +
                `Inspect the release inventory diagnostics in ${lanePath} before committing.`
        );
    }
}

function logNextSteps(
    port: RelandDependabotPort,
    pr: DependabotPullRequest,
    branch: string,
    lanePath: string,
    commitSha: string
): void {
    port.log(`committed ${commitSha} on ${branch} in ${lanePath}`);
    port.log('next steps (run publish/deliver/supersede from the protected primary checkout):');
    port.log(`  1. If breaking API bump, run pnpm typecheck and affected tests in ${lanePath}`);
    port.log(
        `  2. pnpm lane:publish --lane ${lanePath} --summary "Re-land Dependabot PR #${pr.number} with restamped release digests" --test "pnpm test:release-inventory && pnpm test:project-license"`
    );
    port.log(
        '  3. Run Gate + blind review (pnpm review:prepare <new-pr> -> blind review -> pnpm review:publish <new-pr>)'
    );
    port.log('  4. pnpm deliver <new-pr>');
    port.log(
        `  5. pnpm pr:supersede ${pr.number} --head ${pr.headSha} --replacement <merged-pr> --lineage <lineage-json>`
    );
}

export function relandDependabotPr(
    options: RelandDependabotOptions,
    port: RelandDependabotPort
): RelandDependabotResult {
    const pr = port.inspectPullRequest(options.prNumber);
    assertDependabotPullRequest(pr, options.prNumber);

    const slug = options.slug ?? deriveDependabotLaneSlug(pr.number, pr.headRef, options.type);
    if (options.slug !== undefined) {
        assertLaneSlug(slug);
    }
    const branch = laneBranchName(options.type, undefined, slug);
    const subject = deriveDependabotCommitSubject(pr.title, options.type);
    const lanePath = openLane(options.type, undefined, slug, options.model, port.openLanePort, undefined, options.path);

    const stagedFiles = cherryPickPullRequest(port, lanePath, pr, subject);
    prepareAndRestampLane(port, lanePath, stagedFiles);

    const changedFiles = port.listChangedFiles(lanePath);
    if (changedFiles.length === 0) {
        fail(`no changed files to commit in ${lanePath}`);
    }
    const commitSha = port.commitChanges(lanePath, changedFiles, subject);
    logNextSteps(port, pr, branch, lanePath, commitSha);

    return {
        prNumber: pr.number,
        branch,
        lanePath,
        commitSha,
        subject,
        changedFiles,
    };
}

export function runCli(
    argv: readonly string[],
    createPort: (cwd: string) => RelandDependabotPort = (cwd) => shellPort(spawnCapture, spawnRun, cwd),
    cwd: string = process.cwd()
): number {
    try {
        const parsed = parseRelandDependabotArgs(argv);
        if (parsed.help) {
            console.log(RELAND_DEPENDABOT_USAGE.replace('usage:', 'Usage:'));
            return 0;
        }
        const relandOptions: RelandDependabotOptions = {
            prNumber: parsed.prNumber,
            model: parsed.model,
            type: parsed.type,
        };
        if (parsed.slug !== undefined) {
            relandOptions.slug = parsed.slug;
        }
        if (parsed.path !== undefined) {
            relandOptions.path = parsed.path;
        }
        relandDependabotPr(relandOptions, createPort(cwd));
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
    process.exit(runCli(process.argv.slice(2)));
}

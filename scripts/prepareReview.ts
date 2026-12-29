import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
    GITHUB_HTTPS_REMOTE,
    REQUIRED_REPOSITORY,
    githubAuthorizationGitEnv,
    parseJson,
    resolvePrimaryRoot,
    spawnCapture,
    spawnCaptureBytes,
    type GhSession,
} from './githubAppIdentity.ts';
import { type GitRunner, withIsolatedGitTransport } from './isolatedGitTransport.ts';
import { fail } from './prContract.ts';
import {
    readPublicReviewComments,
    readPublicReviews,
    type PublicReview,
    type PublicReviewComment,
} from './reconstructReviewRounds.ts';
import { reviewBundlePath } from './reviewBundleLocator.ts';
import { changedReviewPaths, formatReviewDiffSummary, summarizeReviewDiff } from './reviewDiffSummary.ts';
import { readGeneralReviewPolicy } from './reviewPolicyMarker.ts';
import { planReviewRisk } from './reviewRiskPolicy.ts';
import {
    REVIEW_ROUND_FREEZE_THRESHOLD,
    countReviewerRequestChangesRoundsInHistory,
    reviewRoundEscalationWarning,
    reviewRoundFreezeFlag,
} from './reviewRoundEscalation.ts';

export const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const INVALID_BRANCH_REF_PATTERN = /^[-/]|[/.]$|\/\/|\.\.|@\{|[ ~^:?*[\\]/u;

export function isValidBranchRefName(name: string): boolean {
    if (name === '' || name !== name.trim() || name === '@' || INVALID_BRANCH_REF_PATTERN.test(name)) {
        return false;
    }
    if (Array.from(name).some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f)) {
        return false;
    }
    return name.split('/').every((segment) => segment !== '' && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

export type LivePullRequestBase = {
    number: number;
    state: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    baseRefOid: string;
    baseRefTargetOid: string;
};

export type ReviewPullRequest = LivePullRequestBase & {
    title: string;
    body: string | null;
};

export type FetchBaseAndHeadInput = {
    baseRefName: string;
    baseRefTargetOid: string;
    baseRefOid: string;
    headRefOid: string;
};

export type PrepareReviewPort = {
    primaryRoot: () => string;
    pullRequest: (number: number) => ReviewPullRequest;
    fetchBaseAndHead: (input: FetchBaseAndHeadInput) => string;
    mergeBase: (baseSha: string, headSha: string) => string;
    generalReviewPolicy?: (baseSha: string) => boolean;
    diff: (baseSha: string, headSha: string) => string | Buffer;
    numstat: (baseSha: string, headSha: string) => Buffer;
    showFile: (sha: string, path: string) => string;
    listDecisionFiles: (sha: string) => string[];
    reviews?: (number: number) => PublicReview[];
    reviewComments?: (number: number) => PublicReviewComment[];
    installBundle: (destination: string, files: Record<string, string | Buffer>) => 'recovered' | void;
    log: (message: string) => void;
};

export function parsePrepareReviewArgs(args: string[]): { number?: number; help: boolean } {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const value = Number(args[0]);
    if (!Number.isSafeInteger(value) || value <= 0 || args.length !== 1) {
        fail('usage: pnpm review:prepare <pr-number>');
    }
    return { number: value, help: false };
}

export { reviewBundlePath };

export type ReviewBundleContext = {
    pr: number;
    baseRefName: string;
    baseSha: string;
    headSha: string;
};

export function parseReviewBundleContext(contents: string, label: string): ReviewBundleContext {
    let value: unknown;
    try {
        value = JSON.parse(contents);
    } catch {
        fail(`${label}: invalid review bundle manifest`);
    }
    if (typeof value !== 'object' || value === null) {
        fail(`${label}: invalid review bundle context`);
    }
    const manifest = value as Partial<ReviewBundleContext>;
    if (
        typeof manifest.pr !== 'number' ||
        !Number.isSafeInteger(manifest.pr) ||
        typeof manifest.baseRefName !== 'string' ||
        manifest.baseRefName === '' ||
        typeof manifest.baseSha !== 'string' ||
        manifest.baseSha === '' ||
        typeof manifest.headSha !== 'string' ||
        manifest.headSha === ''
    ) {
        fail(`${label}: invalid review bundle context`);
    }
    return manifest as ReviewBundleContext;
}

export function readReviewBundleContext(destination: string): ReviewBundleContext {
    return parseReviewBundleContext(readFileSync(join(destination, 'manifest.json'), 'utf8'), destination);
}

/**
 * Whether the bundle root already holds a round's documents: `review.json` or `acceptance.json`, the
 * `dossier.json` publication derived from them, or a `stances.json` or `discarded.json` an older
 * round left. Any of them means the bundle records a judgement about a specific head and must not be
 * silently replaced by one about a different base or head.
 */
function hasCallerReviewDocuments(destination: string): boolean {
    return ['stances.json', 'review.json', 'discarded.json', 'acceptance.json', 'dossier.json'].some((name) =>
        existsSync(join(destination, name))
    );
}

function hasCanonicalBundle(destination: string): boolean {
    const entry = lstatSync(destination, { throwIfNoEntry: false });
    if (entry === undefined) {
        return false;
    }
    if (!entry.isDirectory()) {
        fail(`unsafe review bundle destination: ${destination}; retain artifacts and inspect its type before retrying`);
    }
    return true;
}

function assertReusableBundleContext(destination: string, expected: ReviewBundleContext): void {
    if (!hasCanonicalBundle(destination) || !hasCallerReviewDocuments(destination)) {
        return;
    }
    let current: ReviewBundleContext;
    try {
        current = readReviewBundleContext(destination);
    } catch {
        fail(`review bundle context changed for ${destination}`);
    }
    if (
        current.pr !== expected.pr ||
        current.baseRefName !== expected.baseRefName ||
        current.baseSha !== expected.baseSha ||
        current.headSha !== expected.headSha
    ) {
        fail(`review bundle context changed for ${destination}`);
    }
}

function readRequestChangesRounds(
    number: number,
    pullRequest: ReviewPullRequest,
    port: PrepareReviewPort
): number | 'unreadable' {
    if (port.reviews === undefined || port.reviewComments === undefined) {
        return 'unreadable';
    }
    try {
        return countReviewerRequestChangesRoundsInHistory(
            number,
            { state: pullRequest.state, head: pullRequest.headRefOid },
            port.reviews(number),
            port.reviewComments(number)
        );
    } catch {
        return 'unreadable';
    }
}

function pullRequestQuery(extraFields: string): string {
    return `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){nameWithOwner pullRequest(number:$number){number ${extraFields}state headRefName headRefOid baseRefName baseRefOid baseRef{name prefix repository{nameWithOwner} target{__typename oid}}}}}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireSha(value: unknown, message: string): string {
    if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
        fail(message);
    }
    return value;
}

function requireNonEmptyString(value: unknown, message: string): string {
    if (typeof value !== 'string' || value === '') {
        fail(message);
    }
    return value;
}

function queryPullRequestRecord(
    gh: (args: string[]) => string,
    number: number,
    extraFields: string,
    label: string
): Record<string, unknown> {
    const [owner, name, ...rest] = REQUIRED_REPOSITORY.split('/');
    if (!owner || !name || rest.length > 0) {
        fail(`invalid required repository: ${REQUIRED_REPOSITORY}`);
    }
    const query = pullRequestQuery(extraFields);
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
    const response = parseJson<unknown>(gh([...args, '-F', `number=${number}`]), label);
    if (!isRecord(response) || response.errors !== undefined) {
        fail(`${label}: invalid GraphQL pull request response`);
    }
    const repository =
        isRecord(response.data) && isRecord(response.data.repository) ? response.data.repository : undefined;
    if (repository?.nameWithOwner !== REQUIRED_REPOSITORY) {
        fail(`${label}: repository mismatch in GraphQL pull request response`);
    }
    if (!isRecord(repository.pullRequest)) {
        fail(`${label}: pull request #${number} is unavailable`);
    }
    return repository.pullRequest;
}

function parseLiveBaseRefTarget(baseRef: unknown, baseRefName: string, number: number, label: string): string {
    if (!isRecord(baseRef)) {
        fail(`${label}: pull request #${number} baseRef is unavailable`);
    }
    if (baseRef.name !== baseRefName) {
        fail(`${label}: pull request baseRef name mismatch`);
    }
    if (baseRef.prefix !== 'refs/heads/') {
        fail(`${label}: pull request baseRef is not a branch ref`);
    }
    if (!isRecord(baseRef.repository) || baseRef.repository.nameWithOwner !== REQUIRED_REPOSITORY) {
        fail(`${label}: pull request baseRef repository mismatch`);
    }
    const target = isRecord(baseRef.target) ? baseRef.target : undefined;
    if (target?.__typename !== 'Commit') {
        fail(`${label}: pull request baseRef target is not a valid commit`);
    }
    return requireSha(target.oid, `${label}: pull request baseRef target is not a valid commit`);
}

function parseLivePullRequestBaseRecord(
    pr: Record<string, unknown>,
    number: number,
    label: string
): LivePullRequestBase {
    if (pr.number !== number) {
        fail(`${label}: pull request number mismatch`);
    }
    const state = requireNonEmptyString(pr.state, `${label}: missing pull request state`);
    const headRefOid = requireSha(pr.headRefOid, `${label}: invalid pull request headRefOid`);
    const headRefName = requireNonEmptyString(pr.headRefName, `${label}: invalid pull request headRefName`);
    if (headRefName !== headRefName.trim()) {
        fail(`${label}: invalid pull request headRefName`);
    }
    const baseRefName = requireNonEmptyString(pr.baseRefName, `${label}: invalid pull request baseRefName`);
    if (!isValidBranchRefName(baseRefName)) {
        fail(`${label}: invalid pull request baseRefName`);
    }
    const baseRefOid = requireSha(pr.baseRefOid, `${label}: invalid pull request baseRefOid`);
    const baseRefTargetOid = parseLiveBaseRefTarget(pr.baseRef, baseRefName, number, label);
    return { number, state, headRefName, headRefOid, baseRefName, baseRefOid, baseRefTargetOid };
}

export function readLivePullRequestBase(
    gh: (args: string[]) => string,
    number: number,
    label: string
): LivePullRequestBase {
    return parseLivePullRequestBaseRecord(queryPullRequestRecord(gh, number, '', label), number, label);
}

export function readReviewPullRequest(gh: (args: string[]) => string, number: number): ReviewPullRequest {
    const label = `PR #${number}`;
    const pr = queryPullRequestRecord(gh, number, 'title body ', label);
    const base = parseLivePullRequestBaseRecord(pr, number, label);
    if (typeof pr.title !== 'string') {
        fail(`${label}: missing pull request title`);
    }
    if (pr.body !== null && typeof pr.body !== 'string') {
        fail(`${label}: invalid pull request body`);
    }
    return { ...base, title: pr.title, body: pr.body };
}

export function fetchLiveBaseAndHead(
    repository: GitRunner,
    credential: { token: string; helperDir: string },
    input: FetchBaseAndHeadInput
): string {
    const { baseRefName, baseRefTargetOid, baseRefOid, headRefOid } = input;
    if (!isValidBranchRefName(baseRefName)) {
        fail(`invalid base branch name: ${baseRefName}`);
    }
    if (![baseRefTargetOid, baseRefOid, headRefOid].every((sha) => SHA_PATTERN.test(sha))) {
        fail('invalid commit SHA for live base and head fetch');
    }
    const refspec = `refs/heads/${baseRefName}:refs/sourdaw-review-base`;
    const shas = Array.from(new Set([baseRefTargetOid, headRefOid, baseRefOid]));
    return withIsolatedGitTransport(repository, credential, (transport) => {
        transport.run(['fetch', '--no-tags', '--no-write-fetch-head', GITHUB_HTTPS_REMOTE, refspec, ...shas]);
        const oid = transport.capture(['rev-parse', '--verify', 'refs/sourdaw-review-base^{commit}']);
        return requireSha(oid, `fetched base ref refs/heads/${baseRefName} did not resolve to a commit SHA`);
    });
}

export function resolveActualBaseMergeBase(input: {
    baseRefName: string;
    reportedBaseOid: string;
    actualBaseOid: string;
    fetchedBaseOid: string;
    headOid: string;
    mergeBase: (left: string, right: string) => string;
}): string {
    const { baseRefName, reportedBaseOid, actualBaseOid, fetchedBaseOid, headOid, mergeBase } = input;
    if (!isValidBranchRefName(baseRefName)) {
        fail(`invalid base branch name: ${baseRefName}`);
    }
    if (reportedBaseOid === '' || actualBaseOid === '' || fetchedBaseOid === '' || headOid === '') {
        fail('missing commit SHA while resolving actual base merge-base');
    }
    if (reportedBaseOid !== actualBaseOid && mergeBase(reportedBaseOid, actualBaseOid) !== reportedBaseOid) {
        fail(
            `reported baseRefOid ${reportedBaseOid} is not an ancestor of live base ${baseRefName} at ${actualBaseOid}`
        );
    }
    if (fetchedBaseOid !== actualBaseOid && mergeBase(actualBaseOid, fetchedBaseOid) !== actualBaseOid) {
        fail(`live base ${baseRefName} moved non-fast-forward from ${actualBaseOid} to ${fetchedBaseOid}`);
    }
    const baseSha = mergeBase(actualBaseOid, headOid);
    if (baseSha === '') {
        fail(`could not resolve merge-base between ${actualBaseOid} and ${headOid}`);
    }
    if (fetchedBaseOid !== actualBaseOid && mergeBase(fetchedBaseOid, headOid) !== baseSha) {
        fail(
            `live base ${baseRefName} advanced from ${actualBaseOid} to ${fetchedBaseOid} and changed merge-base with ${headOid}`
        );
    }
    return baseSha;
}

export function prepareReview(number: number, port: PrepareReviewPort): string {
    const pullRequest = port.pullRequest(number);
    const fetchedBaseOid = port.fetchBaseAndHead({
        baseRefName: pullRequest.baseRefName,
        baseRefTargetOid: pullRequest.baseRefTargetOid,
        baseRefOid: pullRequest.baseRefOid,
        headRefOid: pullRequest.headRefOid,
    });
    const baseSha = resolveActualBaseMergeBase({
        baseRefName: pullRequest.baseRefName,
        reportedBaseOid: pullRequest.baseRefOid,
        actualBaseOid: pullRequest.baseRefTargetOid,
        fetchedBaseOid,
        headOid: pullRequest.headRefOid,
        mergeBase: port.mergeBase,
    });
    // One numstat read feeds both the size summary and the risk plan, so the sizes the plan reasons
    // about are the exact sizes the bundle reports, and git is not spawned twice for the same diff.
    const numstat = port.numstat(baseSha, pullRequest.headRefOid);
    const agents = port.showFile(baseSha, 'AGENTS.md');
    const claude = port.showFile(baseSha, 'CLAUDE.md');
    const decisionFiles = port.listDecisionFiles(baseSha);
    const files: Record<string, string | Buffer> = {
        'diff.patch': port.diff(baseSha, pullRequest.headRefOid),
        'review-size.json': `${formatReviewDiffSummary(summarizeReviewDiff(port.primaryRoot(), numstat))}\n`,
        'pr.md': `# ${pullRequest.title}\n\n${pullRequest.body ?? ''}\n`,
        'contracts/AGENTS.md': agents,
        'contracts/CLAUDE.md': claude,
    };
    const general = port.generalReviewPolicy?.(baseSha) === true;
    if (!general) {
        files['risk-plan.json'] = `${JSON.stringify(
            planReviewRisk({
                pr: pullRequest.number,
                headSha: pullRequest.headRefOid,
                baseSha,
                paths: changedReviewPaths(port.primaryRoot(), numstat),
            }),
            null,
            4
        )}\n`;
    }
    for (const path of decisionFiles) {
        files[`contracts/${path}`] = port.showFile(baseSha, path);
    }
    // The manifest's own `generated` field is derived from the files assembled above, plus itself,
    // so the recorded list always matches what this run actually writes.
    const generated = [...Object.keys(files), 'manifest.json'].sort();
    const manifest: {
        pr: number;
        baseRefName: string;
        baseSha: string;
        headSha: string;
        generated: string[];
        reviewPolicy?: string;
    } = {
        pr: pullRequest.number,
        baseRefName: pullRequest.baseRefName,
        baseSha,
        headSha: pullRequest.headRefOid,
        generated,
    };
    if (general) {
        manifest.reviewPolicy = 'general-v1';
    }
    files['manifest.json'] = `${JSON.stringify(manifest, null, 4)}\n`;
    const destination = reviewBundlePath(port.primaryRoot(), pullRequest.number, pullRequest.headRefOid);
    assertReusableBundleContext(destination, {
        pr: pullRequest.number,
        baseRefName: pullRequest.baseRefName,
        baseSha,
        headSha: pullRequest.headRefOid,
    });
    const installation = port.installBundle(destination, files);
    if (installation === 'recovered') {
        port.log(
            'Restored the original review bundle intact. Rerun review:prepare to refresh generated PR details if needed.'
        );
    }
    // The escalation warning is advisory at both prepare and publish time. An unreadable public
    // history is logged, never a refusal. Reaching the threshold warns the agent to ask the user;
    // it does not block a later publication.
    const requestChanges = readRequestChangesRounds(number, pullRequest, port);
    port.log(reviewRoundFreezeFlag(number, requestChanges));
    if (requestChanges !== 'unreadable' && requestChanges >= REVIEW_ROUND_FREEZE_THRESHOLD) {
        port.log(reviewRoundEscalationWarning(number, requestChanges));
    }
    port.log(destination);
    return destination;
}

/**
 * The `generated` list a bundle's own `manifest.json` records, or `undefined` when that record is
 * unavailable: no manifest, an unparseable one, one whose `generated` field is missing, or one whose
 * `generated` field holds something other than an array of strings. `undefined` means the generated
 * set is unknown, not empty — `preserveCallerFiles` treats those two differently, and the dossier
 * gate reads a manifest without the entry as a bundle that predates risk plans entirely.
 */
export function readBundleGeneratedSet(destination: string): ReadonlySet<string> | undefined {
    try {
        const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8')) as {
            generated?: unknown;
        };
        return Array.isArray(manifest.generated) &&
            manifest.generated.every((entry): entry is string => typeof entry === 'string')
            ? new Set(manifest.generated)
            : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Copies files from `source` into `target`, preserving subdirectories, except files whose relative
 * path is in `generated`. `generated` is the union of what THIS run generates and — when the
 * previous run's own record is known — what THAT run recorded generating: the bundle directory is
 * keyed by head sha, but `contracts/` is derived from the base sha, which is the moving tip of
 * `main`. A file this run does not generate is not necessarily caller-written — it can be an
 * artifact a previous base produced that the current base no longer does, such as a decision file
 * `main` has since deleted. The previous run's own record of what it generated is what tells the two
 * apart; this run's generated set alone cannot, because anything the base stopped producing looks
 * identical to something a caller wrote.
 *
 * `rootOnly` is set whenever that previous record is unknown — no manifest, one predating this
 * field, or one this function cannot parse. Without it, there is no way to tell a caller's file from
 * a stale artifact of a base that has since moved, so classification falls back to position instead
 * of name: the round's documents — `review.json` and the `dossier.json` derived beside it — sit at
 * the bundle root, and every nested path belongs to the script. A nested file is therefore
 * presumed generated and dropped, not carried forward on a guess.
 */
function preserveCallerFiles(
    source: string,
    target: string,
    generated: ReadonlySet<string>,
    rootOnly: boolean,
    prefix = ''
): void {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
        const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
        const from = join(source, entry.name);
        if (entry.isDirectory()) {
            if (rootOnly) {
                continue;
            }
            preserveCallerFiles(from, target, generated, rootOnly, relative);
            continue;
        }
        if (generated.has(relative)) {
            continue;
        }
        const to = join(target, relative);
        mkdirSync(join(to, '..'), { recursive: true });
        writeFileSync(to, readFileSync(from));
    }
}

export function isProcessAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function bundleSiblingPid(name: string, prefix: string): number | undefined {
    if (!name.startsWith(prefix)) {
        return undefined;
    }
    const match = name.slice(prefix.length).match(/^(\d+)-\d+$/u);
    const pid = Number(match?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return undefined;
    }
    return pid;
}

export function sweepStaleBundleSiblings(
    destination: string,
    checkProcessAlive: (pid: number) => boolean = isProcessAlive
): void {
    const parentDir = dirname(destination);
    if (!hasCanonicalBundle(destination)) {
        return;
    }
    const prefix = `${basename(destination)}.staging-`;
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(prefix)) {
            continue;
        }
        const pid = bundleSiblingPid(entry.name, prefix);
        if (pid === undefined) {
            continue;
        }
        if (!checkProcessAlive(pid)) {
            try {
                rmSync(join(parentDir, entry.name), { recursive: true, force: true });
            } catch {
                // Ignore cleanup race if concurrently removed.
            }
        }
    }
}

function recoverInterruptedBundle(
    destination: string,
    files: Record<string, string | Buffer>,
    checkProcessAlive: (pid: number) => boolean
): boolean {
    const parentDir = dirname(destination);
    if (hasCanonicalBundle(destination) || !existsSync(parentDir)) {
        return false;
    }
    const siblings = readdirSync(parentDir, { withFileTypes: true });
    const recoveryMessage = `review bundle recovery uncertain: ${destination}; inspect preserved siblings before retrying`;
    const stagingPrefix = `${basename(destination)}.staging-`;
    let hasStaging = false;
    for (const entry of siblings) {
        if (!entry.name.startsWith(stagingPrefix)) {
            continue;
        }
        hasStaging = true;
        const pid = bundleSiblingPid(entry.name, stagingPrefix);
        if (!entry.isDirectory() || pid === undefined || checkProcessAlive(pid)) {
            fail(recoveryMessage);
        }
    }
    const prefix = `${basename(destination)}.previous-`;
    const candidates = siblings.filter((entry) => entry.name.startsWith(prefix));
    if (candidates.length === 0) {
        if (hasStaging) {
            fail(recoveryMessage);
        }
        return false;
    }
    const candidate = candidates[0];
    if (candidates.length !== 1 || candidate === undefined || !candidate.isDirectory()) {
        fail(recoveryMessage);
    }
    const pid = bundleSiblingPid(candidate.name, prefix);
    if (pid === undefined || checkProcessAlive(pid)) {
        fail(recoveryMessage);
    }
    const previous = join(parentDir, candidate.name);
    const manifestPath = join(previous, 'manifest.json');
    const patchPath = join(previous, 'diff.patch');
    if (
        !lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile() ||
        !lstatSync(patchPath, { throwIfNoEntry: false })?.isFile()
    ) {
        fail(recoveryMessage);
    }
    const expected = parseReviewBundleContext((files['manifest.json'] ?? '').toString(), destination);
    const priorManifest = readFileSync(manifestPath, 'utf8');
    let original: ReviewBundleContext;
    try {
        original = parseReviewBundleContext(priorManifest, previous);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fail(`${recoveryMessage}: ${detail}`);
    }
    const freshPatch = files['diff.patch'];
    if (
        original.pr !== expected.pr ||
        original.baseRefName !== expected.baseRefName ||
        original.baseSha !== expected.baseSha ||
        original.headSha !== expected.headSha ||
        freshPatch === undefined
    ) {
        fail(recoveryMessage);
    }
    const expectedPatch = typeof freshPatch === 'string' ? Buffer.from(freshPatch) : freshPatch;
    if (!readFileSync(patchPath).equals(expectedPatch)) {
        fail(recoveryMessage);
    }
    const expectedGenerated = Object.keys(files);
    const previousGenerated = readBundleGeneratedSet(previous);
    if (
        previousGenerated === undefined ||
        previousGenerated.size !== expectedGenerated.length ||
        expectedGenerated.some((path) => !previousGenerated.has(path))
    ) {
        fail(recoveryMessage);
    }
    for (const [path, contents] of Object.entries(files)) {
        let parent = previous;
        for (const component of path.split('/').slice(0, -1)) {
            parent = join(parent, component);
            if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
                fail(recoveryMessage);
            }
        }
        if (!lstatSync(join(previous, path), { throwIfNoEntry: false })?.isFile()) {
            fail(recoveryMessage);
        }
        if (path === 'pr.md' || path === 'diff.patch') {
            continue;
        }
        const expectedBytes = typeof contents === 'string' ? Buffer.from(contents) : contents;
        if (!readFileSync(join(previous, path)).equals(expectedBytes)) {
            fail(recoveryMessage);
        }
    }
    renameSync(previous, destination);
    return true;
}

export function installBundleAtomically(
    destination: string,
    files: Record<string, string | Buffer>,
    checkProcessAlive: (pid: number) => boolean = isProcessAlive
): 'recovered' | void {
    if (recoverInterruptedBundle(destination, files, checkProcessAlive)) {
        return 'recovered';
    }
    const staging = `${destination}.staging-${process.pid}-${Date.now()}`;
    const previous = `${destination}.previous-${process.pid}-${Date.now()}`;
    if (lstatSync(previous, { throwIfNoEntry: false }) !== undefined) {
        fail(`review bundle replacement target exists: ${previous}; inspect preserved evidence before retrying`);
    }
    if (lstatSync(staging, { throwIfNoEntry: false }) !== undefined) {
        fail(`review bundle staging target exists: ${staging}; inspect preserved evidence before retrying`);
    }
    sweepStaleBundleSiblings(destination, checkProcessAlive);
    mkdirSync(dirname(destination), { recursive: true });
    mkdirSync(staging);
    try {
        for (const [relative, contents] of Object.entries(files)) {
            const target = join(staging, relative);
            mkdirSync(join(target, '..'), { recursive: true });
            writeFileSync(target, contents);
        }
        if (hasCanonicalBundle(destination)) {
            const previousGenerated = readBundleGeneratedSet(destination);
            const generated = new Set([...(previousGenerated ?? []), ...Object.keys(files)]);
            preserveCallerFiles(destination, staging, generated, previousGenerated === undefined);
            if (lstatSync(previous, { throwIfNoEntry: false }) !== undefined) {
                fail(`review bundle replacement target exists: ${previous}; inspect preserved evidence before retrying`);
            }
            renameSync(destination, previous);
            renameSync(staging, destination);
            rmSync(previous, { recursive: true, force: true });
        } else {
            renameSync(staging, destination);
        }
    } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
    }
}

export function shellPort(session: GhSession, cwd: string = process.cwd()): PrepareReviewPort {
    const primaryRoot = resolvePrimaryRoot(
        (command, args, directory) => spawnCapture(command, args, { cwd: directory, env: githubAuthorizationGitEnv() }),
        cwd
    );
    const repository: GitRunner = {
        capture: (args) => spawnCapture('git', args, { cwd: primaryRoot, env: session.env }),
        run: (args) => {
            spawnCapture('git', args, { cwd: primaryRoot, env: session.env });
        },
    };
    const credential = { token: session.env.GH_TOKEN ?? '', helperDir: session.configDir };
    const gh = (args: string[]) => spawnCapture('gh', args, { cwd: primaryRoot, env: session.env });
    return {
        primaryRoot: () => primaryRoot,
        pullRequest: (number) => readReviewPullRequest(gh, number),
        reviews: (number) => readPublicReviews(gh, number),
        reviewComments: (number) => readPublicReviewComments(gh, number),
        fetchBaseAndHead: (input) => fetchLiveBaseAndHead(repository, credential, input),
        mergeBase: (baseSha, headSha) =>
            spawnCapture('git', ['merge-base', baseSha, headSha], {
                cwd: primaryRoot,
                env: session.env,
            }),
        generalReviewPolicy: (baseSha) => {
            const pin = spawnCapture('git', ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], {
                cwd: primaryRoot,
                env: session.env,
            });
            return readGeneralReviewPolicy(primaryRoot, baseSha, pin, spawnCapture);
        },
        diff: (baseSha, headSha) =>
            spawnCaptureBytes('git', ['diff', `${baseSha}...${headSha}`], {
                cwd: primaryRoot,
                env: session.env,
                // Complete source diffs can exceed 256 MiB; keep this exceptional allowance local.
                maxBufferBytes: 512 * 1024 * 1024,
            }),
        numstat: (baseSha, headSha) =>
            Buffer.from(
                spawnCapture('git', ['diff', '--numstat', '-z', `${baseSha}...${headSha}`], {
                    cwd: primaryRoot,
                    env: session.env,
                    trim: false,
                })
            ),
        showFile: (sha, path) =>
            spawnCapture('git', ['show', `${sha}:${path}`], { cwd: primaryRoot, env: session.env, trim: false }),
        listDecisionFiles: (sha) => {
            try {
                return spawnCapture('git', ['ls-tree', '-r', '--name-only', sha, '--', '.agents/decisions'], {
                    cwd: primaryRoot,
                    env: session.env,
                })
                    .split('\n')
                    .filter((path) => path !== '');
            } catch {
                return [];
            }
        },
        installBundle: installBundleAtomically,
        log: (message) => {
            console.log(message);
        },
    };
}

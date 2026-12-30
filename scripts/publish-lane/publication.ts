import { readCustomLaneId } from '../customLanePath.ts';
import { REQUIRED_BASE_BRANCH, REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import {
    additionalNotesFromBody,
    assertConventionalSubject,
    assertTitleCarriesNoClosingReference,
    composePublishBody,
    conventionalType,
    fail,
    howToTestFromBody,
    issueRelationshipFromBody,
    LEGACY_LANE_BRANCH_PREFIX,
    parseLaneBranch,
    TITLE_PATTERN,
    whatFromBody,
    type IssueRelationship,
} from '../prContract.ts';
import { assertValidTestInstructions } from '../testInstructionValidation.ts';

import { prepareAdoptedPublication } from './adoption.ts';
import { assertBotAuthoredDelta, objectStoreRewritesRefusal, resolvedBaseShas } from './authorship.ts';
import {
    DIRTY_LANE_FAILURE,
    assertPublicationBase,
    laneIssueNumber,
    NO_LANE_SUBJECT_FAILURE,
    resolveAuthorizedLane,
} from './lane-selection.ts';
import { assertPullRequestMetadata, resolvePublishMetadata } from './metadata.ts';

import type {
    AuthorizedResolvedLane,
    ExistingPullRequest,
    PublishLanePort,
    PublishMetadataFlags,
    PublishMetadataTarget,
    RemoteBranchRead,
    ResolvedLane,
    StackPublicationContext,
} from './contracts.ts';

function assertStackBaseUnchanged(
    lane: ResolvedLane,
    port: PublishLanePort,
    stack: StackPublicationContext | undefined,
    headSha: string,
    baseSha: string
): void {
    if (stack === undefined) {
        return;
    }
    const current = port.stackBase?.(lane.path, lane.branch, headSha, baseSha);
    if (JSON.stringify(current) !== JSON.stringify(stack)) {
        fail('stack parent changed during publication; reconcile and retry');
    }
}

function assertStackPullRequest(
    lane: ResolvedLane,
    port: PublishLanePort,
    stack: StackPublicationContext | undefined,
    headSha: string,
    expectedNumber: number | undefined
): void {
    if (stack === undefined) {
        return;
    }
    const existing = port.existingOpenPullRequest(lane.branch);
    if (existing?.baseRefName !== undefined && existing.baseRefName !== stack.branch) {
        fail('stack child pull-request base changed unexpectedly');
    }
    if (existing !== undefined && existing.baseRefName === undefined) {
        fail('stack child pull-request base is unreadable');
    }
    if (existing?.number !== expectedNumber) {
        fail('stack child pull request changed during publication');
    }
    if (port.headSha(lane.path) !== headSha || port.dirty(lane.path)) {
        fail('stack child changed during publication');
    }
}

function assertStackContext(
    lane: ResolvedLane,
    port: PublishLanePort,
    stack: StackPublicationContext | undefined,
    headSha: string,
    baseSha: string,
    expectedNumber: number | undefined
): void {
    assertStackBaseUnchanged(lane, port, stack, headSha, baseSha);
    assertStackPullRequest(lane, port, stack, headSha, expectedNumber);
}

function assertPublishedStack(
    lane: ResolvedLane,
    port: PublishLanePort,
    stack: StackPublicationContext | undefined,
    headSha: string,
    baseSha: string,
    number: number
): void {
    if (stack === undefined) {
        return;
    }
    const after = port.stackBase?.(lane.path, lane.branch, headSha, baseSha);
    const published = port.existingOpenPullRequest(lane.branch);
    if (
        JSON.stringify(after) !== JSON.stringify(stack) ||
        published?.number !== number ||
        published.baseRefName !== stack.branch ||
        published.headRefOid !== headSha
    ) {
        fail('stack publication changed during mutation; publication may be partial, reconcile before retrying');
    }
}

function publicationRemoteBranch(
    lane: ResolvedLane,
    write: PullRequestWrite | undefined,
    headSha: string,
    port: PublishLanePort
): RemoteBranchRead {
    const remoteRead = port.remoteBranchSha(lane.branch);
    if (remoteRead.kind === 'unreadable') {
        fail(`cannot read the remote heads for ${lane.branch}: the remote listing was unreadable`);
    }
    if (remoteRead.kind === 'present' && !port.isAncestor(remoteRead.sha, headSha, lane.path)) {
        fail(`refusing non-fast-forward push of ${lane.branch}`);
    }
    // An open pull request whose head is this branch proves the branch was already published, so a
    // reachable remote must list it. A non-empty listing that omits it is the transport flake this
    // gate exists to refuse — never a first publication — so fail closed rather than read it as
    // absent and silently widen the non-fast-forward check from remote-tip..head to base..head. A
    // conforming lane read its pull request before the push; a legacy lane's open pull request is
    // what authorized it.
    if (remoteRead.kind === 'absent' && (lane.legacy || write?.existing !== undefined)) {
        fail(
            `refusing publication of ${lane.branch}: the remote heads listing did not carry the branch although an open pull request for it exists`
        );
    }
    return remoteRead;
}

function assertPublicationGates(
    lane: ResolvedLane,
    port: PublishLanePort,
    remoteRead: RemoteBranchRead,
    comparisonHead: string,
    excludedBaseShas: string[],
    headSha: string,
    testInstructions: string | undefined
): void {
    // The refusal above proved a present remote tip an ancestor of head, so the delta is exactly
    // the remote tip..head when the branch exists remotely, and the lane-subject range otherwise.
    // These run before every remote write, with the rest of the pre-push refusal set: first the
    // object store must carry no rewrite that could split the gate's read from the push, and only
    // then can a read over that store decide — the authorship gate and the product-scope
    // test-instructions gate both.
    const rewrites = port.objectStoreRewrites(lane.path);
    if (rewrites.graftsFile !== undefined || rewrites.replaceRefs > 0) {
        fail(objectStoreRewritesRefusal(lane.branch, rewrites));
    }
    // Validate structural `--test` constraints (byte limit and screenshot attachment URLs) before
    // any remote write. A legacy lane writes no body, so it skips this check outright.
    if (!lane.legacy && testInstructions !== undefined) {
        assertValidTestInstructions(testInstructions);
    }
    assertBotAuthoredDelta(lane, remoteRead, comparisonHead, excludedBaseShas, headSha, port);
}

function assertPublishTitle(title: string | undefined, lane: ResolvedLane): void {
    if (title === undefined) {
        return;
    }
    if (lane.legacy) {
        fail('--title requires a conforming lane; pre-convention pull requests remain push-only');
    }
    assertConventionalSubject(title, 'pull-request title');
}

function assertPublishSelection(port: PublishLanePort, lane: ResolvedLane, laneIssue: number | undefined): void {
    if (laneIssue !== undefined && !port.issueExists(laneIssue)) {
        fail(`issue #${laneIssue} does not exist in ${REQUIRED_REPOSITORY}`);
    }
    // Publishing never authors a commit message. The only subject this script could invent for
    // uncommitted work is some earlier commit's, which describes a different change; the operator
    // is the one who knows what the leftover files are.
    if (port.dirty(lane.path)) {
        fail(`${lane.branch} ${DIRTY_LANE_FAILURE}`);
    }
}

function ensurePublicationLabel(metadata: PublishMetadataTarget | undefined, port: PublishLanePort): void {
    if (metadata !== undefined) {
        port.ensureModelLabel(metadata.model);
    }
}

function assertPublishedMetadata(
    number: number,
    metadata: PublishMetadataTarget | undefined,
    port: PublishLanePort
): void {
    if (metadata !== undefined) {
        assertPullRequestMetadata(number, metadata, port);
    }
}

function pinPublicationStack(
    lane: ResolvedLane,
    port: PublishLanePort,
    stack: StackPublicationContext | undefined
): void {
    if (stack !== undefined) {
        port.pinStackParent?.(lane.branch, stack.parentNumber);
    }
}

/**
 * A pull request whose head conflicts with its base gets no GitHub merge ref, so no `pull_request`
 * workflow run is created for that head and the required `Gate` check can never appear — waiting on
 * it waits forever. The push and the pull-request write have already succeeded by the time this
 * reads, so a conflict is reported, never refused, and the pull request is never modified.
 *
 * The conflicting paths come from a real in-memory trial merge of the pull request's base and head
 * in the lane, because only the repository can name the actual conflict; a guess or a recorded list
 * would name paths the push never touched. An `UNKNOWN` (or unreadable) mergeability is reported as
 * uncertainty rather than as a conflict, so an unreadable state never sends the operator to resolve
 * a conflict that may not exist.
 */
function reportPullRequestMergeability(
    lane: ResolvedLane,
    number: number,
    base: string,
    head: string,
    port: PublishLanePort
): void {
    const mergeability = port.readPullRequestMergeability(number);
    if (mergeability === 'mergeable') {
        return;
    }
    if (mergeability === 'unknown') {
        port.log(
            `pull request #${number} mergeability is not yet known (GitHub answers UNKNOWN while it computes); ` +
                'check it again before waiting on the required Gate check'
        );
        return;
    }
    port.log(
        `pull request #${number} head ${head} conflicts with its base ${base}: GitHub mints no merge ref for a ` +
            'conflicted head, so no pull_request workflow run is created and the required Gate check cannot appear'
    );
    const paths = port.conflictingPaths(lane.path, base, head);
    if (paths.length === 0) {
        port.log(
            'the local trial merge named no conflicting path; resolve the conflict by hand, then push, before waiting on Gate'
        );
        return;
    }
    port.log(`conflicting paths from the local trial merge (git merge-tree --write-tree ${base} ${head}):`);
    for (const path of paths) {
        port.log(`  ${path}`);
    }
}

function reportNewPullRequestOpeningSize(
    lane: ResolvedLane,
    port: PublishLanePort,
    write: PullRequestWrite | undefined,
    stack: StackPublicationContext | undefined,
    baseSha: string,
    headSha: string
): void {
    if (write === undefined || write.existing !== undefined) {
        return;
    }
    if (stack === undefined || stack.branch === REQUIRED_BASE_BRANCH) {
        port.reportOpeningSize?.(lane.path, baseSha, headSha);
        return;
    }
    port.log('PR size advisory unavailable for an open parent target. Publication will continue.');
}

function reportExistingPullRequestSize(
    lane: ResolvedLane,
    port: PublishLanePort,
    write: PullRequestWrite | undefined,
    stack: StackPublicationContext | undefined,
    baseSha: string,
    headSha: string,
    remoteRead: RemoteBranchRead
): void {
    if (write?.existing === undefined || stack !== undefined || write.existing.baseRefName !== REQUIRED_BASE_BRANCH) {
        return;
    }
    const previousHead = write.existing.headRefOid;
    if (previousHead === undefined) {
        port.log('PR size advisory unavailable. Publication will continue.');
        return;
    }
    if (remoteRead.kind !== 'present' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(remoteRead.sha)) {
        port.log('PR size advisory unavailable. Publication will continue.');
        return;
    }
    if (remoteRead.sha !== previousHead) {
        port.log('PR size advisory unavailable. Publication will continue.');
        return;
    }
    if (previousHead === headSha) {
        return;
    }
    port.reportUpdatingSize?.(lane.path, baseSha, previousHead, headSha);
}

export function publishLane(
    issue: number | undefined,
    port: PublishLanePort,
    relationship?: IssueRelationship,
    testInstructions?: string,
    summary?: string,
    authorization?: AuthorizedResolvedLane,
    metadataFlags?: PublishMetadataFlags,
    title?: string
): number {
    const { worktrees, lane, headSha, baseSha } = resolveAuthorizedLane(issue, port, authorization, (resolved) =>
        assertPublishTitle(title, resolved)
    );
    const adopted = prepareAdoptedPublication(lane, headSha, port);
    const laneIssue = issue ?? laneIssueNumber(lane.branch);
    // Name the resolved selection before anything mutates, so an incorrect target remains visible
    // even when a later gate refuses it.
    port.log(`publishing ${lane.path} on ${lane.branch}`);
    // Validate any registered explicit-lane binding; its identifier no longer gates publication.
    void readCustomLaneId(worktrees[0]?.path ?? lane.path, lane.path);
    assertPublishSelection(port, lane, laneIssue);
    const stack = port.stackBase?.(lane.path, lane.branch, headSha, baseSha);
    const comparisonHead = stack?.head ?? baseSha;
    const excludedBaseShas = resolvedBaseShas(comparisonHead, baseSha, stack?.parentHead);
    const { ahead } = port.aheadBehind(lane.path, comparisonHead, headSha);
    if (ahead < 1) {
        fail('lane must be ahead of origin/main');
    }
    const write = pullRequestWrite(
        laneIssue,
        lane,
        comparisonHead,
        headSha,
        excludedBaseShas,
        port,
        relationship,
        testInstructions,
        summary,
        title
    );
    warnOnBranchTypeMismatch(lane.branch, write, port);
    // Resolved before the push: every refusal it can raise (no model on record, a model token
    // colliding with an existing label, an unknown flag title or label) must land with nothing
    // written, not even the branch push.
    const metadata = resolvePublishMetadata(lane, laneIssue, write?.effectiveTitle, metadataFlags, port);
    port.reportDiff?.(lane.path, comparisonHead, headSha);
    const remoteRead = publicationRemoteBranch(lane, write, headSha, port);
    assertPublicationGates(lane, port, remoteRead, comparisonHead, excludedBaseShas, headSha, testInstructions);
    reportNewPullRequestOpeningSize(lane, port, write, stack, baseSha, headSha);
    reportExistingPullRequestSize(lane, port, write, stack, baseSha, headSha, remoteRead);
    assertPublicationBase(lane.branch, headSha, baseSha, port.baseSha(), 'before the branch push');
    assertStackContext(lane, port, stack, headSha, baseSha, write?.existing?.number);
    const mutationPort = adopted?.bind() ?? port;
    // The pin is permanent (a recorded parent pull request is never replaced), so it waits until
    // no pre-push refusal can fire: a refused publication must leave the descriptor as it found it.
    pinPublicationStack(lane, port, stack);
    mutationPort.push(lane.path, lane.branch, headSha);
    assertPublicationBase(lane.branch, headSha, baseSha, port.baseSha(), 'after the remote branch step');
    assertStackContext(lane, port, stack, headSha, baseSha, write?.existing?.number);
    // The label must exist before any pull-request write can reference it; `--force` makes this
    // create-or-update, and the collision guard in resolution has already proven any same-named
    // label is the mechanism's own, so it is safe on every publish.
    ensurePublicationLabel(metadata, mutationPort);
    const number = pullRequestNumber(lane, write, mutationPort, stack?.branch);
    assertPublishedStack(lane, port, stack, headSha, baseSha, number);
    assertPublishedMetadata(number, metadata, mutationPort);
    reportPullRequestMergeability(lane, number, comparisonHead, headSha, port);
    port.log(String(number));
    return number;
}

/**
 * A conforming lane's number comes from the pull request `pullRequestWrite` already read, because
 * the relationship it must preserve and the create-vs-update decision come out of that one lookup.
 * A legacy lane never reached that lookup, so its number comes from a second, post-push one — which
 * is also what re-proves the pull request that authorized the push is still open.
 */
function pullRequestNumber(
    lane: ResolvedLane,
    write: PullRequestWrite | undefined,
    port: PublishLanePort,
    base?: string
): number {
    if (write === undefined) {
        return legacyPullRequestNumber(lane, port.existingOpenPullRequest(lane.branch));
    }
    const { existing, ...content } = write;
    if (existing === undefined) {
        const input: { branch: string; title: string; body: string; base?: string } = {
            branch: lane.branch,
            title: content.title,
            body: content.body,
        };
        if (base !== undefined) {
            input.base = base;
        }
        return port.createPullRequest(input);
    }
    const update: { body: string; title?: string } = { body: content.body };
    if (content.updateTitle !== undefined) {
        update.title = content.updateTitle;
    }
    port.updatePullRequest(existing.number, update);
    return existing.number;
}

/**
 * The title and body to write, plus the pull request they are written to. `existing` travels with
 * them because it is read once, before the push: the relationship a flagless update must preserve
 * and the create-vs-update decision both come out of that single read.
 *
 * `title` is the title a create writes. `updateTitle` exists only for an explicit correction.
 * `effectiveTitle` is the title GitHub will show after this publish: an explicit title, otherwise
 * the frozen existing title or the lane subject on a fresh create. Label derivation reads
 * `effectiveTitle`, because the label must describe the change the title names, not a follow-up
 * commit the PR was never retitled for.
 */
type PullRequestWrite = {
    title: string;
    effectiveTitle: string;
    updateTitle?: string;
    body: string;
    existing: ExistingPullRequest | undefined;
};

type ExistingPullRequestContent = {
    body?: string;
    title?: string;
};

function readExistingPullRequestContent(
    existing: ExistingPullRequest | undefined,
    title: string | undefined
): ExistingPullRequestContent {
    if (existing === undefined) {
        return {};
    }
    if (typeof existing.body !== 'string') {
        fail('existing pull-request body is unreadable');
    }
    if (typeof existing.title !== 'string') {
        fail('existing pull-request title is unreadable');
    }
    // A title edited by hand on GitHub becomes the effective title unless --title replaces it, and
    // it feeds the body check, the derived labels and the squash subject, so it is held to the same
    // contract as a lane subject before anything is written.
    if (title === undefined) {
        assertKeptTitle(existing.title);
    }
    return { body: existing.body, title: existing.title };
}

/**
 * A typed branch names the change type at `lane:open`; the pull-request title is a separate fact,
 * supplied explicitly or taken from the newest lane commit on a first publish and frozen
 * afterwards. When the two types disagree the reviewer reads a title the branch contradicts, so
 * the publish says so.
 *
 * It warns and never refuses. A refusal has no remedy short of rewriting published history or
 * renaming a branch that stack descriptors, receipts and the pull request all key on, while the
 * disagreement is routinely legitimate: a `feat` lane whose newest commit is a `test:` or `chore:`
 * follow-up. The title is compared, not the newest commit, because after the first publish the
 * title is what the pull request actually shows. `agent/` lanes name no type, so they never warn.
 */
function warnOnBranchTypeMismatch(
    branch: string,
    write: PullRequestWrite | undefined,
    port: Pick<PublishLanePort, 'log'>
): void {
    const branchType = parseLaneBranch(branch)?.prefix;
    if (write === undefined || branchType === undefined || branchType === LEGACY_LANE_BRANCH_PREFIX) {
        return;
    }
    const titleType = conventionalType(write.effectiveTitle);
    if (titleType === undefined || titleType === branchType) {
        return;
    }
    port.log(
        `warning: ${branch} names the change type ${branchType}, but the pull-request title is ` +
            `${JSON.stringify(write.effectiveTitle)} (type ${titleType}); publishing anyway, since the title ` +
            `is independent of the branch type`
    );
}

/**
 * The title and body to write, or `undefined` for a legacy lane, whose pull request this script must
 * not touch. `lane:publish` never authored that pull request — the branch predates the convention
 * and was unpublishable by it — and cannot reproduce it: `laneIssueNumber` reads only the
 * `<type>/<issue>/` shape of a recognised lane branch, so recomposing the body would put `None.` under Related tickets and sever
 * the `Closes #<issue>` a human wrote, and retitling from HEAD would rename it too. Parsing an issue
 * out of the branch slug instead is not the fix; the slug is nobody's record, and a rename would
 * then close the wrong ticket.
 *
 * That exemption covers the lane-subject and relationship rules too, and covers them by returning
 * first. Deriving the title from the newest non-merge commit above `origin/main`, refusing a lane
 * that has none, and carrying an existing `Closes`/`Related` line forward all exist to name a title
 * and a body this script is about to write; a legacy lane writes neither, so the port is never asked
 * and none of those rules can fire. A legacy lane carrying only merges above `origin/main` therefore
 * still publishes, because pushing is the whole of what publishing it means.
 *
 * Structural `--test` validation in `publishLane` is exempted the same way but not by this
 * function: `testInstructions` reaches that check directly, never through the `write` this function
 * returns, so returning `undefined` here does not by itself protect it. That check carries its own
 * `lane.legacy` guard for exactly this reason.
 */
function pullRequestWrite(
    issue: number | undefined,
    lane: ResolvedLane,
    baseSha: string,
    headSha: string,
    excludedBaseShas: string[],
    port: PublishLanePort,
    relationship: IssueRelationship | undefined,
    testInstructions: string | undefined,
    summary: string | undefined,
    title: string | undefined
): PullRequestWrite | undefined {
    if (lane.legacy) {
        return undefined;
    }
    const laneSubject = port.laneSubject(lane.path, baseSha, headSha, excludedBaseShas);
    if (laneSubject === undefined) {
        fail(`${lane.branch} ${NO_LANE_SUBJECT_FAILURE}`);
    }
    assertConventionalSubject(laneSubject, 'pull-request title');
    // The update path overwrites the whole body, so an argumentless run on an issue lane would
    // strip `Closes #<issue>` off a pull request that already carried it. The resolved lane's own
    // branch is the issue of record; `None.` is only for a lane that genuinely has no issue.
    const laneIssue = issue ?? laneIssueNumber(lane.branch);
    if (relationship === 'relates' && laneIssue === undefined) {
        fail('--relates requires an issue lane or issue number');
    }
    const existing = port.existingOpenPullRequest(lane.branch);
    const existingContent = readExistingPullRequestContent(existing, title);
    const existingBody = existingContent.body;
    // An explicit --relates needs nothing recovered from the existing body, so a body with no line
    // naming the lane issue (an umbrella-carried extra, say) does not block it. Without the flag
    // an existing body's relationship carries forward, and a new pull request defaults to closes.
    let existingRelationship: IssueRelationship | undefined;
    if (existingBody !== undefined && relationship === undefined) {
        existingRelationship = issueRelationshipFromBody(existingBody, laneIssue, REQUIRED_REPOSITORY);
    }
    const resolvedRelationship = relationship ?? existingRelationship ?? 'closes';
    let resolvedTestInstructions = testInstructions;
    let resolvedSummary = summary;
    let resolvedAdditionalNotes: string | undefined;
    if (existingBody !== undefined) {
        resolvedTestInstructions ??= howToTestFromBody(existingBody);
        resolvedSummary ??= whatFromBody(existingBody);
        resolvedAdditionalNotes = additionalNotesFromBody(existingBody, laneIssue, REQUIRED_REPOSITORY);
    }
    if (resolvedTestInstructions === undefined) {
        fail('opening a pull request requires --test <instructions>');
    }
    if (resolvedSummary === undefined) {
        fail('opening a pull request requires --summary <text>');
    }
    const pullRequestTitle = title ?? existingContent.title ?? laneSubject;
    const content: Pick<PullRequestWrite, 'title' | 'effectiveTitle' | 'updateTitle'> = {
        title: title ?? laneSubject,
        effectiveTitle: pullRequestTitle,
    };
    if (title !== undefined) {
        content.updateTitle = title;
    }
    return {
        ...content,
        body: composePublishBody(
            laneIssue,
            pullRequestTitle,
            resolvedSummary,
            resolvedTestInstructions,
            resolvedRelationship,
            resolvedAdditionalNotes
        ),
        existing,
    };
}

/** An existing title kept on a rerun meets the whole title contract, or `--title` must replace it. */
function assertKeptTitle(existingTitle: string): void {
    const label = `existing pull-request title ${JSON.stringify(existingTitle)}`;
    if (!TITLE_PATTERN.test(existingTitle)) {
        fail(`${label} is not conventional; pass --title "<conventional-subject>" to replace it`);
    }
    assertTitleCarriesNoClosingReference(existingTitle, label);
}

/**
 * An open pull request for the exact branch is the only thing that authorized this push, and it was
 * proven before the push, not after. If it has closed in between there is nothing to update and
 * nothing this script may author, so it refuses rather than opening a replacement carrying a
 * regenerated body.
 */
function legacyPullRequestNumber(lane: ResolvedLane, existing: ExistingPullRequest | undefined): number {
    if (existing === undefined) {
        fail(
            `${lane.branch} no longer has an open pull request: it was pushed, but a pre-convention ` +
                `lane's pull request is not lane:publish's to open or rewrite`
        );
    }
    return existing.number;
}

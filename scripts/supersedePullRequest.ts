#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { canonicalJson, parseMarkerPayload } from './canonicalRecord.ts';
import { assertPublicationSafeEvidence } from './evidenceSafety.ts';
import {
    assertFindingLineage,
    parseFindingLineage,
    parseFindingLineageDocument,
    renderFindingLineage,
    type FindingLineage,
    type LineageFinding,
} from './findingLineage.ts';
import {
    AUTHOR_BOT_NODE_ID,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
    assertRequiredRepository,
    assertTrustedExecutingBlob,
    authenticateRole,
    isAuthorBotNodeId,
    originMainBlob,
    resolvePrimaryRoot,
    spawnCapture,
} from './githubAppIdentity.ts';
import {
    fail,
    parseSupersessionReceipt,
    PR_STATE,
    supersessionCommentBody,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
} from './prContract.ts';
import { withPullRequestMutationLock, type PullRequestMutationSerialization } from './pullRequestMutationLock.ts';
import { type LaneStack, type SupersessionLaneStack } from './stackedLanes.ts';
import {
    commentClientMutationId,
    isDecimalId,
    shellPort,
    type AddedIssueCommentReceipt,
    type IssueComment,
    type PullRequestCloseReceipt,
    type SupersedePullRequestPort,
    type SupersededPullRequest,
} from './supersedePullRequestGh.ts';
import {
    cleanupStaleLineage,
    parseSupersedeInvocationArgs,
    partitionExpectedStaleComments,
    resolveStaleLineageRecovery,
    staleRecoveryCompensationNote,
    validatedRecoverableStaleLineageComments,
    type StaleLineageRecovery,
    type StaleRecoveryChecks,
    type SupersedePullRequestArgs,
} from './supersedeStaleLineageRecovery.ts';

export type { StaleLineageRecovery, SupersedePullRequestArgs };
const usage =
    'usage: pnpm pr:supersede <old-pr-number> --head <40-hex-sha> --replacement <merged-pr-number> [--superseded-parent <closed-pr-number> [--parent-replacement <merged-parent-replacement-pr-number>]] --lineage <path-to-json> [--recover-stale-lineage <recovered-owner-oid>]';

export function parseSupersedePullRequestArgs(args: string[]): SupersedePullRequestArgs {
    return parseSupersedeInvocationArgs(args, usage);
}

/**
 * The lineage the orchestrator wrote for this supersession, as either the rendered marker body or the
 * bare JSON object. A file that cannot be read is refused by naming it, and a file whose contents do
 * not parse as a lineage is refused by naming it and the contract problem, so a bad document never
 * reads as an absent one.
 */
export function readFindingLineageFile(path: string): FindingLineage {
    let text: string;
    try {
        text = readFileSync(path, 'utf8');
    } catch (error) {
        return fail(`cannot read finding lineage file ${path}: ${errorMessage(error)}`);
    }
    try {
        return parseFindingLineageDocument(text);
    } catch (error) {
        return fail(`finding lineage file ${path} is not a valid lineage: ${errorMessage(error)}`);
    }
}

function assertLineageBinding(lineage: FindingLineage, oldNumber: number, replacementNumber: number): void {
    if (lineage.oldPr !== oldNumber) {
        fail(`finding lineage oldPr ${lineage.oldPr} does not match old pull request ${oldNumber}`);
    }
    if (lineage.replacementPr !== replacementNumber) {
        fail(
            `finding lineage replacementPr ${lineage.replacementPr} does not match replacement pull request ${replacementNumber}`
        );
    }
}

/** The findings the old pull request carries: one per live review thread, keyed by its root comment. */
function lineageFindings(
    number: number,
    port: Pick<SupersedePullRequestPort, 'inspectReviewThreads'>
): LineageFinding[] {
    return port.inspectReviewThreads(number).map((thread) => ({ findingId: thread.rootCommentId, pr: number }));
}

/**
 * The lineage covers the findings read before any mutation. Re-reading the live review threads
 * immediately before the close refuses when that set moved, so a thread added or removed during the
 * transaction cannot let the close record a disposition the lineage never wrote.
 */
function assertFindingsUnchanged(
    number: number,
    covered: readonly LineageFinding[],
    port: SupersedePullRequestPort
): void {
    const current = lineageFindings(number, port);
    const coveredIds = new Set(covered.map((finding) => finding.findingId));
    const currentIds = new Set(current.map((finding) => finding.findingId));
    const added = current.filter((finding) => !coveredIds.has(finding.findingId)).map((finding) => finding.findingId);
    const removed = covered.filter((finding) => !currentIds.has(finding.findingId)).map((finding) => finding.findingId);
    if (added.length === 0 && removed.length === 0) {
        return;
    }
    fail(
        `PR #${number} finding set changed after finding lineage: added ${formatFindingIds(added)}, removed ${formatFindingIds(removed)}; compensating`
    );
}

function formatFindingIds(ids: readonly string[]): string {
    return ids.length === 0 ? 'none' : ids.join(', ');
}

/** Which marker a comment must carry to be part of this transaction, and how a refusal names it. */
export type MarkerSpec = { body: string; label: string };
/** The two markers, in the order the transaction posts them: the receipt, then the lineage. */
type MarkerPair = [receipt: MarkerSpec, lineage: MarkerSpec, ...parentBinding: MarkerSpec[]];
type CreatedMarker = { spec: MarkerSpec; id: string };
type CommentTransaction = { markers: readonly MarkerSpec[]; attempts: number; created: CreatedMarker[] };
const RECEIPT_LABEL = 'supersession comment marker';
const LINEAGE_LABEL = 'finding lineage marker';
const LINEAGE_MARKER = 'sourdaw-lineage-v1';
const SUPERSESSION_RECEIPT_PREFIX = 'Superseded by #';
const PARENT_BINDING_MARKER = 'sourdaw-supersession-parent-v1';
const NESTED_PARENT_BINDING_MARKER = 'sourdaw-supersession-parent-v2';
const PARENT_BINDING_PREFIX = 'sourdaw-supersession-parent-';
const MAX_PARENT_DEPTH = 32;
const MAX_PARENT_BINDING_BYTES = 60_000;

type ProofMarker = Pick<IssueComment, 'id' | 'fullDatabaseId' | 'body' | 'authorNodeId' | 'authorType'>;
type PullRequestProof = Pick<
    SupersededPullRequest,
    | 'number'
    | 'state'
    | 'head'
    | 'headRefName'
    | 'headRepository'
    | 'repository'
    | 'base'
    | 'baseRefOid'
    | 'merged'
    | 'mergeCommit'
    | 'closedAt'
>;
type ParentProvenance = {
    kind: 'final-parent-head' | 'registered-lane-stack';
    forkHead: string;
    admittedParentHead: string | null;
};
type BindingIdentity = { number: number; head: string; branch: string; base: string };
type ReplacementBinding = BindingIdentity & { mergeCommit: string };
export type SupersessionParentBinding = {
    format: 'supersession-parent-v1';
    repository: string;
    child: BindingIdentity & { cachedBase: string | null; sourceRepository: string | null };
    parent: BindingIdentity;
    replacement: ReplacementBinding;
    parentReplacement: ReplacementBinding;
    provenance: ParentProvenance;
};
type CompletedParentBinding = SupersessionParentBinding | NestedParentBinding;
type NestedParentBinding = Omit<SupersessionParentBinding, 'format'> & {
    format: 'supersession-parent-v2';
    parentCompletion: { id: string; fullDatabaseId: string; binding: CompletedParentBinding };
};
type StackedParentProof = {
    parent: PullRequestProof;
    replacement: PullRequestProof;
    receipt: ProofMarker;
    lineage: ProofMarker;
    findingIds: string[];
    dependency?: {
        old: Omit<PullRequestProof, 'state' | 'closedAt'>;
        parentReplacement: PullRequestProof;
    };
    childBaseRef: SupersededPullRequest['baseRef'];
    child: Omit<PullRequestProof, 'state' | 'closedAt'>;
    provenance: ParentProvenance;
    localEvidence: SupersessionLaneStack | undefined;
    historicalBase: string | null;
    completion?: { marker: ProofMarker; binding: CompletedParentBinding; proof: StackedParentProof };
};

function pullRequestProof(value: SupersededPullRequest): PullRequestProof {
    return {
        number: value.number,
        state: value.state,
        head: value.head,
        headRefName: value.headRefName,
        headRepository: value.headRepository,
        repository: value.repository,
        base: value.base,
        baseRefOid: value.baseRefOid,
        merged: value.merged,
        mergeCommit: value.mergeCommit,
        closedAt: value.closedAt,
    };
}

function oldDependencyIdentity(value: SupersededPullRequest): Omit<PullRequestProof, 'state' | 'closedAt'> {
    const { state: _state, closedAt: _closedAt, ...identity } = pullRequestProof(value);
    return identity;
}

function assertFullCommit(value: unknown, label: string): asserts value is string {
    if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) {
        fail(`${label} must be a full commit SHA`);
    }
}

function requireAncestor(port: SupersedePullRequestPort, ancestor: string, descendant: string, label: string): void {
    assertFullCommit(ancestor, label);
    assertFullCommit(descendant, label);
    if (port.isCommitAncestor?.(REQUIRED_REPOSITORY, ancestor, descendant) !== true) {
        fail(`${label} ancestry is not proven`);
    }
}

function assertRegisteredParentBinding(
    stack: LaneStack,
    child: SupersededPullRequest,
    parent: SupersededPullRequest,
    port: SupersedePullRequestPort
): void {
    if (
        stack.childBranch !== child.headRefName ||
        stack.parentBranch !== parent.headRefName ||
        stack.parentPullRequest !== parent.number
    ) {
        fail(`PR #${child.number} has no matching native registered parent provenance`);
    }
    requireAncestor(port, stack.forkHead, child.head, 'registered fork to old child');
    requireAncestor(port, stack.forkHead, parent.head, 'registered fork to final parent');
    requireAncestor(port, stack.parentHead, parent.head, 'registered admitted head to final parent');
}

function registeredParentProvenance(
    stack: LaneStack | undefined,
    stored: ParentProvenance | undefined,
    child: SupersededPullRequest,
    parent: SupersededPullRequest,
    port: SupersedePullRequestPort
): ParentProvenance {
    if (child.headRepository !== REQUIRED_REPOSITORY) {
        fail(`PR #${child.number} head repository has no matching native registered parent provenance`);
    }
    if (stack === undefined && stored === undefined) {
        fail(`PR #${child.number} has no matching native registered parent provenance`);
    }
    let provenance = stored;
    if (provenance === undefined) {
        if (stack === undefined) {
            fail(`PR #${child.number} registered parent provenance is unavailable`);
        }
        provenance = { kind: 'registered-lane-stack', forkHead: stack.forkHead, admittedParentHead: stack.parentHead };
    }
    if (
        stack !== undefined &&
        (stack.forkHead !== provenance.forkHead || stack.parentHead !== provenance.admittedParentHead)
    ) {
        fail(`PR #${child.number} registered parent provenance changed`);
    }
    assertFullCommit(provenance.admittedParentHead, 'registered admitted parent head');
    if (stack === undefined) {
        requireAncestor(port, provenance.forkHead, child.head, 'registered fork to old child');
        requireAncestor(port, provenance.forkHead, parent.head, 'registered fork to final parent');
        requireAncestor(port, provenance.admittedParentHead, parent.head, 'registered admitted head to final parent');
    }
    return provenance;
}

function historicalParentProvenance(
    child: SupersededPullRequest,
    parent: SupersededPullRequest,
    port: SupersedePullRequestPort,
    replay?: CompletedParentBinding
): Pick<StackedParentProof, 'provenance' | 'localEvidence'> {
    assertFullCommit(parent.head, 'old parent head');
    assertFullCommit(child.head, 'old child head');
    if (replay !== undefined && replay.child.sourceRepository !== child.headRepository) {
        fail(`PR #${child.number} completed parent binding child source repository changed`);
    }
    let evidence: SupersessionLaneStack | undefined;
    // A protected-primary branch ledger only attests children published from that repository.
    if (child.headRepository === REQUIRED_REPOSITORY) {
        evidence = structuredClone(port.readSupersessionLaneStack?.(child.headRefName));
    }
    const stack = evidence?.kind === 'registered' ? evidence.stack : undefined;
    const orphanForkHead = evidence?.kind === 'orphan-fork' ? evidence.forkHead : undefined;
    if (stack !== undefined) {
        assertRegisteredParentBinding(stack, child, parent, port);
    }
    if (orphanForkHead !== undefined) {
        if (replay?.provenance.kind === 'registered-lane-stack') {
            fail('stack descriptor missing; restore the recorded descriptor before registered replay');
        }
        requireAncestor(port, orphanForkHead, parent.head, 'orphan fork to final parent');
        requireAncestor(port, orphanForkHead, child.head, 'orphan fork to old child');
    }
    let provenance: StackedParentProof['provenance'];
    if (replay?.provenance.kind === 'registered-lane-stack') {
        provenance = registeredParentProvenance(stack, replay.provenance, child, parent, port);
    } else if (port.isCommitAncestor?.(child.repository, parent.head, child.head) === true) {
        provenance = { kind: 'final-parent-head', forkHead: parent.head, admittedParentHead: null };
    } else {
        if (replay !== undefined) {
            fail(`PR #${child.number} recorded final parent ancestry is not proven`);
        }
        provenance = registeredParentProvenance(stack, undefined, child, parent, port);
    }
    const cachedBase = replay === undefined ? child.baseRefOid : replay.child.cachedBase;
    if (cachedBase !== undefined && cachedBase !== null) {
        requireAncestor(port, cachedBase, parent.head, 'cached child base to final parent');
        requireAncestor(port, cachedBase, child.head, 'cached child base to old child');
    }
    return { provenance, localEvidence: evidence };
}

function replacementBinding(value: PullRequestProof) {
    assertFullCommit(value.mergeCommit, 'replacement binding merge commit');
    return {
        number: value.number,
        head: value.head,
        branch: value.headRefName,
        base: value.base,
        mergeCommit: value.mergeCommit,
    };
}

function parentBindingRecord(proof: StackedParentProof): CompletedParentBinding {
    const child = proof.child;
    const parent = proof.parent;
    const parentReplacement = proof.dependency?.parentReplacement ?? proof.replacement;
    assertPublicationSafeEvidence('supersession parent binding', [
        child.headRefName,
        child.base,
        parent.headRefName,
        parent.base,
        proof.replacement.headRefName,
        parentReplacement.headRefName,
    ]);
    const binding: SupersessionParentBinding = {
        format: 'supersession-parent-v1',
        repository: REQUIRED_REPOSITORY,
        child: {
            number: child.number,
            head: child.head,
            branch: child.headRefName,
            base: child.base,
            cachedBase: proof.historicalBase,
            sourceRepository: child.headRepository,
        },
        parent: { number: parent.number, head: parent.head, branch: parent.headRefName, base: parent.base },
        replacement: replacementBinding(proof.replacement),
        parentReplacement: replacementBinding(parentReplacement),
        provenance: proof.provenance,
    };
    if (proof.completion === undefined) {
        return binding;
    }
    return {
        ...binding,
        format: 'supersession-parent-v2',
        parentCompletion: {
            id: proof.completion.marker.id,
            fullDatabaseId: proof.completion.marker.fullDatabaseId,
            binding: proof.completion.binding,
        },
    };
}

export function renderSupersessionParentBinding(record: CompletedParentBinding): string {
    const binding = readSupersessionParentBinding(record);
    assertParentBindingChain(binding);
    const prefix = binding.format === 'supersession-parent-v1' ? PARENT_BINDING_MARKER : NESTED_PARENT_BINDING_MARKER;
    const body = `${prefix} ${canonicalJson(binding)}`;
    assertParentBindingSize(body);
    return body;
}

function assertParentBindingChain(binding: CompletedParentBinding): void {
    const originals = new Set<number>();
    const replacements = new Map<number, ReplacementBinding>();
    let current = binding;
    while (true) {
        if (originals.has(current.child.number)) {
            fail('supersession parent binding contains a cycle');
        }
        originals.add(current.child.number);
        for (const replacement of [current.replacement, current.parentReplacement]) {
            const previous = replacements.get(replacement.number);
            if (previous !== undefined && canonicalJson(previous) !== canonicalJson(replacement)) {
                fail('supersession parent binding has contradictory repeated replacement identities');
            }
            replacements.set(replacement.number, replacement);
        }
        if (originals.has(current.parent.number)) {
            fail('supersession parent binding contains a cycle');
        }
        if (current.format === 'supersession-parent-v1') {
            originals.add(current.parent.number);
            break;
        }
        current = current.parentCompletion.binding;
    }
    if ([...replacements.keys()].some((number) => originals.has(number))) {
        fail('supersession parent binding replacement reuses an original identity');
    }
}

function bindingObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(`supersession parent binding ${label} must be an object`);
    }
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== keys.length || Object.keys(record).some((key) => !keys.includes(key))) {
        fail(`supersession parent binding ${label} has unexpected keys`);
    }
    return record;
}

function bindingString(value: unknown, label: string): string {
    if (typeof value !== 'string') {
        fail(`supersession parent binding ${label} must be a string`);
    }
    assertPublicationSafeEvidence(`supersession parent binding ${label}`, [value]);
    return value;
}

function bindingCommit(value: unknown): string {
    assertFullCommit(value, 'supersession parent binding commit');
    return value;
}

function nullableBindingCommit(value: unknown): string | null {
    return value === null ? null : bindingCommit(value);
}

function bindingSourceRepository(value: unknown): string | null {
    if (value === null) {
        return null;
    }
    return bindingString(value, 'child source repository');
}

const IDENTITY_KEYS = ['number', 'head', 'branch', 'base'];

function readBindingIdentity(value: Record<string, unknown>): BindingIdentity {
    if (typeof value.number !== 'number' || !Number.isSafeInteger(value.number) || value.number <= 0) {
        fail('supersession parent binding PR number must be a positive safe integer');
    }
    return {
        number: value.number,
        head: bindingCommit(value.head),
        branch: bindingString(value.branch, 'branch'),
        base: bindingString(value.base, 'base'),
    };
}

function readReplacementBinding(value: unknown): ReplacementBinding {
    const record = bindingObject(value, [...IDENTITY_KEYS, 'mergeCommit'], 'replacement');
    return { ...readBindingIdentity(record), mergeCommit: bindingCommit(record.mergeCommit) };
}

function readParentProvenance(value: unknown): ParentProvenance {
    const record = bindingObject(value, ['kind', 'forkHead', 'admittedParentHead'], 'provenance');
    if (record.kind !== 'final-parent-head' && record.kind !== 'registered-lane-stack') {
        fail('supersession parent binding provenance kind is invalid');
    }
    const admittedParentHead = nullableBindingCommit(record.admittedParentHead);
    if ((record.kind === 'final-parent-head') !== (admittedParentHead === null)) {
        fail('supersession parent binding provenance admission is contradictory');
    }
    return { kind: record.kind, forkHead: bindingCommit(record.forkHead), admittedParentHead };
}

function assertParentBindingIdentities(record: SupersessionParentBinding): void {
    const { child, parent, replacement, parentReplacement } = record;
    if (record.provenance.kind === 'registered-lane-stack' && child.sourceRepository !== REQUIRED_REPOSITORY) {
        fail('supersession parent binding registered child source repository is invalid');
    }
    if (
        new Set([child.number, parent.number, replacement.number]).size !== 3 ||
        parentReplacement.number === child.number ||
        parentReplacement.number === parent.number ||
        child.base !== parent.branch ||
        parent.base !== replacement.base ||
        parentReplacement.base !== replacement.base
    ) {
        fail('supersession parent binding identities are contradictory');
    }
    if (
        parentReplacement.number === replacement.number &&
        canonicalJson(parentReplacement) !== canonicalJson(replacement)
    ) {
        fail('supersession parent binding replacement identity is contradictory');
    }
}

function readSupersessionParentBinding(value: unknown, depth = 0): CompletedParentBinding {
    if (depth >= MAX_PARENT_DEPTH) {
        fail('supersession parent binding exceeds the maximum depth');
    }
    const nested =
        typeof value === 'object' && value !== null && 'format' in value && value.format === 'supersession-parent-v2';
    const keys = ['format', 'repository', 'child', 'parent', 'replacement', 'parentReplacement', 'provenance'];
    if (nested) {
        keys.push('parentCompletion');
    }
    const record = bindingObject(value, keys, 'record');
    if ((!nested && record.format !== 'supersession-parent-v1') || record.repository !== REQUIRED_REPOSITORY) {
        fail('supersession parent binding format or repository is invalid');
    }
    const child = bindingObject(record.child, [...IDENTITY_KEYS, 'cachedBase', 'sourceRepository'], 'child');
    const parent = readBindingIdentity(bindingObject(record.parent, IDENTITY_KEYS, 'parent'));
    const provenance = readParentProvenance(record.provenance);
    if (provenance.kind === 'final-parent-head' && provenance.forkHead !== parent.head) {
        fail('supersession parent binding final parent is contradictory');
    }
    const binding: SupersessionParentBinding = {
        format: 'supersession-parent-v1',
        repository: REQUIRED_REPOSITORY,
        child: {
            ...readBindingIdentity(child),
            cachedBase: nullableBindingCommit(child.cachedBase),
            sourceRepository: bindingSourceRepository(child.sourceRepository),
        },
        parent,
        replacement: readReplacementBinding(record.replacement),
        parentReplacement: readReplacementBinding(record.parentReplacement),
        provenance,
    };
    if (!nested) {
        assertParentBindingIdentities(binding);
        return binding;
    }
    const completion = bindingObject(record.parentCompletion, ['id', 'fullDatabaseId', 'binding'], 'parent completion');
    const id = bindingString(completion.id, 'parent completion id');
    if (
        id === '' ||
        id.length > 256 ||
        !isDecimalId(completion.fullDatabaseId) ||
        completion.fullDatabaseId.length > 32
    ) {
        fail('supersession parent completion marker identity is invalid');
    }
    const completed = readSupersessionParentBinding(completion.binding, depth + 1);
    const result: NestedParentBinding = {
        ...binding,
        format: 'supersession-parent-v2',
        parentCompletion: { id, fullDatabaseId: completion.fullDatabaseId, binding: completed },
    };
    assertNestedParentBindingIdentities(result);
    return result;
}

function assertNestedParentBindingIdentities(record: NestedParentBinding): void {
    const { child, parent, replacement, parentReplacement, parentCompletion } = record;
    const completedChild = parentCompletion.binding.child;
    if (
        new Set([child.number, parent.number, replacement.number]).size !== 3 ||
        parentReplacement.number === child.number ||
        parentReplacement.number === parent.number ||
        child.base !== parent.branch ||
        parent.base === replacement.base ||
        parentReplacement.base !== replacement.base ||
        canonicalJson(readBindingIdentity(completedChild)) !== canonicalJson(parent) ||
        canonicalJson(parentCompletion.binding.replacement) !== canonicalJson(parentReplacement) ||
        (record.provenance.kind === 'registered-lane-stack' && child.sourceRepository !== REQUIRED_REPOSITORY) ||
        (parentReplacement.number === replacement.number &&
            canonicalJson(parentReplacement) !== canonicalJson(replacement))
    ) {
        fail('nested supersession parent binding identities are contradictory');
    }
}

function assertParentBindingSize(body: string): void {
    if (Buffer.byteLength(body, 'utf8') > MAX_PARENT_BINDING_BYTES) {
        fail('supersession parent binding exceeds the maximum byte size');
    }
}

export function parseSupersessionParentBinding(body: string): CompletedParentBinding {
    assertParentBindingSize(body);
    const marker = body.startsWith(`${PARENT_BINDING_MARKER} `) ? PARENT_BINDING_MARKER : NESTED_PARENT_BINDING_MARKER;
    const prefix = `${marker} `;
    if (!body.startsWith(prefix)) {
        fail('supersession parent binding marker is missing');
    }
    const record = readSupersessionParentBinding(
        parseMarkerPayload(body.slice(prefix.length), 'supersession parent binding')
    );
    if (renderSupersessionParentBinding(record) !== body) {
        fail('supersession parent binding marker is not canonical');
    }
    return record;
}

function completedParentCompletion(child: SupersededPullRequest): {
    marker: ProofMarker;
    binding: CompletedParentBinding;
} {
    const candidates = child.comments.filter((comment) => comment.body.startsWith(PARENT_BINDING_PREFIX));
    const [marker] = candidates;
    if (candidates.length !== 1 || marker === undefined) {
        fail(`PR #${child.number} does not have exactly one supersession parent binding marker`);
    }
    return {
        marker: proofMarker(marker, 'completed supersession parent binding'),
        binding: parseSupersessionParentBinding(marker.body),
    };
}

function completedParentBinding(child: SupersededPullRequest): CompletedParentBinding {
    return completedParentCompletion(child).binding;
}

function stackedParentMarker(proof: StackedParentProof): MarkerSpec {
    return {
        body: renderSupersessionParentBinding(parentBindingRecord(proof)),
        label: 'supersession parent binding marker',
    };
}

function inspectDependencyProof(
    old: SupersededPullRequest,
    replacement: SupersededPullRequest,
    parent: SupersededPullRequest,
    parentReplacementNumber: number,
    port: SupersedePullRequestPort
): NonNullable<StackedParentProof['dependency']> {
    if (
        !Number.isSafeInteger(parentReplacementNumber) ||
        parentReplacementNumber <= 0 ||
        [old.number, replacement.number, parent.number].includes(parentReplacementNumber)
    ) {
        fail('parent replacement must differ from the old, replacement and parent pull requests');
    }
    const parentReplacement = port.inspect(parentReplacementNumber);
    assertReplacementIdentityAndMerge(parentReplacement, parentReplacementNumber, old);
    if (
        !replacement.merged ||
        !parentReplacement.merged ||
        replacement.base !== REQUIRED_BASE_BRANCH ||
        parentReplacement.base !== replacement.base
    ) {
        fail('distinct replacements must both be merged into main');
    }
    assertFullCommit(old.head, 'old child head');
    assertFullCommit(parent.head, 'old parent head');
    assertFullCommit(replacement.head, 'child replacement source head');
    assertFullCommit(replacement.mergeCommit, 'child replacement merge commit');
    assertFullCommit(parentReplacement.head, 'parent replacement source head');
    assertFullCommit(parentReplacement.mergeCommit, 'parent replacement merge commit');
    if (port.isCommitAncestor?.(old.repository, parentReplacement.mergeCommit, replacement.head) !== true) {
        fail(
            `parent replacement PR #${parentReplacementNumber} merge commit is not proven in child replacement source head`
        );
    }
    return { old: oldDependencyIdentity(old), parentReplacement: pullRequestProof(parentReplacement) };
}

function proofMarker(comment: IssueComment, label: string): ProofMarker {
    if (
        comment.id === '' ||
        !isDecimalId(comment.fullDatabaseId) ||
        !isAuthorBotActor(comment.authorNodeId, comment.authorType)
    ) {
        fail(`${label} is not an exact author-bot marker`);
    }
    return {
        id: comment.id,
        fullDatabaseId: comment.fullDatabaseId,
        body: comment.body,
        authorNodeId: comment.authorNodeId,
        authorType: comment.authorType,
    };
}

function expectedReceiptBody(
    pullRequest: SupersededPullRequest,
    replacementNumber: number,
    expectedHead: string
): string {
    const bound = supersessionCommentBody(replacementNumber, expectedHead);
    if (pullRequest.state !== PR_STATE.CLOSED) {
        return bound;
    }
    const legacy = supersessionCommentBody(replacementNumber);
    const authorComments = pullRequest.comments.filter((comment) =>
        isAuthorBotActor(comment.authorNodeId, comment.authorType)
    );
    const hasLegacy = authorComments.some((comment) => comment.body === legacy);
    const hasBound = authorComments.some((comment) => comment.body === bound);
    return hasLegacy && !hasBound ? legacy : bound;
}

function parentReceipt(parent: SupersededPullRequest, replacementNumber: number): ProofMarker {
    assertFullCommit(parent.head, 'old parent head');
    const candidates = parent.comments.filter((comment) => comment.body.startsWith(SUPERSESSION_RECEIPT_PREFIX));
    const bound = supersessionCommentBody(replacementNumber, parent.head);
    const legacy = supersessionCommentBody(replacementNumber);
    if (candidates.length !== 1) {
        fail(`superseded parent PR #${parent.number} does not have exactly one supersession receipt`);
    }
    const [comment] = candidates;
    if (comment === undefined || (comment.body !== bound && comment.body !== legacy)) {
        if (comment !== undefined && parseSupersessionReceipt(comment.body)?.replacement === replacementNumber) {
            fail(`superseded parent PR #${parent.number} receipt does not match head ${parent.head}`);
        }
        fail(`superseded parent PR #${parent.number} receipt does not name replacement PR #${replacementNumber}`);
    }
    return proofMarker(comment, `superseded parent PR #${parent.number} receipt`);
}

function parentLineageRecord(
    parent: SupersededPullRequest,
    replacementNumber: number
): { marker: ProofMarker; lineage: FindingLineage } {
    const candidates = parent.comments.filter((comment) =>
        comment.body.split('\n').some((line) => line.startsWith(LINEAGE_MARKER))
    );
    if (candidates.length !== 1) {
        fail(`superseded parent PR #${parent.number} does not have exactly one finding lineage marker`);
    }
    const [comment] = candidates;
    if (comment === undefined) {
        fail(`superseded parent PR #${parent.number} has no finding lineage marker`);
    }
    const marker = proofMarker(comment, `superseded parent PR #${parent.number} finding lineage marker`);
    const lineage = parseFindingLineage(comment.body);
    if (lineage === undefined || comment.body !== renderFindingLineage(lineage)) {
        fail(`superseded parent PR #${parent.number} finding lineage marker is not canonical`);
    }
    assertLineageBinding(lineage, parent.number, replacementNumber);
    return { marker, lineage };
}

function parentLineage(
    parent: SupersededPullRequest,
    replacementNumber: number,
    port: Pick<SupersedePullRequestPort, 'inspectReviewThreads'>
): { marker: ProofMarker; findingIds: string[] } {
    const { marker, lineage } = parentLineageRecord(parent, replacementNumber);
    const findings = lineageFindings(parent.number, port);
    assertFindingLineage(lineage, findings);
    return {
        marker,
        findingIds: findings.map((finding) => finding.findingId).sort((left, right) => left.localeCompare(right)),
    };
}

type ParentCompletionReadPort = Pick<
    SupersedePullRequestPort,
    'inspect' | 'inspectReviewThreads' | 'assertCurrentPullRequest'
>;

function completionCore(value: SupersededPullRequest) {
    return { ...pullRequestProof(value), baseRefOid: value.baseRefOid ?? null, mergeCommit: value.mergeCommit ?? null };
}

/** Read-only reuse of the same author markers and total finding coverage used by stacked closure. */
export function inspectNativeParentCompletion(
    input: { parentNumber: number; head: string; replacementNumber: number; sourceCommit: string },
    port: ParentCompletionReadPort
): string {
    assertFullCommit(input.sourceCommit, 'native inspection source commit');
    if (input.parentNumber === input.replacementNumber) {
        fail('native parent and replacement must differ');
    }
    const parent = port.inspect(input.parentNumber);
    assertOldBinding(parent, input.parentNumber, input.head);
    if (
        parent.state !== PR_STATE.CLOSED ||
        parent.merged ||
        parent.base !== 'main' ||
        parent.headRepository !== REQUIRED_REPOSITORY ||
        !parent.closedAt
    ) {
        fail('native inspection requires a closed unmerged main parent');
    }
    const replacement = port.inspect(input.replacementNumber);
    assertReplacementIdentityAndMerge(replacement, input.replacementNumber, parent);
    if (replacement.base !== 'main') {
        fail('native parent replacement must be merged into main');
    }
    assertFullCommit(replacement.head, 'parent replacement source head');
    assertFullCommit(replacement.mergeCommit, 'parent replacement merge');
    const receipt = parentReceipt(parent, replacement.number);
    const lineage = parentLineage(parent, replacement.number, port);
    const refreshed = port.inspect(parent.number);
    const currentReceipt = parentReceipt(refreshed, replacement.number);
    const currentLineage = parentLineage(refreshed, replacement.number, port);
    if (
        JSON.stringify(completionCore(refreshed)) !== JSON.stringify(completionCore(parent)) ||
        JSON.stringify(receipt) !== JSON.stringify(currentReceipt) ||
        JSON.stringify(lineage) !== JSON.stringify(currentLineage)
    ) {
        fail('native parent completion changed during inspection');
    }
    // These independent core witnesses follow the final dependent marker and root reads.
    port.assertCurrentPullRequest(parent.number, parent);
    port.assertCurrentPullRequest(replacement.number, replacement);
    const proof = canonicalJson({
        version: 1,
        sourceCommit: input.sourceCommit,
        parent: completionCore(parent),
        replacement: completionCore(replacement),
        receipt,
        lineage: lineage.marker,
        findingIds: lineage.findingIds,
    });
    if (Buffer.byteLength(proof, 'utf8') > 32768) {
        fail('native parent completion exceeds inspection bound');
    }
    return proof;
}

async function runParentCompletionInspection(
    input: NonNullable<SupersedePullRequestArgs['inspection']>
): Promise<number> {
    const primaryRoot = resolvePrimaryRoot();
    const boundRoot = process.env[TRUSTED_PRIMARY_ROOT_ENV];
    const sourceCommit = process.env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (
        boundRoot === undefined ||
        sourceCommit === undefined ||
        !/^[0-9a-f]{40}$/.test(sourceCommit) ||
        realpathSync(process.cwd()) !== realpathSync(primaryRoot) ||
        realpathSync(boundRoot) !== realpathSync(primaryRoot)
    ) {
        fail('parent inspection requires the protected primary launcher');
    }
    const source = originMainBlob('scripts/supersedePullRequest.ts', primaryRoot, undefined, 'git', sourceCommit);
    if (source === undefined) {
        fail('parent inspection source is unavailable');
    }
    assertTrustedExecutingBlob('scripts/supersedePullRequest.ts', fileURLToPath(import.meta.url), source);
    const auth = await authenticateRole({ primaryRoot, role: 'author' });
    try {
        if (!isAuthorBotNodeId(auth.minted.actorNodeId)) {
            fail('parent inspection requires the immutable author actor');
        }
        const port = shellPort(auth.session, primaryRoot);
        const proof = inspectNativeParentCompletion(
            { ...input, sourceCommit },
            {
                inspect: port.inspect,
                inspectReviewThreads: port.inspectReviewThreads,
                assertCurrentPullRequest: port.assertCurrentPullRequest,
            }
        );
        process.stdout.write(`${proof}\n`);
        return 0;
    } finally {
        auth.session.dispose();
    }
}

function inspectStackedParentProof(
    old: SupersededPullRequest,
    replacement: SupersededPullRequest,
    parentNumber: number,
    port: SupersedePullRequestPort,
    parentReplacementNumber?: number,
    completedReplay = false,
    replayBinding?: CompletedParentBinding,
    ancestors: readonly number[] = []
): StackedParentProof {
    if (ancestors.length >= MAX_PARENT_DEPTH || ancestors.includes(old.number) || ancestors.includes(parentNumber)) {
        fail('superseded parent proof contains a cycle or exceeds the maximum depth');
    }
    if (
        !Number.isSafeInteger(parentNumber) ||
        parentNumber <= 0 ||
        parentNumber === old.number ||
        parentNumber === replacement.number
    ) {
        fail('superseded parent pull request must differ from the old and replacement pull requests');
    }
    const parent = port.inspect(parentNumber);
    if (
        parent.number !== parentNumber ||
        parent.repository !== REQUIRED_REPOSITORY ||
        parent.repository !== old.repository ||
        parent.repository !== replacement.repository
    ) {
        fail(`superseded parent PR #${parentNumber} is not in the required repository`);
    }
    if (parent.state !== PR_STATE.CLOSED || parent.merged || parent.closedAt === null || parent.closedAt === '') {
        fail(`superseded parent PR #${parentNumber} is not closed without merge`);
    }
    if (parent.headRefName !== old.base) {
        fail(`superseded parent PR #${parentNumber} does not own old base ${old.base}`);
    }
    if (parent.headRepository !== old.repository) {
        fail(
            `superseded parent PR #${parentNumber} head repository does not match child base repository ${old.repository}`
        );
    }
    const nested = parent.base !== replacement.base;
    if (nested && !parent.comments.some((comment) => comment.body.startsWith(PARENT_BINDING_PREFIX))) {
        fail(`superseded parent PR #${parentNumber} does not target replacement base ${replacement.base}`);
    }
    let dependency: StackedParentProof['dependency'];
    if (parentReplacementNumber !== undefined) {
        dependency = inspectDependencyProof(old, replacement, parent, parentReplacementNumber, port);
    }
    const parentSuccessor = parentReplacementNumber ?? replacement.number;
    const receipt = parentReceipt(parent, parentSuccessor);
    const lineage = parentLineage(parent, parentSuccessor, port);
    let completion: StackedParentProof['completion'];
    if (nested) {
        const stored = completedParentCompletion(parent);
        const successor = dependency === undefined ? replacement : port.inspect(dependency.parentReplacement.number);
        if (
            dependency !== undefined &&
            JSON.stringify(pullRequestProof(successor)) !== JSON.stringify(dependency.parentReplacement)
        ) {
            fail(`superseded parent PR #${parentNumber} replacement changed during completed proof`);
        }
        if (canonicalJson(stored.binding.replacement) !== canonicalJson(replacementBinding(successor))) {
            fail(`superseded parent PR #${parentNumber} completed replacement changed`);
        }
        const completedProof = inspectStackedParentProof(
            parent,
            successor,
            stored.binding.parent.number,
            port,
            stored.binding.parentReplacement.number === successor.number
                ? undefined
                : stored.binding.parentReplacement.number,
            true,
            stored.binding,
            [...ancestors, old.number]
        );
        completion = { ...stored, proof: completedProof };
    }
    const child = inspectStackedChild(old, port);
    const childBaseRef = checkedChildBaseRef(child, parent, completedReplay);
    const provenance = historicalParentProvenance(child, parent, port, replayBinding);
    if (dependency !== undefined) {
        dependency = { ...dependency, old: oldDependencyIdentity(child) };
    }
    const proof: StackedParentProof = {
        parent: pullRequestProof(parent),
        replacement: pullRequestProof(replacement),
        receipt,
        lineage: lineage.marker,
        findingIds: lineage.findingIds,
        dependency,
        childBaseRef,
        child: oldDependencyIdentity(child),
        ...provenance,
        historicalBase: replayBinding === undefined ? (child.baseRefOid ?? null) : replayBinding.child.cachedBase,
    };
    if (completion !== undefined) {
        proof.completion = completion;
    }
    if (replayBinding !== undefined && canonicalJson(parentBindingRecord(proof)) !== canonicalJson(replayBinding)) {
        fail(`PR #${child.number} completed parent binding does not match current identities`);
    }
    proofAuthorities(proof);
    return proof;
}

function inspectStackedChild(old: SupersededPullRequest, port: SupersedePullRequestPort): SupersededPullRequest {
    const child = port.inspect(old.number);
    assertOldBinding(child, old.number, old.head);
    if (child.base !== old.base || child.state !== old.state || child.closedAt !== old.closedAt) {
        fail(`PR #${old.number} changed during stacked base proof`);
    }
    return child;
}

function checkedChildBaseRef(
    child: SupersededPullRequest,
    parent: Pick<SupersededPullRequest, 'number' | 'head'>,
    completedReplay: boolean
): SupersededPullRequest['baseRef'] {
    const ref = child.baseRef;
    if (ref === undefined || ref === null) {
        if (completedReplay) {
            return null;
        }
        fail(`PR #${child.number} live base ref is missing`);
    }
    if (
        ref.repository !== child.repository ||
        ref.name !== child.base ||
        !/^[0-9a-f]{40}$/.test(parent.head) ||
        ref.target !== parent.head
    ) {
        fail(`PR #${child.number} live base ref does not identify superseded parent PR #${parent.number} final head`);
    }
    return { name: ref.name, repository: ref.repository, target: ref.target };
}

function assertStackedParentProofUnchanged(
    initial: StackedParentProof,
    old: SupersededPullRequest,
    port: SupersedePullRequestPort
): void {
    const replacement = port.inspect(initial.replacement.number);
    assertReplacementIdentityAndMerge(replacement, initial.replacement.number, old);
    const current = inspectStackedParentProof(
        old,
        replacement,
        initial.parent.number,
        port,
        initial.dependency?.parentReplacement.number
    );
    if (JSON.stringify(current) !== JSON.stringify(initial)) {
        fail(`superseded parent PR #${initial.parent.number} proof changed during supersession; compensating`);
    }
}

// Registration, including its absence, can change while GitHub answers the final authority reads.
function assertLocalStackEvidenceCurrent(proof: StackedParentProof | undefined, port: SupersedePullRequestPort): void {
    for (let level = proof; level !== undefined; level = level.completion?.proof) {
        if (level.child.headRepository !== REQUIRED_REPOSITORY) {
            continue;
        }
        const evidence = port.readSupersessionLaneStack?.(level.child.headRefName);
        if (!isDeepStrictEqual(evidence, level.localEvidence)) {
            fail(`PR #${level.child.number} local stack evidence changed during supersession`);
        }
    }
}

function assertParentMarkersCurrent(
    initial: StackedParentProof,
    port: SupersedePullRequestPort,
    refreshFindings = false
): void {
    const parent = port.inspect(initial.parent.number);
    const successor = initial.dependency?.parentReplacement.number ?? initial.replacement.number;
    const receipt = parentReceipt(parent, successor);
    const { marker, lineage } = parentLineageRecord(parent, successor);
    // This boundary's full parent proof already confirmed this exact live finding set.
    assertFindingLineage(
        lineage,
        initial.findingIds.map((findingId) => ({ findingId, pr: initial.parent.number }))
    );
    if (
        JSON.stringify(receipt) !== JSON.stringify(initial.receipt) ||
        JSON.stringify(marker) !== JSON.stringify(initial.lineage)
    ) {
        fail(`superseded parent PR #${initial.parent.number} proof changed during supersession; compensating`);
    }
    if (refreshFindings || initial.completion !== undefined) {
        const findings = lineageFindings(parent.number, port);
        assertFindingLineage(lineage, findings);
        if (
            JSON.stringify(findings.map((finding) => finding.findingId).sort()) !== JSON.stringify(initial.findingIds)
        ) {
            fail(`superseded parent PR #${parent.number} findings changed during supersession`);
        }
    }
    if (initial.completion !== undefined) {
        const current = completedParentCompletion(parent);
        if (JSON.stringify(current.marker) !== JSON.stringify(initial.completion.marker)) {
            fail(`superseded parent PR #${parent.number} completed binding changed during supersession`);
        }
        assertParentMarkersCurrent(initial.completion.proof, port, true);
    }
}

function proofAuthorities(proof: StackedParentProof): PullRequestProof[] {
    const authorities = new Map<number, PullRequestProof>();
    const add = (authority: PullRequestProof) => {
        const previous = authorities.get(authority.number);
        if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(authority)) {
            fail(`supersession authority PR #${authority.number} has contradictory identities`);
        }
        authorities.set(authority.number, authority);
    };
    let current: StackedParentProof | undefined = proof;
    while (current !== undefined) {
        add(current.replacement);
        add(current.parent);
        if (current.dependency !== undefined) {
            add(current.dependency.parentReplacement);
        }
        current = current.completion?.proof;
    }
    return [...authorities.values()];
}

/**
 * Finish dependent reads with bound parent markers, then each authority's independent core witness.
 * This finite client observation cut cannot prevent external changes after its final reads.
 */
function assertSupersessionAuthoritiesCurrent(
    replacement: SupersededPullRequest,
    stacked: StackedParentProof | undefined,
    port: SupersedePullRequestPort
): void {
    const authorities: PullRequestProof[] = [pullRequestProof(replacement)];
    if (stacked !== undefined) {
        assertParentMarkersCurrent(stacked, port);
        if (stacked.completion !== undefined) {
            authorities.splice(0, authorities.length, ...proofAuthorities(stacked));
        } else {
            authorities.push(stacked.parent);
            if (stacked.dependency !== undefined) {
                authorities.push(stacked.dependency.parentReplacement);
            }
        }
    }
    for (const authority of authorities) {
        port.assertCurrentPullRequest(authority.number, { ...authority, comments: [] });
    }
}

type SupersessionInput = {
    oldNumber: number;
    expectedHead: string;
    replacementNumber: number;
    supersededParentNumber?: number;
    parentReplacementNumber?: number;
    lineage: FindingLineage;
    authorNodeId: string;
    port: SupersedePullRequestPort;
    recoverStaleLineageOwner?: string;
};

class VerifiedSupersessionCompensationError extends Error {
    readonly refusal: unknown;

    constructor(refusal: unknown) {
        super(errorMessage(refusal), { cause: refusal });
        this.refusal = refusal;
    }
}

type SupersessionOutcome = { success: string } | { compensated: VerifiedSupersessionCompensationError };

/** The production entrypoint holds one shared per-PR owner through reads, writes, replay and compensation. */
export async function serializedSupersedePullRequest(
    primaryRoot: string,
    input: SupersessionInput,
    serialize: PullRequestMutationSerialization = withPullRequestMutationLock
): Promise<string> {
    return serializedPullRequestClosure(
        primaryRoot,
        input.oldNumber,
        'supersession',
        input.port,
        (port) => {
            const stale = resolveStaleLineageRecovery(
                primaryRoot,
                input.oldNumber,
                input.expectedHead,
                input.recoverStaleLineageOwner
            );
            return supersedePullRequest(
                input.oldNumber,
                input.expectedHead,
                input.replacementNumber,
                input.lineage,
                input.authorNodeId,
                port,
                input.supersededParentNumber,
                input.parentReplacementNumber,
                stale?.recovery,
                stale?.assertCurrent
            );
        },
        serialize
    );
}

/** Native closures share ownership and the verified OPEN-compensation release rule. */
export async function serializedPullRequestClosure(
    primaryRoot: string,
    number: number,
    operation: 'supersession' | 'retirement',
    inputPort: SupersedePullRequestPort,
    close: (port: SupersedePullRequestPort) => string,
    serialize: PullRequestMutationSerialization = withPullRequestMutationLock
): Promise<string> {
    let attemptedOwner: string | undefined;
    let unsafeFailure = false;
    let outcome: SupersessionOutcome;
    try {
        outcome = await serialize(primaryRoot, number, (boundary): Promise<SupersessionOutcome> => {
            const markMutation = () => {
                boundary.markRemoteMutationAttempt();
                attemptedOwner = boundary.ownerOid;
            };
            const port: SupersedePullRequestPort = {
                ...inputPort,
                log: () => undefined,
                comment: (number, body) => {
                    markMutation();
                    return inputPort.comment(number, body);
                },
                deleteComment: (id) => {
                    markMutation();
                    inputPort.deleteComment(id);
                },
                close: (number) => {
                    markMutation();
                    return inputPort.close(number);
                },
            };
            // A throw from the executor rejects, so an unsafe failure still reaches the lock as a rejection.
            return new Promise((resolve) => {
                try {
                    resolve({
                        success: close(port),
                    });
                } catch (error) {
                    if (error instanceof VerifiedSupersessionCompensationError) {
                        resolve({ compensated: error });
                        return;
                    }
                    unsafeFailure = true;
                    throw error;
                }
            });
        });
    } catch (error) {
        if (unsafeFailure && attemptedOwner !== undefined) {
            throw new Error(
                `${errorMessage(error)}; PR #${number} ${operation} preserved lock owner ${attemptedOwner}: ` +
                    `pnpm deliver --recover-lock ${number} --owner ${attemptedOwner}`,
                { cause: error }
            );
        }
        throw error;
    }
    if ('compensated' in outcome) {
        throwWithCompensation(outcome.compensated.refusal, []);
    }
    inputPort.log(outcome.success);
    return outcome.success;
}

export function supersedePullRequest(
    oldNumber: number,
    expectedHead: string,
    replacementNumber: number,
    lineage: FindingLineage,
    authorNodeId: string,
    port: SupersedePullRequestPort,
    supersededParentNumber?: number,
    parentReplacementNumber?: number,
    staleLineageRecovery?: StaleLineageRecovery,
    assertStaleLineageRecoveryCurrent?: () => void
): string {
    if (!isAuthorBotNodeId(authorNodeId)) {
        fail(`authenticated author actor ${authorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
    }
    if (oldNumber === replacementNumber) {
        fail('replacement pull request must differ from the old pull request');
    }
    assertLineageBinding(lineage, oldNumber, replacementNumber);
    const coveredFindings = lineageFindings(oldNumber, port);
    assertFindingLineage(lineage, coveredFindings);
    const before = port.inspect(oldNumber);
    const replacement = port.inspect(replacementNumber);
    assertOldBinding(before, oldNumber, expectedHead);
    const markers: MarkerPair = [
        { body: expectedReceiptBody(before, replacementNumber, expectedHead), label: RECEIPT_LABEL },
        { body: renderFindingLineage(lineage), label: LINEAGE_LABEL },
    ];
    if (staleLineageRecovery !== undefined && before.state !== PR_STATE.OPEN) {
        fail(`PR #${oldNumber} stale finding lineage recovery requires an open pull request`);
    }
    const completedReplay = before.state === PR_STATE.CLOSED;
    const replayBinding =
        completedReplay && replacement.base !== before.base ? completedParentBinding(before) : undefined;
    if (completedReplay && replayBinding === undefined) {
        assertCompletedSupersession(before, oldNumber, expectedHead, before.base, markers);
    }
    if (!completedReplay) {
        assertOpen(before, oldNumber);
    }
    const stackedParentProof = assertReplacement(
        replacement,
        replacementNumber,
        before,
        supersededParentNumber,
        port,
        parentReplacementNumber,
        completedReplay,
        replayBinding
    );
    if (stackedParentProof !== undefined) {
        markers.push(stackedParentMarker(stackedParentProof));
    }
    if (before.state === PR_STATE.CLOSED) {
        if (stackedParentProof !== undefined) {
            assertCompletedSupersession(before, oldNumber, expectedHead, before.base, markers);
            const completed = port.inspect(oldNumber);
            assertCompletedSupersession(completed, oldNumber, expectedHead, before.base, markers);
            checkedChildBaseRef(completed, stackedParentProof.parent, true);
            assertFindingsUnchanged(oldNumber, coveredFindings, port);
        }
        assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        port.assertCurrentPullRequest(oldNumber, before);
        assertLocalStackEvidenceCurrent(stackedParentProof, port);
        return logSupersessionSuccess(oldNumber, replacementNumber, port);
    }
    const staleComments =
        staleLineageRecovery &&
        validatedRecoverableStaleLineageComments(
            before.comments,
            oldNumber,
            replacementNumber,
            markers,
            coveredFindings
        );
    const assertLocalProof = () => {
        assertLocalStackEvidenceCurrent(stackedParentProof, port);
        assertStaleLineageRecoveryCurrent?.();
    };
    const beforeStaleDelete = (afterMarkers: SupersededPullRequest) => {
        assertFindingsUnchanged(oldNumber, coveredFindings, port);
        if (stackedParentProof !== undefined) {
            assertStackedParentProofUnchanged(stackedParentProof, before, port);
            checkedChildBaseRef(afterMarkers, stackedParentProof.parent, false);
            assertFindingsUnchanged(oldNumber, coveredFindings, port);
        }
        assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        port.assertCurrentPullRequest(oldNumber, before);
        assertLocalProof();
    };
    closePullRequestWithMarkers(oldNumber, expectedHead, before, markers, port, {
        assertLocalProof,
        beforeMarkers: () => {
            if (stackedParentProof !== undefined) {
                assertStackedParentProofUnchanged(stackedParentProof, before, port);
                assertFindingsUnchanged(oldNumber, coveredFindings, port);
            }
            assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        },
        staleRecovery: staleComments ? { expectedStale: staleComments, beforeStaleDelete } : undefined,
        beforeClose: (markerIds) => {
            assertFindingsUnchanged(oldNumber, coveredFindings, port);
            if (stackedParentProof !== undefined) {
                assertStackedParentProofUnchanged(stackedParentProof, before, port);
                const beforeClose = port.inspect(oldNumber);
                assertStableOpen(beforeClose, oldNumber, expectedHead, before.base);
                checkedChildBaseRef(beforeClose, stackedParentProof.parent, false);
                if (JSON.stringify(closureMarkerIds(beforeClose, oldNumber, markers)) !== JSON.stringify(markerIds)) {
                    fail(`PR #${oldNumber} supersession marker identity changed before close; compensating`);
                }
                assertFindingsUnchanged(oldNumber, coveredFindings, port);
            }
            assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
        },
        afterClose: (verified, markerIds, closeReceipt) => {
            try {
                assertFinalSupersession(
                    verified,
                    oldNumber,
                    expectedHead,
                    before.base,
                    markers,
                    markerIds,
                    closeReceipt
                );
                if (stackedParentProof !== undefined) {
                    assertStackedParentProofUnchanged(stackedParentProof, verified, port);
                    assertFinalSupersession(
                        port.inspect(oldNumber),
                        oldNumber,
                        expectedHead,
                        before.base,
                        markers,
                        markerIds,
                        closeReceipt
                    );
                    assertFindingsUnchanged(oldNumber, coveredFindings, port);
                }
                assertSupersessionAuthoritiesCurrent(replacement, stackedParentProof, port);
            } catch (error) {
                if (stackedParentProof !== undefined) {
                    fail(
                        `stacked supersession authority is ambiguous after closing PR #${oldNumber}: ${errorMessage(error)}`
                    );
                }
                throw error;
            }
        },
    });
    return logSupersessionSuccess(oldNumber, replacementNumber, port);
}

export function closePullRequestWithMarkers(
    number: number,
    expectedHead: string,
    before: SupersededPullRequest,
    markers: readonly MarkerSpec[],
    port: SupersedePullRequestPort,
    checks: {
        assertLocalProof?: () => void;
        beforeMarkers?: () => void;
        staleRecovery?: StaleRecoveryChecks<SupersededPullRequest>;
        beforeClose: (markerIds: string[]) => void;
        afterClose: (verified: SupersededPullRequest, markerIds: string[], receipt: PullRequestCloseReceipt) => void;
    }
): void {
    if (markers.length === 0) {
        fail('closure requires at least one public marker');
    }
    const transaction: CommentTransaction = { markers, attempts: 0, created: [] };
    let closeAttempted = false;
    let closeReceipt: PullRequestCloseReceipt | undefined;
    let staleDeletionAttempted = false;
    try {
        let initial = before.comments;
        if (checks.staleRecovery !== undefined) {
            initial = partitionExpectedStaleComments(before.comments, checks.staleRecovery.expectedStale).remaining;
        }
        checks.beforeMarkers?.();
        for (const marker of markers) {
            ensureMarker(number, marker, initial, transaction, port, checks.assertLocalProof);
        }
        const afterMarkers = port.inspect(number);
        assertStableOpen(afterMarkers, number, expectedHead, before.base);
        let ready = afterMarkers;
        if (checks.staleRecovery !== undefined) {
            ready = cleanupStaleLineage(number, afterMarkers, checks.staleRecovery, {
                validateRemaining: (remaining) => {
                    validatedCommentMarkers(remaining, markers);
                    for (const marker of markers) {
                        requireOneOrMoreCommentMarker(remaining, marker, markers, number);
                    }
                },
                markAttempted: () => {
                    staleDeletionAttempted = true;
                },
                assertLocalProof: checks.assertLocalProof,
                deleteComment: port.deleteComment,
                reinspect: () => {
                    const next = port.inspect(number);
                    assertStableOpen(next, number, expectedHead, before.base);
                    return next;
                },
            });
        }
        for (const marker of markers) {
            convergeCommentMarkers(number, marker, ready, markers, port, checks.assertLocalProof);
        }
        const converged = port.inspect(number);
        assertStableOpen(converged, number, expectedHead, before.base);
        const markerIds = closureMarkerIds(converged, number, markers);
        checks.beforeClose(markerIds);
        port.assertCurrentPullRequest(number, before);
        checks.assertLocalProof?.();
        closeAttempted = true;
        const closeResult = port.close(number);
        assertCloseReceipt(closeResult);
        closeReceipt = closeResult;
        const verified = port.inspect(number);
        checks.afterClose(verified, markerIds, closeReceipt);
        port.assertCurrentPullRequest(number, verified);
        checks.assertLocalProof?.();
    } catch (error) {
        compensateSupersession(
            number,
            before,
            transaction,
            closeAttempted,
            closeReceipt,
            staleDeletionAttempted,
            port,
            error
        );
    }
}

function logSupersessionSuccess(oldNumber: number, replacementNumber: number, port: SupersedePullRequestPort): string {
    const success = `pull-request-superseded:${oldNumber}:${replacementNumber}`;
    port.log(success);
    return success;
}

/** Posts `spec` unless the pull request already carries it, recording the attempt before the write. */
function ensureMarker(
    number: number,
    spec: MarkerSpec,
    comments: IssueComment[],
    transaction: CommentTransaction,
    port: SupersedePullRequestPort,
    assertLocalProof?: () => void
): void {
    if (findReusableComment(comments, spec, transaction.markers) !== undefined) {
        return;
    }
    assertLocalProof?.();
    transaction.attempts += 1;
    const added = port.comment(number, spec.body);
    const id = assertCommentReceipt(added, commentClientMutationId(number, spec.body));
    assertCommentBody(added, spec.body);
    transaction.created.push({ spec, id });
}

function compensateSupersession(
    number: number,
    before: SupersededPullRequest,
    transaction: CommentTransaction,
    closeAttempted: boolean,
    closeReceipt: PullRequestCloseReceipt | undefined,
    staleDeletionAttempted: boolean,
    port: SupersedePullRequestPort,
    original: unknown
): never {
    const failures: string[] = [];
    let current: SupersededPullRequest | undefined;
    attempt(failures, 'inspect ambiguous supersession transaction', () => {
        current = port.inspect(number);
    });
    if (current === undefined) {
        failures.push('cannot determine ambiguous supersession transaction state');
    } else {
        const stateMayHaveMutated = closeReceipt !== undefined || closeAttempted || staleDeletionAttempted;
        const note = staleRecoveryCompensationNote(
            closeReceipt !== undefined || closeAttempted,
            staleDeletionAttempted
        );
        const unverified = transaction.attempts > transaction.created.length;
        if (note !== null) {
            failures.push(note);
        }
        if (!stateMayHaveMutated && current.state === PR_STATE.CLOSED && transaction.created.length > 0) {
            deleteCreatedNoncanonicalComments(current.comments, transaction, port, failures);
        } else if (unverified) {
            failures.push('ambiguous supersession comment mutation; refusing to delete an unverified comment');
        } else if (transaction.created.length > 0 && !stateMayHaveMutated && current.state === before.state) {
            deleteCreatedComments(current.comments, transaction, port, failures);
        }
    }
    if (
        current !== undefined &&
        current.state === before.state &&
        !closeAttempted &&
        !staleDeletionAttempted &&
        transaction.attempts === transaction.created.length
    ) {
        attempt(failures, 'verify supersession compensation', () => {
            const verified = port.inspect(number);
            const createdRemains = transaction.created.some((created) =>
                verified.comments.some((comment) => comment.id === created.id)
            );
            if (
                verified.state !== before.state ||
                !sameCommentIds(verified.comments, before.comments) ||
                createdRemains
            ) {
                fail(`PR #${number} compensation was not verified`);
            }
        });
        if (failures.length === 0) {
            throw new VerifiedSupersessionCompensationError(original);
        }
    }
    throwWithCompensation(original, failures);
}
function sameCommentIds(left: IssueComment[], right: IssueComment[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const ids = new Set(left.map((comment) => comment.id));
    return ids.size === right.length && right.every((comment) => ids.has(comment.id));
}
function throwWithCompensation(original: unknown, failures: string[]): never {
    const message = errorMessage(original);
    if (failures.length > 0) {
        throw new Error(`${message}; compensation failed: ${failures.join('; ')}`, { cause: original });
    }
    if (original instanceof Error) {
        throw original;
    }
    throw new Error(message);
}
function attempt(failures: string[], label: string, operation: () => void): void {
    try {
        operation();
    } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`);
    }
}
function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
function assertOldBinding(value: SupersededPullRequest, number: number, head: string): void {
    if (value.number !== number || value.repository !== REQUIRED_REPOSITORY) {
        fail(`cannot inspect PR #${number} in ${REQUIRED_REPOSITORY}`);
    }
    if (value.head !== head) {
        fail('supplied head does not match the current pull-request head');
    }
}
function assertOpen(value: SupersededPullRequest, number: number): void {
    if (value.state !== PR_STATE.OPEN) {
        fail(`PR #${number} is ${value.state.toLowerCase()}`);
    }
}
function assertReplacementIdentityAndMerge(
    value: SupersededPullRequest,
    number: number,
    old: SupersededPullRequest
): void {
    if (value.number !== number || value.repository !== REQUIRED_REPOSITORY || value.repository !== old.repository) {
        fail(`replacement PR #${number} is not in the required repository`);
    }
    if (value.state !== PR_STATE.MERGED) {
        fail(`replacement PR #${number} is not merged`);
    }
}
function assertReplacement(
    value: SupersededPullRequest,
    number: number,
    old: SupersededPullRequest,
    supersededParentNumber: number | undefined,
    port: SupersedePullRequestPort,
    parentReplacementNumber?: number,
    completedReplay = false,
    replayBinding?: CompletedParentBinding
): StackedParentProof | undefined {
    assertReplacementIdentityAndMerge(value, number, old);
    if (value.base === old.base) {
        if (parentReplacementNumber !== undefined) {
            fail('parent replacement requires a cross-base superseded parent');
        }
        return undefined;
    }
    if (supersededParentNumber === undefined) {
        fail(`replacement PR #${number} does not target ${old.base}`);
    }
    return inspectStackedParentProof(
        old,
        value,
        supersededParentNumber,
        port,
        parentReplacementNumber,
        completedReplay,
        replayBinding
    );
}
function assertStableOpen(value: SupersededPullRequest, number: number, head: string, base: string): void {
    if (
        value.number !== number ||
        value.repository !== REQUIRED_REPOSITORY ||
        value.state !== PR_STATE.OPEN ||
        value.base !== base
    ) {
        fail(`PR #${number} changed after supersession comment; compensating`);
    }
    if (value.head !== head) {
        fail('pull-request head moved after mutation; compensating');
    }
}
function assertCloseReceipt(receipt: PullRequestCloseReceipt): void {
    if (typeof receipt.closedAt !== 'string' || receipt.closedAt === '') {
        fail('closePullRequest returned an invalid result');
    }
}
function isAuthorBotActor(nodeId: unknown, type: unknown): boolean {
    return type === 'Bot' && typeof nodeId === 'string' && isAuthorBotNodeId(nodeId);
}
function hasExpectedComment(comments: IssueComment[], id: string, body: string): boolean {
    return comments.some(
        (comment) =>
            comment.id === id && comment.body === body && isAuthorBotActor(comment.authorNodeId, comment.authorType)
    );
}
/**
 * Every author-bot comment this transaction owns, held to an exact marker body. A comment by
 * the author bot carrying anything else is not a marker this command wrote, so the transaction
 * refuses rather than reading it as a duplicate to delete.
 */
function validatedCommentMarkers(comments: IssueComment[], markers: readonly MarkerSpec[]): IssueComment[] {
    const bodies = new Set(markers.map((marker) => marker.body));
    const owned = comments.filter((comment) => isAuthorBotNodeId(comment.authorNodeId));
    for (const comment of owned) {
        if (
            !isDecimalId(comment.fullDatabaseId) ||
            !bodies.has(comment.body) ||
            !isAuthorBotActor(comment.authorNodeId, comment.authorType)
        ) {
            fail('owned supersession marker is not an exact author-bot receipt');
        }
    }
    return owned.sort(compareMarkers);
}
function compareMarkers(left: IssueComment, right: IssueComment): number {
    // The smallest decimal fullDatabaseId, then node ID, is the canonical concurrent marker.
    const difference = BigInt(left.fullDatabaseId) - BigInt(right.fullDatabaseId);
    if (difference === 0n) {
        return left.id.localeCompare(right.id);
    }
    return difference < 0n ? -1 : 1;
}
function markerComments(comments: IssueComment[], spec: MarkerSpec, markers: readonly MarkerSpec[]): IssueComment[] {
    return validatedCommentMarkers(comments, markers).filter((comment) => comment.body === spec.body);
}
function requireOneCommentMarker(
    comments: IssueComment[],
    spec: MarkerSpec,
    markers: readonly MarkerSpec[],
    number: number
): IssueComment {
    const matches = markerComments(comments, spec, markers);
    const [marker] = matches;
    if (marker === undefined || matches.length !== 1) {
        fail(`PR #${number} does not have exactly one valid ${spec.label}`);
    }
    return marker;
}
function requireOneOrMoreCommentMarker(
    comments: IssueComment[],
    spec: MarkerSpec,
    markers: readonly MarkerSpec[],
    number: number
): IssueComment {
    const [marker] = markerComments(comments, spec, markers);
    if (marker === undefined) {
        fail(`PR #${number} has no valid ${spec.label}`);
    }
    return marker;
}
function convergeCommentMarkers(
    number: number,
    spec: MarkerSpec,
    value: SupersededPullRequest,
    markers: readonly MarkerSpec[],
    port: SupersedePullRequestPort,
    assertLocalProof?: () => void
): void {
    const canonical = requireOneOrMoreCommentMarker(value.comments, spec, markers, number);
    for (const marker of markerComments(value.comments, spec, markers)) {
        if (marker.id !== canonical.id) {
            assertLocalProof?.();
            port.deleteComment(marker.id);
        }
    }
}
/** Deletes this invocation's noncanonical markers once another invocation has closed the pull request. */
function deleteCreatedNoncanonicalComments(
    comments: IssueComment[],
    transaction: CommentTransaction,
    port: SupersedePullRequestPort,
    failures: string[]
): void {
    for (const created of transaction.created) {
        let canonical: IssueComment;
        try {
            canonical = requireOneOrMoreCommentMarker(comments, created.spec, transaction.markers, 0);
        } catch (error) {
            failures.push(`inspect concurrent supersession markers: ${errorMessage(error)}`);
            return;
        }
        if (canonical.id === created.id || !hasExpectedComment(comments, created.id, created.spec.body)) {
            failures.push("concurrent closure retained this invocation's canonical or unverified supersession comment");
            return;
        }
        attempt(failures, 'delete noncanonical supersession comment', () => port.deleteComment(created.id));
    }
}
/** Every acknowledged marker must be observed exact before deletion can account for it. */
function deleteCreatedComments(
    comments: IssueComment[],
    transaction: CommentTransaction,
    port: SupersedePullRequestPort,
    failures: string[]
): void {
    const altered = transaction.created.filter(
        (created) =>
            comments.some((comment) => comment.id === created.id) &&
            !hasExpectedComment(comments, created.id, created.spec.body)
    );
    if (altered.length > 0) {
        failures.push(`${altered.length} created supersession marker(s) are no longer exact; refusing to roll back`);
        return;
    }
    const missing = transaction.created.filter((created) => !comments.some((comment) => comment.id === created.id));
    if (missing.length > 0) {
        failures.push(
            `${missing.length} acknowledged supersession marker(s) are missing from observation; rollback remains unverified`
        );
    }
    for (const created of transaction.created) {
        if (hasExpectedComment(comments, created.id, created.spec.body)) {
            attempt(failures, 'delete supersession comment', () => port.deleteComment(created.id));
        }
    }
}
function findReusableComment(
    comments: IssueComment[],
    spec: MarkerSpec,
    markers: readonly MarkerSpec[]
): IssueComment | undefined {
    return markerComments(comments, spec, markers)[0];
}
function assertFinalSupersession(
    value: SupersededPullRequest,
    number: number,
    head: string,
    base: string,
    markers: MarkerPair,
    markerIds: readonly string[],
    closeReceipt: PullRequestCloseReceipt
): void {
    if (value.number !== number || value.repository !== REQUIRED_REPOSITORY || value.head !== head) {
        fail('pull-request head moved after mutation; compensating');
    }
    if (value.base !== base) {
        fail('pull-request base changed after mutation; compensating');
    }
    if (value.state !== PR_STATE.CLOSED || value.closedAt !== closeReceipt.closedAt) {
        fail(`PR #${number} was closed by another actor`);
    }
    if (!hasExpectedComment(value.comments, markerIds[0]!, markers[0].body)) {
        fail(`supersession comment receipt ${markerIds[0]} is not present on PR #${number}`);
    }
    if (!hasExpectedComment(value.comments, markerIds[1]!, markers[1].body)) {
        fail(`finding lineage marker ${markerIds[1]} is not present on PR #${number}`);
    }
    for (const [index, marker] of markers.entries()) {
        if (requireOneCommentMarker(value.comments, marker, markers, number).id !== markerIds[index]) {
            fail(`PR #${number} ${marker.label} identity changed after closure`);
        }
    }
}
function assertCompletedSupersession(
    value: SupersededPullRequest,
    number: number,
    head: string,
    base: string,
    markers: MarkerPair
): void {
    assertCompletedClosureWithMarkers(value, number, head, base, markers);
}

export function assertCompletedClosureWithMarkers(
    value: SupersededPullRequest,
    number: number,
    head: string,
    base: string,
    markers: readonly MarkerSpec[]
): void {
    if (
        value.number !== number ||
        value.repository !== REQUIRED_REPOSITORY ||
        value.head !== head ||
        value.base !== base ||
        value.state !== PR_STATE.CLOSED
    ) {
        fail(`PR #${number} is not the expected completed supersession`);
    }
    closureMarkerIds(value, number, markers);
}

export function closureMarkerIds(
    value: Pick<SupersededPullRequest, 'comments'>,
    number: number,
    markers: readonly MarkerSpec[]
): string[] {
    return markers.map((marker) => requireOneCommentMarker(value.comments, marker, markers, number).id);
}
function assertCommentReceipt(value: AddedIssueCommentReceipt, expectedClientMutationId: string): string {
    if (
        typeof value.id !== 'string' ||
        value.id === '' ||
        !isDecimalId(value.fullDatabaseId) ||
        !isAuthorBotActor(value.authorNodeId, value.authorType) ||
        value.clientMutationId !== expectedClientMutationId
    ) {
        fail('add supersession comment returned an invalid result');
    }
    return value.id;
}
function assertCommentBody(value: IssueComment, expectedBody: string): void {
    if (value.body !== expectedBody) {
        fail('add supersession comment returned an invalid result');
    }
}

export async function runSupersedePullRequestCli(args: string[]): Promise<number> {
    const parsed = parseSupersedePullRequestArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${usage.slice('usage: '.length)}`);
        return 0;
    }
    if (parsed.inspection !== undefined) {
        return runParentCompletionInspection(parsed.inspection);
    }
    if (
        parsed.oldNumber === undefined ||
        parsed.head === undefined ||
        parsed.replacementNumber === undefined ||
        parsed.lineagePath === undefined
    ) {
        fail(usage);
    }
    const cwd = process.cwd();
    assertTrustedExecutingBlob(
        'scripts/supersedePullRequest.ts',
        fileURLToPath(import.meta.url),
        originMainBlob('scripts/supersedePullRequest.ts', cwd)
    );
    const primaryRoot = resolvePrimaryRoot();
    const auth = await authenticateRole({ primaryRoot, role: 'author' });
    try {
        if (!isAuthorBotNodeId(auth.minted.actorNodeId)) {
            fail(`minted actor ${auth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
        }
        assertRequiredRepository(
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: auth.session.env,
                cwd: primaryRoot,
            })
        );
        const lineage = readFindingLineageFile(parsed.lineagePath);
        await serializedSupersedePullRequest(primaryRoot, {
            oldNumber: parsed.oldNumber,
            expectedHead: parsed.head,
            replacementNumber: parsed.replacementNumber,
            supersededParentNumber: parsed.supersededParentNumber,
            parentReplacementNumber: parsed.parentReplacementNumber,
            lineage,
            authorNodeId: auth.minted.actorNodeId,
            port: shellPort(auth.session),
            recoverStaleLineageOwner: parsed.recoverStaleLineageOwner,
        });
        return 0;
    } finally {
        auth.session.dispose();
    }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void runSupersedePullRequestCli(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error: unknown) => {
            console.error(error instanceof Error ? error.message : error);
            process.exit(1);
        }
    );
}

import { isDeepStrictEqual } from 'node:util';

import { canonicalJson } from '../canonicalRecord.ts';
import {
    assertFindingLineage,
    parseFindingLineage,
    renderFindingLineage,
    type FindingLineage,
} from '../findingLineage.ts';
import { REQUIRED_BASE_BRANCH, REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import { fail, parseSupersessionReceipt, PR_STATE, supersessionCommentBody } from '../prContract.ts';
import { type SupersedePullRequestPort, type SupersededPullRequest } from '../supersedePullRequestGh.ts';

import {
    type ProofMarker,
    type PullRequestProof,
    type CompletedParentBinding,
    type StackedParentProof,
    pullRequestProof,
    oldDependencyIdentity,
} from './contracts.ts';
import { assertLineageBinding, lineageFindings } from './lineage.ts';
import { LINEAGE_MARKER, SUPERSESSION_RECEIPT_PREFIX, proofMarker } from './markers.ts';
import {
    PARENT_BINDING_PREFIX,
    MAX_PARENT_DEPTH,
    replacementBinding,
    parentBindingRecord,
    completedParentCompletion,
} from './parent-binding.ts';
import { historicalParentProvenance } from './provenance.ts';
import { assertFullCommit, assertOldBinding, assertReplacementIdentityAndMerge } from './validators.ts';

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

function assertStackedParentRequest(
    old: SupersededPullRequest,
    replacement: SupersededPullRequest,
    parentNumber: number,
    ancestors: readonly number[]
): void {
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
}

function assertStackedParentTarget(
    old: SupersededPullRequest,
    replacement: SupersededPullRequest,
    parentNumber: number,
    parent: SupersededPullRequest
): boolean {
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
    return nested;
}

function completedNestedParentProof(
    old: SupersededPullRequest,
    replacement: SupersededPullRequest,
    parent: SupersededPullRequest,
    parentNumber: number,
    port: SupersedePullRequestPort,
    dependency: StackedParentProof['dependency'],
    ancestors: readonly number[]
): StackedParentProof['completion'] {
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
    return { ...stored, proof: completedProof };
}

export function inspectStackedParentProof(
    old: SupersededPullRequest,
    replacement: SupersededPullRequest,
    parentNumber: number,
    port: SupersedePullRequestPort,
    parentReplacementNumber?: number,
    completedReplay = false,
    replayBinding?: CompletedParentBinding,
    ancestors: readonly number[] = []
): StackedParentProof {
    assertStackedParentRequest(old, replacement, parentNumber, ancestors);
    const parent = port.inspect(parentNumber);
    const nested = assertStackedParentTarget(old, replacement, parentNumber, parent);
    let dependency: StackedParentProof['dependency'];
    if (parentReplacementNumber !== undefined) {
        dependency = inspectDependencyProof(old, replacement, parent, parentReplacementNumber, port);
    }
    const parentSuccessor = parentReplacementNumber ?? replacement.number;
    const receipt = parentReceipt(parent, parentSuccessor);
    const lineage = parentLineage(parent, parentSuccessor, port);
    let completion: StackedParentProof['completion'];
    if (nested) {
        completion = completedNestedParentProof(old, replacement, parent, parentNumber, port, dependency, ancestors);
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

export function checkedChildBaseRef(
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

export function assertStackedParentProofUnchanged(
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
export function assertLocalStackEvidenceCurrent(
    proof: StackedParentProof | undefined,
    port: SupersedePullRequestPort
): void {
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
export function assertSupersessionAuthoritiesCurrent(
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

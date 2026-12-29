import { REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';
import { type LaneStack, type SupersessionLaneStack } from '../stackedLanes.ts';
import { type SupersedePullRequestPort, type SupersededPullRequest } from '../supersedePullRequestGh.ts';

import { type ParentProvenance, type CompletedParentBinding, type StackedParentProof } from './contracts.ts';
import { assertFullCommit } from './validators.ts';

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

function replayParentProvenance(
    child: SupersededPullRequest,
    parent: SupersededPullRequest,
    port: SupersedePullRequestPort,
    replay: CompletedParentBinding | undefined,
    stack: LaneStack | undefined
): StackedParentProof['provenance'] {
    if (replay?.provenance.kind === 'registered-lane-stack') {
        return registeredParentProvenance(stack, replay.provenance, child, parent, port);
    }
    if (port.isCommitAncestor?.(child.repository, parent.head, child.head) === true) {
        return { kind: 'final-parent-head', forkHead: parent.head, admittedParentHead: null };
    }
    if (replay !== undefined) {
        fail(`PR #${child.number} recorded final parent ancestry is not proven`);
    }
    return registeredParentProvenance(stack, undefined, child, parent, port);
}

export function historicalParentProvenance(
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
    const provenance = replayParentProvenance(child, parent, port, replay, stack);
    const cachedBase = replay === undefined ? child.baseRefOid : replay.child.cachedBase;
    if (cachedBase !== undefined && cachedBase !== null) {
        requireAncestor(port, cachedBase, parent.head, 'cached child base to final parent');
        requireAncestor(port, cachedBase, child.head, 'cached child base to old child');
    }
    return { provenance, localEvidence: evidence };
}

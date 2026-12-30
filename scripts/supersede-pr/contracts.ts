import { type SupersessionLaneStack } from '../stackedLanes.ts';
import { type IssueComment, type SupersededPullRequest } from '../supersedePullRequestGh.ts';

/** Which marker a comment must carry to be part of this transaction, and how a refusal names it. */
export type MarkerSpec = { body: string; label: string };

/** The two markers, in the order the transaction posts them: the receipt, then the lineage. */
export type MarkerPair = [receipt: MarkerSpec, lineage: MarkerSpec, ...parentBinding: MarkerSpec[]];

export type CreatedMarker = { spec: MarkerSpec; id: string };

export type CommentTransaction = { markers: readonly MarkerSpec[]; attempts: number; created: CreatedMarker[] };

export type ProofMarker = Pick<IssueComment, 'id' | 'fullDatabaseId' | 'body' | 'authorNodeId' | 'authorType'>;

export type PullRequestProof = Pick<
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

export type ParentProvenance = {
    kind: 'final-parent-head' | 'registered-lane-stack';
    forkHead: string;
    admittedParentHead: string | null;
};

export type BindingIdentity = { number: number; head: string; branch: string; base: string };

export type ReplacementBinding = BindingIdentity & { mergeCommit: string };

export type SupersessionParentBinding = {
    format: 'supersession-parent-v1';
    repository: string;
    child: BindingIdentity & { cachedBase: string | null; sourceRepository: string | null };
    parent: BindingIdentity;
    replacement: ReplacementBinding;
    parentReplacement: ReplacementBinding;
    provenance: ParentProvenance;
};

export type CompletedParentBinding = SupersessionParentBinding | NestedParentBinding;

export type NestedParentBinding = Omit<SupersessionParentBinding, 'format'> & {
    format: 'supersession-parent-v2';
    parentCompletion: { id: string; fullDatabaseId: string; binding: CompletedParentBinding };
};

export type StackedParentProof = {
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

export function pullRequestProof(value: SupersededPullRequest): PullRequestProof {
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

export function oldDependencyIdentity(value: SupersededPullRequest): Omit<PullRequestProof, 'state' | 'closedAt'> {
    const { state: _state, closedAt: _closedAt, ...identity } = pullRequestProof(value);
    return identity;
}

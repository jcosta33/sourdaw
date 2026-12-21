import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import {
    type BulkSetReplaySelector,
    type BulkSetRunWrittenFact,
    type BulkSetSlice,
    type SemanticCommandListMatch,
    type SemanticCommandListSelector,
} from '../../models/SemanticCommandList';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { type BatchLocalBindingProducer } from '../agentReference/batchLocalBindingProducers';

export type ArbitraryCommandListSelectorEvidence = {
    itemId: string;
    stableIds: string[];
    excludedIds: string[];
    protectedExclusions: string[];
    preconditions: Array<{ stableId: string; fingerprint: string }>;
    /**
     * The selector's `where` fields, present only when the selector used them, so grounding can ask
     * whether the request states the name or owner track a selection picks its targets by.
     */
    where?: SemanticCommandListSelector['where'];
    /**
     * The selector fields a `match` was compiled with, present only when the selector used one.
     * The evidence validator re-resolves this against its own context through the same shared
     * resolver; a different resolved id set means the precondition no longer holds.
     */
    predicate?: {
        entity: SemanticCommandListSelector['entity'];
        where?: SemanticCommandListSelector['where'];
        match: SemanticCommandListMatch;
        condition?: SemanticCommandListSelector['condition'];
        excludeIds?: string[];
        quantity: SemanticCommandListSelector['quantity'];
    };
    /**
     * Present only on a batch that carries one slice of a set larger than one batch: where its
     * targets sit in the whole set, and the selector fields that set is re-resolved through.
     */
    slice?: BulkSetSlice & { selector: BulkSetReplaySelector };
};

/** The replayable fields of one item's selector, recorded only for a list larger than one batch. */
export type ArbitraryCommandListSetSelector = { itemId: string; selector: BulkSetReplaySelector };

export type ArbitraryCommandListDirectTargetEvidence = {
    argument: string;
    capability: string;
    cardinality: 'one' | 'many';
    stableIds: string[];
};

export type CompiledItemEvidence = {
    canonicalStableIds: string[];
    declaredCommandIdentities: string[];
    itemId: string;
    commandName: string;
    dependsOn: string[];
    declaredCommandCount: number;
    omittedCommandCount: number;
    representativeCommandIndexes: number[];
    stableIds: string[];
    commandStart: number;
    commandCount: number;
    targetArgument?: string;
    targetCapability?: string;
    targetCardinality?: 'many';
    directTargets?: ArbitraryCommandListDirectTargetEvidence[];
};

export type ArbitraryCommandListEvidence = {
    schemaVersion: 1;
    snapshotRevision: string;
    providerKnownTargetIds: string[];
    selectors: ArbitraryCommandListSelectorEvidence[];
    items: CompiledItemEvidence[];
    commands: ToolCallResult[];
    /** The admitted creative authority this batch was compiled under, or null when none was minted. */
    creativeAuthorityId: string | null;
    /**
     * The transforms this batch expanded, in list order. Every command in the batch is an ordinary
     * catalog command, so without this record nothing downstream could tell a musician that the notes
     * in front of them came from a named generator and a seed rather than from the provider's hand.
     */
    expandedMidiTransforms: string[];
    /**
     * Present only on a later batch of a schedule: the facts the run's own earlier batches wrote,
     * with their compiled values, which every selector replay restores before resolving.
     */
    runWrittenFacts?: BulkSetRunWrittenFact[];
};

export type AcceptedCompilation = {
    status: 'accepted';
    calls: ToolCallResult[];
    evidence: ArbitraryCommandListSelectorEvidence[];
    compilerEvidence?: ArbitraryCommandListEvidence;
    /**
     * Every selector's replayable fields, present only when the expansion is larger than one batch
     * and will run as successive batches. It stays out of the evidence, which a list that fits one
     * batch carries exactly as before.
     */
    setSelectors?: ArbitraryCommandListSetSelector[];
    snapshotRevision: string;
};

export type RejectedCompilation = {
    status: 'rejected';
    reason: string;
    /** Structured target-resolution evidence, present only for selector failures. */
    detail?: {
        kind: 'missing-target' | 'ambiguous-target';
        itemId: string;
        entity: string;
        resolvedCount: number;
        expectedCount: number;
        candidateIds: string[];
    };
};

export type DeclaredBatchLocalProducer = BatchLocalBindingProducer & { itemId: string };

export type ArbitraryCommandListCompilation = AcceptedCompilation | RejectedCompilation;

export type ExecutableAppActionGroundingRules = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>;
export type ExecutableAppActionTargetRule = ExecutableAppActionGroundingRules['targetRules'][number];
export type MutationIdentityRule = ExecutableAppActionGroundingRules['mutationIdentityRules'][number];
export type MutationIdentityArgument = MutationIdentityRule['arguments'][number];
export type AppDerivedMutationIdentityArgument = Extract<MutationIdentityArgument, { source: 'app-derived' }>;
export type AppDerivedMutationIdentityArgumentName = AppDerivedMutationIdentityArgument['argument'];
export type AppDerivedParentTrackTargetCapability = AppDerivedMutationIdentityArgument['targetCapabilities'][number];

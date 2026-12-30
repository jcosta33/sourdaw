import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';

export type ApprovalSnapshot = PendingAppActionConfirmation['approvalSnapshot'];
export type SemanticDiff = NonNullable<ApprovalSnapshot['semanticDiff']>;
export type SemanticIntentGroup = SemanticDiff['intentGroups'][number];
export type SemanticDestructiveChange = SemanticDiff['destructiveChanges'][number];

export type ApprovalDestructiveChange = {
    classification: SemanticDestructiveChange['classification'];
    consequence: string;
    recovery: SemanticDestructiveChange['recovery'];
    objectIds: readonly string[];
};

export type ApprovalIntentGroup = {
    id: string;
    summary: string;
    commandIds: readonly string[];
    affectedTrackIds: readonly string[];
    affectedTimeRanges: SemanticIntentGroup['affectedTimeRanges'];
    estimatedAudioImpact: SemanticIntentGroup['estimatedAudioImpact'];
    warnings: readonly string[];
    dependsOnGroupIds: readonly string[];
    destructiveChanges: readonly ApprovalDestructiveChange[];
};

export type AdoptedRecipe = NonNullable<ApprovalSnapshot['adoptedRecipes']>[number];

/**
 * A recipe the batch adopted, with the name of the track it was expanded onto, or `null` once that
 * track is gone, and on a vibe-run batch the words saying where its values came from (`null` elsewhere).
 */
export type ApprovalRecipe = AdoptedRecipe & { targetName: string | null; valueSourceLabel: string | null };

export type MeasuredPreviewEvidence = NonNullable<ApprovalSnapshot['measuredPreview']>;
export type MeasuredTarget = MeasuredPreviewEvidence['targets'][number];
export type MeasuredEntry = NonNullable<MeasuredTarget['baseline'][string]>;

/** A scalar figure with its unit, or `null` when the side could not measure it or it is not one number. */
export type ApprovalMeasuredFigure = { value: number; unit: string } | null;

/** One metric of a measured preview: its figure before and after, and the signed change or why there is none. */
export type ApprovalMeasuredMetric = {
    metricId: string;
    baseline: ApprovalMeasuredFigure;
    preview: ApprovalMeasuredFigure;
    delta: { value: number; unit: string } | null;
    incomparableReason: string | null;
};

export type ApprovalMeasuredTarget = {
    targetId: string;
    targetKind: MeasuredTarget['targetKind'];
    /** The track or bus name, or `null` for the master mix and for a target no longer in the project. */
    targetName: string | null;
    metrics: readonly ApprovalMeasuredMetric[];
};

export type ApprovalMeasuredPreview = {
    scope: MeasuredPreviewEvidence['scope'];
    range: MeasuredPreviewEvidence['range'];
    targets: readonly ApprovalMeasuredTarget[];
};

/** One payload field a command of the previous proposal set to a different value, both rendered. */
export type ApprovalChangedField = { field: string; previous: string | null; next: string | null };

/** One command that differs from the proposal this one replaced, under the label each proposal gave it. */
export type ApprovalProposalChange =
    | { kind: 'added'; actionType: string; label: string }
    | { kind: 'removed'; actionType: string; label: string }
    | { kind: 'changed'; actionType: string; label: string; fields: readonly ApprovalChangedField[] };

/** What this proposal changes against the one it replaced; commands left as they were are only counted. */
export type ApprovalPreviousProposalDiff = {
    previousConfirmationId: string;
    changes: readonly ApprovalProposalChange[];
    unchangedCount: number;
};

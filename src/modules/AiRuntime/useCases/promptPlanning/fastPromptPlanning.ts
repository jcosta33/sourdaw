import { requiresAppActionConfirmation } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { doesProductionBriefAllowActionBatch } from '#/modules/Project/useCases';
import { digest } from '#/utils/canonicalDigest';

import { type CreativeRequestAuthority, getCreativeSelectionSnapshot } from '../../models/CreativeInterpretation';
import { type IntentResult } from '../../models/IntentResult';
import { type AnswerSuggestion } from '../../models/PlanningOutcome';
import { PRESET_ACTIONS } from '../../models/PresetActions/Registry';
import { type RuntimeAction } from '../../models/RuntimeAction';
import { type ThreadContext } from '../../models/ThreadContext';
import { getAvailablePresets } from '../../services/fuzzySearch';
import { findDeniedPromptIntent } from '../../transformers/promptParser/findDeniedPromptIntent';
import { buildPresetContext, tryPresetMatch } from '../../transformers/promptParser/parsing';
import { resolveRawPresetActions } from '../aiRuntimeQueries/resolveRawPresetActions';
import { compileAdoptedRecipeMetricAuthority } from '../compileAdoptedRecipeMetricAuthority';
import { describeRejectedActions } from '../describeRejectedActions';
import { type ProjectContext } from '../getProjectContext';
import { listRejectedActions } from '../listRejectedActions';
import { materializeActionStateGuards } from '../materializeActionStateGuards';
import { type MetricGoalState } from '../metricGoalContractTypes';
import { planAnswerSuggestion } from '../planAnswerSuggestion';
import { validateActions } from '../validateActions';

import { type PromptPlanningInput, type SerializePromptMetricState } from './promptPlanningTypes';

type CreateFastPathResultInput = {
    projectRevision?: string;
    actions: RuntimeAction[];
    context: ProjectContext;
    prompt: string;
};

function createFastPathResult(input: CreateFastPathResultInput): IntentResult {
    const validated = validateActions(input.actions);
    if (validated.length !== input.actions.length) {
        const rejectedTypes = describeRejectedActions(listRejectedActions(input.actions, validated));
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: `Recognized command failed runtime validation: ${rejectedTypes}`,
        };
    }

    const materialized = materializeActionStateGuards(validated, input.context);
    if (materialized.status === 'rejected') {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: `Recognized command could not bind current project state: ${materialized.reason}`,
        };
    }
    if (!doesProductionBriefAllowActionBatch(materialized.actions)) {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: 'Recognized command conflicts with locked production intent.',
        };
    }

    const metricGoalState: MetricGoalState = {
        schemaVersion: 1,
        authorities: [
            {
                schemaVersion: 1,
                authorityId: `literal-${digest(input.prompt)}`,
                origin: 'complete-literal-parser',
                callId: null,
                turn: null,
                catalogId: 'complete-literal-parser-v1',
                requestDigest: digest(input.prompt.trim()),
                revision: input.projectRevision ?? '',
                projectId: captureProjectIdentity(),
                selection: getCreativeSelectionSnapshot(input.context),
                kind: 'literal',
                goals: [],
                creativeAuthority: null,
            },
        ],
        steps: [],
        proofs: [],
        binding: null,
    };
    return {
        actions: materialized.actions,
        metricGoalState: JSON.stringify(metricGoalState),
        rawText: input.prompt,
        requiresConfirmation: requiresAppActionConfirmation(materialized.actions),
    };
}

function createAdoptedRecipeResult(input: {
    grounded: Extract<ReturnType<typeof planAnswerSuggestion>, { status: 'grounded' }>['grounded'];
    creativeAuthority: CreativeRequestAuthority;
    adoptedRecipes: NonNullable<IntentResult['adoptedRecipes']>;
    compilations: Extract<ReturnType<typeof planAnswerSuggestion>, { status: 'grounded' }>['compilations'];
    origin: 'answer-suggestion';
    prompt: string;
    context: ProjectContext;
    serialize: SerializePromptMetricState;
}): IntentResult {
    const { grounded, creativeAuthority } = input;
    const adopted = compileAdoptedRecipeMetricAuthority({
        origin: input.origin,
        compilations: input.compilations,
        context: input.context,
        prompt: input.prompt,
        creativeAuthority,
    });
    if (adopted.status === 'refused') {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: `The recipe's expectations could not be prepared for verification: ${adopted.reason}.`,
        };
    }
    const result: IntentResult = {
        metricGoalState: input.serialize({
            actions: grounded.actions,
            steps: adopted.steps,
            authorities: [adopted.authority],
            metricProofs: [],
            inheritedMetricState: null,
            nativeLiteralUses: [],
            refinedRequest: null,
        }),
        actions: grounded.actions,
        rawText: input.prompt,
        requiresConfirmation: true,
        adoptedRecipes: input.adoptedRecipes,
        protectionFacts: grounded.protectionFacts,
    };
    if (grounded.actionCommandGraph !== undefined) {
        result.actionCommandGraph = grounded.actionCommandGraph;
    }
    if (grounded.providerKnownTargetIds !== undefined) {
        result.providerKnownTargetIds = grounded.providerKnownTargetIds;
    }
    return result;
}

function createAnswerSuggestionResult(input: {
    suggestion: AnswerSuggestion;
    prompt: string;
    context: ProjectContext;
    thread: ThreadContext | null;
    projectRevision: string | undefined;
    readonly: boolean;
    serialize: SerializePromptMetricState;
}): IntentResult {
    function refuse(reason: string): IntentResult {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: reason,
        };
    }
    if (input.readonly) {
        return refuse('Explain can only answer; it cannot prepare a proposal.');
    }
    const planned = planAnswerSuggestion({
        suggestion: input.suggestion,
        context: input.context,
        projectRevision: input.projectRevision ?? '',
        prompt: input.prompt,
        thread: input.thread,
    });
    if (planned.status === 'refused') {
        return refuse(planned.reason);
    }
    return createAdoptedRecipeResult({
        grounded: planned.grounded,
        creativeAuthority: planned.creativeAuthority,
        adoptedRecipes: [planned.adoptedRecipe],
        compilations: planned.compilations,
        origin: 'answer-suggestion',
        prompt: input.prompt,
        context: input.context,
        serialize: input.serialize,
    });
}

function presetSelectionExists(
    context: ProjectContext,
    currentContext: ReturnType<typeof buildPresetContext>
): boolean {
    return (
        (currentContext.selectedTrackId === undefined ||
            context.tracks.some((track) => track.id === currentContext.selectedTrackId)) &&
        (currentContext.selectedClipId === undefined ||
            context.tracks.some((track) => track.clips.some((clip) => clip.id === currentContext.selectedClipId)))
    );
}

function presetContextMatches(
    expected: ReturnType<typeof buildPresetContext>,
    currentContext: ReturnType<typeof buildPresetContext>
): boolean {
    return (
        expected.selectedTrackId === currentContext.selectedTrackId &&
        expected.selectedTrackKind === currentContext.selectedTrackKind &&
        expected.selectedClipId === currentContext.selectedClipId &&
        expected.selectedClipType === currentContext.selectedClipType &&
        expected.trackCount === currentContext.trackCount
    );
}

function readPresetSelectionRefusal(input: {
    planning: PromptPlanningInput;
    readonly: boolean;
    preset: NonNullable<PromptPlanningInput['preset']>;
    selected: (typeof PRESET_ACTIONS)[number] | undefined;
    currentContext: ReturnType<typeof buildPresetContext>;
}): string | null {
    const { planning, readonly, preset, selected, currentContext } = input;
    if (
        readonly ||
        planning.signal?.aborted ||
        selected === undefined ||
        planning.prompt !== selected.label ||
        !presetSelectionExists(planning.context, currentContext) ||
        !presetContextMatches(preset.expectedContext, currentContext) ||
        !getAvailablePresets(currentContext).includes(selected)
    ) {
        return 'The selected preset no longer matches the complete request and current selection.';
    }
    return null;
}

function resolvePresetFastPath(input: PromptPlanningInput, readonly: boolean): IntentResult | null {
    if (input.preset === undefined) {
        return null;
    }
    const currentContext = buildPresetContext(input.context);
    const selected = PRESET_ACTIONS.find((candidate) => candidate.id === input.preset?.id);
    const refusal = readPresetSelectionRefusal({
        planning: input,
        readonly,
        preset: input.preset,
        selected,
        currentContext,
    });
    if (refusal !== null) {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: refusal,
        };
    }
    if (selected === undefined) {
        return null;
    }
    const resolved = resolveRawPresetActions({ presetId: selected.id, context: currentContext });
    if (resolved === null) {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: 'The selected preset is unavailable in the current project.',
        };
    }
    const result = createFastPathResult({
        actions: resolved.actions,
        context: input.context,
        prompt: input.prompt,
        projectRevision: input.projectRevision,
    });
    return {
        ...result,
        requiresConfirmation: result.requiresConfirmation || selected.isDestructive === true,
    };
}

function runFirstFastPaths(input: PromptPlanningInput, normalized: string): IntentResult | null {
    const deniedActionType = findDeniedPromptIntent(normalized);
    if (deniedActionType !== null) {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            rejectionReason: `Action ${deniedActionType} cannot be executed by AI because it does not report completion.`,
        };
    }
    const presetCtx = buildPresetContext(input.context);
    const presetResult = tryPresetMatch(normalized, presetCtx);
    if (presetResult.length > 0) {
        return createFastPathResult({
            actions: presetResult,
            context: input.context,
            prompt: input.prompt,
            projectRevision: input.projectRevision,
        });
    }
    return null;
}

export function runFastPromptPlanning(
    input: PromptPlanningInput,
    serialize: SerializePromptMetricState
): IntentResult | null {
    const readonly = input.profile === 'readonly-answer';
    const normalized = input.prompt.toLowerCase().trim();
    const presetResult = resolvePresetFastPath(input, readonly);
    if (presetResult !== null) {
        return presetResult;
    }
    if (input.suggestion !== undefined) {
        return createAnswerSuggestionResult({
            suggestion: input.suggestion,
            prompt: input.prompt,
            context: input.context,
            thread: input.thread ?? null,
            projectRevision: input.projectRevision,
            readonly,
            serialize,
        });
    }
    if (!readonly) {
        const early = runFirstFastPaths(input, normalized);
        if (early !== null) {
            return early;
        }
    }
    if (input.signal?.aborted) {
        return { actions: [], rawText: input.prompt, requiresConfirmation: false };
    }
    if (input.providerPlanning === 'disabled') {
        return {
            actions: [],
            rawText: input.prompt,
            requiresConfirmation: false,
            planningOutcome: {
                kind: 'denied',
                reason: 'No AI backend is available for this request. Configure a hosted provider in the desktop app or use a WebGPU-capable browser.',
            },
        };
    }
    return null;
}

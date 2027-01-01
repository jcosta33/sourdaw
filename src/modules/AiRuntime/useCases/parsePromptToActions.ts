import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { type captureMusicalContentBinding } from '#/modules/Project/useCases';

import { isAiRuntimeConfigurationChangedError } from '../errors/AiRuntimeConfigurationChangedError';
import { isLocalModelDownloadRequiredError } from '../errors/LocalModelDownloadRequiredError';
import { isNoAiBackendError } from '../errors/NoAiBackendError';
import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type IntentResult, type PlannedIntentResult } from '../models/IntentResult';
import { type MeasurementAdmitter } from '../models/MeasurementBudget';
import { type MetricNativeLiteralUse } from '../models/MetricGoalAdmission';
import { type ModelProviderResult, type ModelProviderStreamIdentity } from '../models/ModelProviderProtocol';
import { type AnswerSuggestion, type PlanningOutcome } from '../models/PlanningOutcome';
import { type PlanningProfile } from '../models/PlanningProfile';
import { type PlanningRejectionEvidence } from '../models/PlanningRejectionEvidence';
import { type PresetContext } from '../models/PresetActions/Registry';
import { type StemImportPromptScope } from '../models/StemImportCapability';
import { type ThreadContext } from '../models/ThreadContext';

import { ApplicationOwnedToolLoopRequestError } from './applicationOwnedToolLoop';
import { describeNoAiBackendRemedy } from './describeNoAiBackendRemedy';
import { type ProjectContext } from './getProjectContext';
import { type ProviderAttemptAdmission, type ProviderAttemptAdmissionResult } from './llmOrchestration/inference';
import { type MeasurementUnitProgress } from './measureProjectUnit';
import { type MetricRequestAuthority, type MetricGoalState } from './metricGoalContractTypes';
import { compilePromptProposal } from './promptPlanning/compilePromptProposal';
import { runFastPromptPlanning } from './promptPlanning/fastPromptPlanning';
import { groundPromptProposal } from './promptPlanning/groundPromptProposal';
import { preparePromptPlanning } from './promptPlanning/preparePromptPlanning';
import { type PromptPlanningInput, type PromptPlanningRun } from './promptPlanning/promptPlanningTypes';
import { resolvePromptPlanning } from './promptPlanning/resolvePromptPlanning';
import { runProviderPlanning } from './promptPlanning/runProviderPlanning';

type ParsePromptToActionsInput = {
    prompt: string;
    context: ProjectContext;
    preset?: { id: string; expectedContext: PresetContext };
    signal?: AbortSignal;
    projectRevision?: string;
    musicalContentBinding?: ReturnType<typeof captureMusicalContentBinding>;
    stemImportScope?: StemImportPromptScope;
    onProviderResult?: (result: ModelProviderResult) => void;
    streamIdentity?: Pick<ModelProviderStreamIdentity, 'runId' | 'requestId' | 'cancellationGeneration'>;
    onProviderAttempt?: (input: ProviderAttemptAdmission) => ProviderAttemptAdmissionResult;
    correction?: {
        creativeAuthority: CreativeRequestAuthority | null;
        rejectionEvidence?: PlanningRejectionEvidence;
    };
    providerPlanning?: 'enabled' | 'disabled';
    profile?: PlanningProfile;
    onMeasurementAttempt?: MeasurementAdmitter;
    /** Called as each initial render of a vibe run begins, naming its target and range group. */
    onVibeRunProgress?: (progress: MeasurementUnitProgress) => void;
    /** The chat thread's earlier turns, which the planner reads as its `thread_context` section. */
    thread?: ThreadContext | null;
    /** A suggestion an earlier answer offered, which the user asked to see proposed; the prompt is not read. */
    suggestion?: AnswerSuggestion;
    /**
     * Set only by the Prompt Bar's provider route: a request that plans a production brief or a list
     * needing more than one batch ends in a `chat-hand-off` outcome, materializing nothing, so the
     * Prompt Bar can run it in the agent chat instead.
     */
    chatHandOff?: true;
};

/**
 * Every other return in the planner already says what happened through `actions` and
 * `rejectionReason`; this names it once so no caller has to re-derive it.
 */
function classifyPlannedIntentResult(result: IntentResult): PlanningOutcome {
    if (result.planningOutcome !== undefined) {
        return result.planningOutcome;
    }
    if (result.actions.length > 0) {
        return { kind: 'proposal' };
    }
    if (result.rejectionReason === undefined) {
        return { kind: 'no-match' };
    }
    return { kind: 'denied', reason: result.rejectionReason };
}

/**
 * Prompt parsing order:
 * 1. Non-executable recognition for explicitly denied action intents
 * 2. Fast-path: unique exact label or declared command alias in the preset registry
 * 3. Parameterized fast-path: regex for commands that need values (tempo N, transpose N)
 * 4. Compound fast-path: multi-track creation etc.
 * 5. Provider-neutral LLM tool path: tool calls cross a strict app-owned action bridge
 */
const planPromptIntent = inject({ logger })(
    ({ logger }) =>
        async function planPromptIntent({
            prompt,
            context,
            preset,
            signal,
            projectRevision,
            musicalContentBinding,
            stemImportScope,
            onProviderResult,
            streamIdentity,
            onProviderAttempt,
            correction,
            providerPlanning = 'enabled',
            onMeasurementAttempt,
            onVibeRunProgress,
            thread,
            profile,
            suggestion,
            chatHandOff,
        }: ParsePromptToActionsInput): Promise<IntentResult> {
            const planningInput: PromptPlanningInput = {
                prompt,
                context,
                preset,
                signal,
                projectRevision,
                musicalContentBinding,
                stemImportScope,
                onProviderResult,
                streamIdentity,
                onProviderAttempt,
                correction,
                providerPlanning,
                onMeasurementAttempt,
                onVibeRunProgress,
                thread,
                profile,
                suggestion,
                chatHandOff,
            };
            const earlyResult = runFastPromptPlanning(planningInput, serializePromptMetricState);
            if (earlyResult !== null) {
                return earlyResult;
            }

            let applicationToolReceiptFields: Pick<
                IntentResult,
                'applicationToolReceipts' | 'terminalMeasurementSettlement'
            > = {};
            let run: PromptPlanningRun | undefined;
            try {
                const preparedOutcome = preparePromptPlanning(planningInput);
                if (preparedOutcome.kind === 'result') {
                    return preparedOutcome.result;
                }
                const prepared = preparedOutcome.prepared;
                const planningRun: PromptPlanningRun = {
                    input: planningInput,
                    prepared,
                    serialize: serializePromptMetricState,
                    applicationToolReceiptFields,
                    logger,
                };
                run = planningRun;
                const planningOutcome = await runProviderPlanning(planningRun);
                // Admission can stage a record before its genuine receipt is bounded. A failed
                // control never enters the authority carried by a refusal or a correction.
                const resolved = await resolvePromptPlanning(planningRun, planningOutcome);
                if ('actions' in resolved) {
                    return resolved;
                }
                const proposal = resolved;
                applicationToolReceiptFields = proposal.applicationToolReceiptFields;
                const compiled = compilePromptProposal(planningRun, proposal);
                if ('actions' in compiled) {
                    return compiled;
                }
                const compilation = compiled;
                return groundPromptProposal(planningRun, proposal, compilation);
            } catch (error) {
                if (error instanceof ApplicationOwnedToolLoopRequestError && error.receipts.length > 0) {
                    applicationToolReceiptFields = { applicationToolReceipts: [...error.receipts] };
                } else if (run !== undefined) {
                    applicationToolReceiptFields = run.applicationToolReceiptFields;
                }
                if (isAiRuntimeConfigurationChangedError(error)) {
                    throw error;
                }
                if (signal?.aborted) {
                    return {
                        actions: [],
                        rawText: prompt,
                        requiresConfirmation: false,
                        ...applicationToolReceiptFields,
                    };
                }
                if (isNoAiBackendError(error) || isLocalModelDownloadRequiredError(error)) {
                    return {
                        actions: [],
                        rawText: prompt,
                        requiresConfirmation: false,
                        ...applicationToolReceiptFields,
                        planningOutcome: {
                            kind: 'denied',
                            reason: describeNoAiBackendRemedy({
                                readonly: planningInput.profile === 'readonly-answer',
                            }),
                        },
                    };
                }
                const reason = error instanceof Error ? error.message : String(error);
                logger.warn(`[AI] Provider tool planning failed: ${reason}`);
                return {
                    actions: [],
                    rawText: prompt,
                    requiresConfirmation: false,
                    ...applicationToolReceiptFields,
                    rejectionReason: `Provider planning failed: ${reason}`,
                };
            }
        }
);

/**
 * The planner's public entry point. It classifies every result, so a caller never has to infer from
 * an empty action list whether the run refused, asked a question, or simply matched nothing.
 */
export async function parsePromptToActions(input: ParsePromptToActionsInput): Promise<PlannedIntentResult> {
    const result = await planPromptIntent(input);
    return { ...result, planningOutcome: classifyPlannedIntentResult(result) };
}

type SerializedMetricGoalState = { -readonly [Key in keyof MetricGoalState]: MetricGoalState[Key] };

function serializePromptMetricState(input: {
    actions: IntentResult['actions'];
    steps: MetricGoalState['steps'][number][];
    authorities: MetricRequestAuthority[];
    metricProofs: MetricGoalState['proofs'];
    inheritedMetricState: MetricGoalState | null;
    nativeLiteralUses: readonly MetricNativeLiteralUse[];
    refinedRequest: string | null;
}): string {
    const { actions, steps, authorities } = input;
    if (
        steps.length === 0 &&
        actions.length > 0 &&
        authorities.some((authority) => authority.goals.some((goal) => goal.stepId === 'overall'))
    ) {
        steps.push({
            stepId: 'overall',
            commandCount: actions.length,
            operationTypes: actions.map((action) => action.type),
            recipePrefixHash: null,
        });
    }
    const metricGoalState: SerializedMetricGoalState = {
        schemaVersion: 1,
        authorities,
        steps,
        proofs: input.metricProofs,
        nativeLiteralUses: [...(input.inheritedMetricState?.nativeLiteralUses ?? []), ...input.nativeLiteralUses],
        binding: null,
    };
    if (input.refinedRequest !== null) {
        metricGoalState.refinedRequests = [
            ...(input.inheritedMetricState?.refinedRequests ?? []),
            input.refinedRequest,
        ];
    }
    return JSON.stringify(metricGoalState);
}

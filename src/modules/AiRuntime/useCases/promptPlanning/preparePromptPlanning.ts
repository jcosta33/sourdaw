import { ANSWER_INTERPRETATION_TOOL_NAME, createAnswerInterpretationToolSchema } from '../../models/AnswerInterpretation';
import { createCreativeInterpretationToolSchema } from '../../models/CreativeInterpretation';
import { READONLY_ANSWER_TERMINAL_NAMES } from '../../models/PlanningProfile';
import { WORKFLOW_ACTION_TOOL_NAMES, WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { buildPlanningSystemPrompt } from '../../transformers/buildPlanningSystemPrompt';
import { type IntentResult } from '../../models/IntentResult';
import {
    ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
    ANALYSIS_MEASURE_TOOL_NAME,
    ANALYSIS_REQUEST_TOOL_NAME,
    ANSWER_RESPOND_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    RENDER_REQUEST_TOOL_NAME,
} from '../agentToolCatalog';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { buildAgentContext } from '../buildAgentContext';
import { prepareAnswerInterpretationCatalog } from '../prepareAnswerInterpretationCatalog';
import { prepareCreativeInterpretationCatalog } from '../prepareCreativeInterpretationCatalog';
import { prepareMetricIntentCatalog } from '../prepareMetricIntentCatalog';
import { prepareWorkflowMetricScopes } from '../prepareWorkflowMetricScopes';
import { projectDeclarativeTransformSnapshot } from '../projectDeclarativeTransformSnapshot';
import { projectPlanningProviderToolSchemas, type PlanningAnswerPhase } from '../projectPlanningProviderToolSchemas';
import { isBriefWritingRequest } from '../isBriefWritingRequest';
import { getPlanningProviderToolSchemas } from '../getPlanningProviderToolSchemas';
import { selectRecipeObjectiveDetail } from '../selectRecipeObjectiveDetail';
import { executeTransientOnsetRead } from '../executeTransientOnsetRead';
import { executeAnalysisMeasure } from '../executeAnalysisMeasure';
import { executeReferenceMeasurement } from '../executeReferenceMeasurement';
import { getArticulationTransferPromptScope } from './agentReference/getArticulationTransferPromptScope';
import { getBackingVocalPlatePromptScope } from './agentReference/getBackingVocalPlatePromptScope';
import { getBassProcessingCopyPromptScope } from './agentReference/getBassProcessingCopyPromptScope';
import { getDrumPreviewBranchesPromptScope } from './agentReference/getDrumPreviewBranchesPromptScope';
import { getDrumRenderComparisonPromptScope } from './agentReference/getDrumRenderComparisonPromptScope';
import { getDrumRoutingPromptScope } from './agentReference/getDrumRoutingPromptScope';
import { getMidiOverlapTransformPromptScope } from './agentReference/getMidiOverlapTransformPromptScope';
import { getSharedVocalFxBusesPromptScope } from './agentReference/getSharedVocalFxBusesPromptScope';
import { getSidechainRoutingPromptScope } from './agentReference/getSidechainRoutingPromptScope';
import { getSyncopatedArpeggioPromptScope } from './agentReference/getSyncopatedArpeggioPromptScope';
import {
    type PreparedPromptPlanning,
    type PromptPlanningAuthorities,
    type PromptPlanningInput,
} from './promptPlanningTypes';

type ToolLoopInput = Parameters<typeof import('../applicationOwnedToolLoop').runApplicationOwnedToolLoop>[0];
type ToolLoopMeasurement = NonNullable<ToolLoopInput['measurement']>;
type MeasurementCall = Parameters<ToolLoopMeasurement['execute']>[0];
type MeasurementCallContext = Parameters<ToolLoopMeasurement['execute']>[1];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestedCapability<TCapability>(
    scope: { status: 'invalid' } | { status: 'request'; capability?: TCapability } | null
): TCapability | undefined {
    if (scope?.status === 'request') {
        return scope.capability;
    }
    return undefined;
}

function preparePromptScopes(input: PromptPlanningInput, readonly: boolean) {
    const drumRoutingScope = readonly ? null : getDrumRoutingPromptScope(input.context, input.projectRevision);
    const drumRenderComparisonScope = readonly
        ? null
        : getDrumRenderComparisonPromptScope(input.context, input.projectRevision);
    const drumPreviewBranchesScope = readonly
        ? null
        : getDrumPreviewBranchesPromptScope(input.context, input.projectRevision);
    const midiOverlapTransformScope = readonly
        ? null
        : getMidiOverlapTransformPromptScope(input.context, input.projectRevision);
    const backingVocalPlateScope = readonly
        ? null
        : getBackingVocalPlatePromptScope(input.context, input.projectRevision);
    const bassProcessingCopyScope = readonly
        ? null
        : getBassProcessingCopyPromptScope(input.context, input.projectRevision);
    const articulationTransferScope = readonly
        ? null
        : getArticulationTransferPromptScope(input.context, input.projectRevision);
    const sidechainRoutingScope = readonly
        ? null
        : getSidechainRoutingPromptScope(input.prompt, input.context, input.projectRevision);
    const sharedVocalFxBusesScope = readonly
        ? null
        : getSharedVocalFxBusesPromptScope(input.context, input.projectRevision);
    const syncopatedArpeggioScope = readonly
        ? null
        : getSyncopatedArpeggioPromptScope(input.context, input.projectRevision);
    const articulationTransferCapability = requestedCapability(articulationTransferScope);
    const drumRoutingCapability = requestedCapability(drumRoutingScope);
    const drumRenderComparisonCapability = requestedCapability(drumRenderComparisonScope);
    const drumPreviewBranchesCapability = requestedCapability(drumPreviewBranchesScope);
    const midiOverlapTransformCapability = requestedCapability(midiOverlapTransformScope);
    const backingVocalPlateCapability = requestedCapability(backingVocalPlateScope);
    const bassProcessingCopyCapability = requestedCapability(bassProcessingCopyScope);
    const sidechainRoutingCapability = requestedCapability(sidechainRoutingScope);
    const sharedVocalFxBusesCapability = requestedCapability(sharedVocalFxBusesScope);
    const syncopatedArpeggioCapability = requestedCapability(syncopatedArpeggioScope);
    const workflowMetricScopes = prepareWorkflowMetricScopes({ sidechain: sidechainRoutingScope });
    return {
        articulationTransferCapability,
        drumRoutingCapability,
        drumRenderComparisonCapability,
        drumPreviewBranchesCapability,
        midiOverlapTransformCapability,
        backingVocalPlateCapability,
        bassProcessingCopyCapability,
        sidechainRoutingCapability,
        sharedVocalFxBusesCapability,
        syncopatedArpeggioCapability,
        workflowMetricScopes,
    };
}

function preparePromptCatalogs(input: PromptPlanningInput, readonly: boolean) {
    const offersBrief = !readonly &&
        isBriefWritingRequest({
            thread: input.thread,
            runId: input.streamIdentity?.runId,
            projectRevision: input.projectRevision,
            chatHandOff: input.chatHandOff === true,
        });
    const creativeCatalog = readonly
        ? undefined
        : prepareCreativeInterpretationCatalog({
              prompt: input.prompt,
              context: input.context,
              projectRevision: input.projectRevision ?? '',
              offersBrief,
          });
    const answerCatalog = prepareAnswerInterpretationCatalog({
        prompt: input.prompt,
        context: input.context,
        projectRevision: input.projectRevision ?? '',
    });
    const providerToolSchemas = [];
    if (readonly) {
        providerToolSchemas.push(createAnswerInterpretationToolSchema(answerCatalog));
    }
    if (readonly) {
        providerToolSchemas.push(...getPlanningProviderToolSchemas(input.profile));
    } else {
        providerToolSchemas.push(...getPlanningProviderToolSchemas(undefined, { offersBrief }));
    }
    if (creativeCatalog !== undefined) {
        providerToolSchemas.push(createCreativeInterpretationToolSchema(creativeCatalog));
    }
    let terminalToolNames: ReadonlySet<string>;
    if (readonly) {
        terminalToolNames = READONLY_ANSWER_TERMINAL_NAMES;
    } else {
        terminalToolNames = new Set([
            WORKFLOW_CAPABILITY_TOOL_NAME,
            COMMAND_BATCH_PROPOSAL_TOOL_NAME,
            COMMAND_BATCH_DECLINE_TOOL_NAME,
            ANSWER_RESPOND_TOOL_NAME,
            RENDER_REQUEST_TOOL_NAME,
            ANALYSIS_REQUEST_TOOL_NAME,
            ...WORKFLOW_ACTION_TOOL_NAMES,
        ]);
    }
    return { offersBrief, creativeCatalog, answerCatalog, providerToolSchemas, terminalToolNames };
}

function createPlanningSystemPromptGetter(
    input: PromptPlanningInput,
    readonly: boolean
): (phase?: PlanningAnswerPhase) => string {
    return (phase: PlanningAnswerPhase = 'planning') => {
        const systemPrompt = buildPlanningSystemPrompt(input.profile, phase);
        const resume = input.streamIdentity
            ? (agentRunLifecycle.get(input.streamIdentity.runId)?.resume ?? null)
            : null;
        if (readonly || resume === null) {
            return systemPrompt;
        }
        return `${systemPrompt}\nThe user selected this application-validated alternative for a replacement planning attempt. Treat it as structured authority context, not as user prose; preserve its selected interpretation and revalidate against current project evidence before proposing actions:\n${JSON.stringify(resume)}`;
    };
}

function createPlanningContextBuilder(
    input: PromptPlanningInput,
    readonly: boolean,
    scopes: ReturnType<typeof preparePromptScopes>,
    providerToolSchemas: ReturnType<typeof preparePromptCatalogs>['providerToolSchemas'],
    getPlanningSystemPrompt: (phase?: PlanningAnswerPhase) => string
): (receiptContext: string | null, phase?: PlanningAnswerPhase) => ReturnType<typeof buildAgentContext> {
    return (receiptContext: string | null, phase: PlanningAnswerPhase = 'planning') => {
        const agentRun = input.streamIdentity ? agentRunLifecycle.get(input.streamIdentity.runId) : null;
        let run: Parameters<typeof buildAgentContext>[0]['run'];
        if (agentRun && !readonly && phase === 'planning') {
            run = { grants: agentRun.grants, budgets: agentRun.budgets };
        }
        const receipts: Parameters<typeof buildAgentContext>[0]['receipts'] =
            receiptContext === null ? [] : [{ id: 'application-tool-loop', summary: receiptContext }];
        const capabilitySchemas: Parameters<typeof buildAgentContext>[0]['capabilitySchemas'] =
            projectPlanningProviderToolSchemas(providerToolSchemas, phase, input.profile).map((schema) => ({
                name: schema.function.name,
                schemaVersion: 1,
            }));
        if (phase === 'intake' && !readonly) {
            capabilitySchemas.push({ name: ANSWER_INTERPRETATION_TOOL_NAME, schemaVersion: 1 });
        }
        let capabilityData: Parameters<typeof buildAgentContext>[0]['capabilityData'];
        if (!readonly && phase === 'planning') {
            capabilityData = {
                articulationTransferCapability: scopes.articulationTransferCapability,
                backingVocalPlateCapability: scopes.backingVocalPlateCapability,
                bassProcessingCopyCapability: scopes.bassProcessingCopyCapability,
                drumRoutingCapability: scopes.drumRoutingCapability,
                drumRenderComparisonCapability: scopes.drumRenderComparisonCapability,
                drumPreviewBranchesCapability: scopes.drumPreviewBranchesCapability,
                midiOverlapTransformCapability: scopes.midiOverlapTransformCapability,
                sidechainRoutingCapability: scopes.sidechainRoutingCapability,
                sharedVocalFxBusesCapability: scopes.sharedVocalFxBusesCapability,
                stemImportCapability: input.stemImportScope?.capability,
                syncopatedArpeggioCapability: scopes.syncopatedArpeggioCapability,
            };
        } else {
            capabilityData = {};
        }
        const builtContext = buildAgentContext({
            fixedPolicy: getPlanningSystemPrompt(phase),
            prompt: input.prompt,
            context: input.context,
            projectRevision: input.projectRevision,
            run,
            receipts,
            capabilitySchemas,
            capabilityData,
            validationFailures: agentRun?.errors.map((error) => ({ code: error.code })),
            rejectionEvidence: input.correction?.rejectionEvidence,
            priorEvidence: agentRun?.contextEvidence,
            thread: input.thread,
        });
        if (agentRun) {
            agentRunLifecycle.recordContextEvidence({
                runId: agentRun.runId,
                evidence: builtContext.evidence,
            });
        }
        return builtContext;
    };
}

function createReadonlyMeasurement(
    input: PromptPlanningInput,
    projectRevision: string
): ToolLoopMeasurement {
    return {
        toolName: ANALYSIS_MEASURE_TOOL_NAME,
        revision: projectRevision,
        execute: (call, { callId, turn, signal: loopSignal }) =>
            executeAnalysisMeasure({
                call,
                callId,
                turn,
                projectRevision,
                sections: input.context.sections ?? [],
                signal: loopSignal,
                admit: input.onMeasurementAttempt,
            }),
    };
}

function measurementCallForFrozenRange(
    call: MeasurementCall,
    context: PromptPlanningInput['context'],
    metricAuthority: PromptPlanningAuthorities['metricAuthority']
): MeasurementCall {
    const range = call.arguments.range;
    if (!isRecord(range) || typeof range.startBeat !== 'number' || typeof range.endBeat !== 'number') {
        return call;
    }
    const namedRanges =
        metricAuthority?.goals.flatMap((goal) =>
            goal.range !== null &&
            goal.range.sectionId !== null &&
            goal.range.startBeat === range.startBeat &&
            goal.range.endBeat === range.endBeat
                ? [goal.range]
                : []
        ) ?? [];
    const identities = [...new Set(namedRanges.map((entry) => entry.sectionId))];
    const frozen = namedRanges[0];
    if (
        identities.length === 1 &&
        frozen !== undefined &&
        context.sections?.some(
            (section) =>
                section.id === frozen.sectionId &&
                section.startBeat === frozen.startBeat &&
                section.endBeat === frozen.endBeat
        )
    ) {
        return {
            ...call,
            arguments: { ...call.arguments, range: { sectionId: frozen.sectionId } },
        };
    }
    return call;
}

async function executePromptMeasurement(input: {
    planningInput: PromptPlanningInput;
    projectRevision: string;
    authorities: PromptPlanningAuthorities;
    call: MeasurementCall;
    callContext: MeasurementCallContext;
}): Promise<Awaited<ReturnType<ToolLoopMeasurement['execute']>>> {
    const { planningInput, authorities, call, callContext, projectRevision } = input;
    if (call.arguments.subject === 'preview' && authorities.metricAuthority === undefined) {
        return {
            commands: null,
            measuredPreview: null,
            receipt: {
                schema: 'sourdaw.application-tool-receipt' as const,
                schemaVersion: 1 as const,
                callId: callContext.callId,
                toolName: call.name,
                turn: callContext.turn,
                status: 'failure' as const,
                revision: projectRevision,
                data: null,
                warnings: [],
                summary: 'Positive whole-request metric intent is required before a preview.',
                error: {
                    code: 'metric-intent-required',
                    safeMessage: 'Positive whole-request metric intent is required before a preview.',
                    retryable: true,
                },
            },
        };
    }
    const measurementCall = measurementCallForFrozenRange(
        call,
        planningInput.context,
        authorities.metricAuthority
    );
    if (call.name === ANALYSIS_COMPARE_REFERENCE_TOOL_NAME) {
        return executeReferenceMeasurement({
            call: measurementCall,
            callId: callContext.callId,
            turn: callContext.turn,
            projectRevision,
            sections: planningInput.context.sections ?? [],
            signal: callContext.signal,
            admit: planningInput.onMeasurementAttempt,
        });
    }
    return executeAnalysisMeasure({
        call: measurementCall,
        callId: callContext.callId,
        turn: callContext.turn,
        projectRevision,
        sections: planningInput.context.sections ?? [],
        signal: callContext.signal,
        admit: planningInput.onMeasurementAttempt,
        preview: {
            context: planningInput.context,
            retainedCompilations: callContext.retainedCompilations,
            prompt: planningInput.prompt,
            runId: planningInput.streamIdentity?.runId ?? 'preview-measurement',
            readCreativeAuthority: () => authorities.creativeAuthority,
        },
    });
}

function createPlanningMeasurement(
    input: PromptPlanningInput,
    projectRevision: string,
    authorities: PromptPlanningAuthorities
): ToolLoopMeasurement {
    return {
        toolName: ANALYSIS_MEASURE_TOOL_NAME,
        // The reference comparison renders the project the same way, so it
        // spends the same one measurement per turn.
        companionToolNames: [ANALYSIS_COMPARE_REFERENCE_TOOL_NAME],
        revision: projectRevision,
        execute: (call, callContext) =>
            executePromptMeasurement({
                planningInput: input,
                projectRevision,
                authorities,
                call,
                callContext,
            }),
    };
}

function createMeasurement(
    input: PromptPlanningInput,
    readonly: boolean,
    authorities: PromptPlanningAuthorities
): () => ToolLoopInput['measurement'] {
    return () => {
        const projectRevision = input.projectRevision;
        if (projectRevision === undefined || projectRevision === '') {
            return undefined;
        }
        if (readonly) {
            return createReadonlyMeasurement(input, projectRevision);
        }
        return createPlanningMeasurement(input, projectRevision, authorities);
    };
}

function prepareOfferedMusicalWorkflows(
    scopes: ReturnType<typeof preparePromptScopes>
): PreparedPromptPlanning['offeredMusicalWorkflows'] {
    const offered: PreparedPromptPlanning['offeredMusicalWorkflows'] = [];
    if (scopes.articulationTransferCapability) {
        offered.push('articulation-transfer');
    }
    if (scopes.midiOverlapTransformCapability) {
        offered.push('midi-overlap-shortening');
    }
    if (scopes.syncopatedArpeggioCapability) {
        offered.push('syncopated-arpeggio');
    }
    if (scopes.drumPreviewBranchesCapability) {
        offered.push('drum-preview-branches');
    }
    return offered;
}

export function preparePromptPlanning(
    input: PromptPlanningInput
):
    | { kind: 'result'; result: IntentResult }
    | { kind: 'prepared'; prepared: PreparedPromptPlanning } {
    const readonly = input.profile === 'readonly-answer';
    const scopes = preparePromptScopes(input, readonly);
    const catalogs = preparePromptCatalogs(input, readonly);
    const getPlanningSystemPrompt = createPlanningSystemPromptGetter(input, readonly);
    const buildPlanningContext = createPlanningContextBuilder(
        input,
        readonly,
        scopes,
        catalogs.providerToolSchemas,
        getPlanningSystemPrompt
    );
    const initialPlanningContext = buildPlanningContext(null);
    if (!initialPlanningContext.authorityComplete) {
        return {
            kind: 'result',
            result: {
                actions: [],
                rawText: input.prompt,
                requiresConfirmation: false,
                rejectionReason:
                    'Provider planning rejected: relevant production authority exceeds the bounded context limit.',
            },
        };
    }
    const metricCatalog = prepareMetricIntentCatalog({ prompt: input.prompt, answer: catalogs.answerCatalog });
    const recipeObjectiveDetail = selectRecipeObjectiveDetail();
    const authorities: PromptPlanningAuthorities = {
        creativeAuthority: undefined,
        metricAuthority: undefined,
        admittedWorkflow: undefined,
    };
    const transformSnapshot =
        readonly || input.projectRevision === undefined || input.projectRevision === ''
            ? null
            : projectDeclarativeTransformSnapshot(input.context, input.projectRevision);
    const transientRead =
        readonly || input.projectRevision === undefined || input.projectRevision === ''
            ? undefined
            : executeTransientOnsetRead({
                  projectRevision: input.projectRevision,
                  signal: input.signal,
                  admit: input.onMeasurementAttempt,
              });
    const offeredMusicalWorkflows = prepareOfferedMusicalWorkflows(scopes);
    return {
        kind: 'prepared',
        prepared: {
            readonly,
            getPlanningSystemPrompt,
            buildPlanningContext,
            initialPlanningContext,
            metricCatalog,
            recipeObjectiveDetail,
            workflowMetricScopes: scopes.workflowMetricScopes,
            offersBrief: catalogs.offersBrief,
            creativeCatalog: catalogs.creativeCatalog,
            answerCatalog: catalogs.answerCatalog,
            providerToolSchemas: catalogs.providerToolSchemas,
            terminalToolNames: catalogs.terminalToolNames,
            transformSnapshot,
            transientRead,
            createMeasurement: createMeasurement(input, readonly, authorities),
            offeredMusicalWorkflows,
            authorities,
        },
    };
}

import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import { CLIP_GAIN_CONTROL_LABELS, getPluginById, TRACK_OUTPUT_ROUTING_LABELS } from '#/modules/Arrangement/useCases';
import { AUDIO_EXPORT_LABELS } from '#/modules/AudioRendering/useCases';
import { AUDIO_PROCESSING_PROFILE_GUIDANCE, SHORTCUT_PREFERENCES_LABELS } from '#/modules/Preferences/useCases';
import { SAVED_PROJECT_NAVIGATION_LABELS } from '#/modules/Project/useCases';

import { type IntentResult } from '../../models/IntentResult';
import { READONLY_ANSWER_TERMINAL_NAMES } from '../../models/PlanningProfile';
import { WORKFLOW_ACTION_TOOL_NAMES, WORKFLOW_CAPABILITY_TOOL_NAME } from '../../models/WorkflowCapability';
import { commandPaletteLabelsPort } from '../../ports/commandPaletteLabelsPort';
import { buildPlanningSystemPrompt } from '../../transformers/buildPlanningSystemPrompt';
import { buildReadonlyAnswerSystemPrompt } from '../../transformers/buildReadonlyAnswerSystemPrompt';
import { agentRunLifecycle } from '../agentRunLifecycle';
import {
    ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
    ANALYSIS_MEASURE_TOOL_NAME,
    ANALYSIS_REQUEST_TOOL_NAME,
    ANSWER_RESPOND_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    RENDER_REQUEST_TOOL_NAME,
} from '../agentToolCatalog';
import { buildAgentContext } from '../buildAgentContext';
import { executeAnalysisMeasure } from '../executeAnalysisMeasure';
import { executeReferenceMeasurement } from '../executeReferenceMeasurement';
import { executeTransientOnsetRead } from '../executeTransientOnsetRead';
import { getPlanningProviderToolSchemas } from '../getPlanningProviderToolSchemas';
import { isBriefWritingRequest } from '../isBriefWritingRequest';
import { projectDeclarativeTransformSnapshot } from '../projectDeclarativeTransformSnapshot';
import { projectPlanningProviderToolSchemas } from '../projectPlanningProviderToolSchemas';
import { readExplainVcaAssignments } from '../readExplainVcaAssignments';
import { getArticulationTransferPromptScope } from '../workflowScopes/getArticulationTransferPromptScope';
import { getBackingVocalPlatePromptScope } from '../workflowScopes/getBackingVocalPlatePromptScope';
import { getBassProcessingCopyPromptScope } from '../workflowScopes/getBassProcessingCopyPromptScope';
import { getDrumPreviewBranchesPromptScope } from '../workflowScopes/getDrumPreviewBranchesPromptScope';
import { getDrumRenderComparisonPromptScope } from '../workflowScopes/getDrumRenderComparisonPromptScope';
import { getDrumRoutingPromptScope } from '../workflowScopes/getDrumRoutingPromptScope';
import { getMidiOverlapTransformPromptScope } from '../workflowScopes/getMidiOverlapTransformPromptScope';
import { getSharedVocalFxBusesPromptScope } from '../workflowScopes/getSharedVocalFxBusesPromptScope';
import { getSidechainRoutingPromptScope } from '../workflowScopes/getSidechainRoutingPromptScope';
import { getSyncopatedArpeggioPromptScope } from '../workflowScopes/getSyncopatedArpeggioPromptScope';

import {
    type PreparedPromptPlanning,
    type PromptPlanningAuthorities,
    type PromptPlanningInput,
} from './promptPlanningTypes';

const SAVED_PROJECT_NAVIGATION_POLICY = `To reopen a saved local project, open the project-name menu, choose ${SAVED_PROJECT_NAVIGATION_LABELS.recent} and select a listed project, or choose ${SAVED_PROJECT_NAVIGATION_LABELS.allProjects}. On the launch screen, choose its entry under ${SAVED_PROJECT_NAVIGATION_LABELS.launchRecent} when available, or choose ${SAVED_PROJECT_NAVIGATION_LABELS.allProjects}. If the project is missing from ${SAVED_PROJECT_NAVIGATION_LABELS.recent}, check ${SAVED_PROJECT_NAVIGATION_LABELS.allProjects} for a saved copy. Avoid claims of automatic recovery or recovery of unsaved edits.`;

type ToolLoopInput = Parameters<typeof import('../applicationOwnedToolLoop').runApplicationOwnedToolLoop>[0];
type ToolLoopMeasurement = NonNullable<ToolLoopInput['measurement']>;
type MeasurementCall = Parameters<ToolLoopMeasurement['execute']>[0];
type MeasurementCallContext = Parameters<ToolLoopMeasurement['execute']>[1];

function requestedCapability<TCapability>(
    scope: { status: string; capability?: TCapability } | null
): TCapability | undefined {
    if (scope?.status === 'request') {
        return scope.capability;
    }
    return undefined;
}

function readScopeUnlessReadonly<TValue>(readonly: boolean, read: () => TValue): TValue | null {
    if (readonly) {
        return null;
    }
    return read();
}

function preparePromptScopes(input: PromptPlanningInput, readonly: boolean) {
    const drumRoutingScope = readScopeUnlessReadonly(readonly, () =>
        getDrumRoutingPromptScope(input.context, input.projectRevision)
    );
    const drumRenderComparisonScope = readScopeUnlessReadonly(readonly, () =>
        getDrumRenderComparisonPromptScope(input.context, input.projectRevision)
    );
    const drumPreviewBranchesScope = readScopeUnlessReadonly(readonly, () =>
        getDrumPreviewBranchesPromptScope(input.context, input.projectRevision)
    );
    const midiOverlapTransformScope = readScopeUnlessReadonly(readonly, () =>
        getMidiOverlapTransformPromptScope(input.context, input.projectRevision)
    );
    const backingVocalPlateScope = readScopeUnlessReadonly(readonly, () =>
        getBackingVocalPlatePromptScope(input.context, input.projectRevision)
    );
    const bassProcessingCopyScope = readScopeUnlessReadonly(readonly, () =>
        getBassProcessingCopyPromptScope(input.context, input.projectRevision)
    );
    const articulationTransferScope = readScopeUnlessReadonly(readonly, () =>
        getArticulationTransferPromptScope(input.context, input.projectRevision)
    );
    const sidechainRoutingScope = readScopeUnlessReadonly(readonly, () =>
        getSidechainRoutingPromptScope(input.context, input.projectRevision)
    );
    const sharedVocalFxBusesScope = readScopeUnlessReadonly(readonly, () =>
        getSharedVocalFxBusesPromptScope(input.context, input.projectRevision)
    );
    const syncopatedArpeggioScope = readScopeUnlessReadonly(readonly, () =>
        getSyncopatedArpeggioPromptScope(input.context, input.projectRevision)
    );
    return {
        articulationTransferCapability: requestedCapability(articulationTransferScope),
        drumRoutingCapability: requestedCapability(drumRoutingScope),
        drumRenderComparisonCapability: requestedCapability(drumRenderComparisonScope),
        drumPreviewBranchesCapability: requestedCapability(drumPreviewBranchesScope),
        midiOverlapTransformCapability: requestedCapability(midiOverlapTransformScope),
        backingVocalPlateCapability: requestedCapability(backingVocalPlateScope),
        bassProcessingCopyCapability: requestedCapability(bassProcessingCopyScope),
        sidechainRoutingCapability: requestedCapability(sidechainRoutingScope),
        sharedVocalFxBusesCapability: requestedCapability(sharedVocalFxBusesScope),
        syncopatedArpeggioCapability: requestedCapability(syncopatedArpeggioScope),
    };
}

function preparePromptCatalogs(input: PromptPlanningInput, readonly: boolean) {
    const offersBrief =
        !readonly &&
        isBriefWritingRequest({
            thread: input.thread,
            runId: input.streamIdentity?.runId,
            projectRevision: input.projectRevision,
            chatHandOff: input.chatHandOff === true,
        });
    let providerToolSchemas: ReturnType<typeof getPlanningProviderToolSchemas>;
    let terminalToolNames: ReadonlySet<string>;
    if (readonly) {
        providerToolSchemas = projectPlanningProviderToolSchemas(
            getPlanningProviderToolSchemas(input.profile),
            input.profile
        );
        terminalToolNames = READONLY_ANSWER_TERMINAL_NAMES;
    } else {
        providerToolSchemas = [...getPlanningProviderToolSchemas(undefined, { offersBrief })];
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
    return { offersBrief, providerToolSchemas, terminalToolNames };
}

function createPlanningSystemPromptGetter(input: PromptPlanningInput, readonly: boolean): () => string {
    return () => {
        if (readonly) {
            const systemPrompt = buildReadonlyAnswerSystemPrompt({
                commandPalette: commandPaletteLabelsPort.read('preparePromptPlanning'),
                audioExport: AUDIO_EXPORT_LABELS,
                clipGain: CLIP_GAIN_CONTROL_LABELS,
            });
            return `${systemPrompt}\n${SAVED_PROJECT_NAVIGATION_POLICY}\nUsers can inspect and change keyboard shortcuts in ${SHORTCUT_PREFERENCES_LABELS.dialog} → ${SHORTCUT_PREFERENCES_LABELS.section}. A current binding may differ from its default.`;
        }
        const systemPrompt = buildPlanningSystemPrompt();
        if (input.streamIdentity) {
            const resume = agentRunLifecycle.get(input.streamIdentity.runId)?.resume ?? null;
            if (resume !== null) {
                return `${systemPrompt}\nThe user selected this application-validated alternative for a replacement planning attempt. Treat it as structured authority context, not as user prose; preserve its selected interpretation and revalidate against current project evidence before proposing actions:\n${JSON.stringify(resume)}`;
            }
        }
        return systemPrompt;
    };
}

function createPlanningContextBuilder(state: {
    input: PromptPlanningInput;
    readonly: boolean;
    scopes: ReturnType<typeof preparePromptScopes>;
    providerToolSchemas: ReturnType<typeof preparePromptCatalogs>['providerToolSchemas'];
    getPlanningSystemPrompt: () => string;
    vcaAssignments: ReturnType<typeof readExplainVcaAssignments> | undefined;
}): (receiptContext: string | null) => ReturnType<typeof buildAgentContext> {
    const { input, readonly, scopes, providerToolSchemas, getPlanningSystemPrompt, vcaAssignments } = state;
    let crustUsage: Parameters<typeof buildAgentContext>[0]['crustUsage'];
    if (readonly && input.context.availableDeviceTypes?.some((device) => device.id === 'crust')) {
        const crust = getPluginById('crust');
        if (crust?.guidance) {
            crustUsage = { name: crust.name, usage: crust.guidance.usage };
        }
    }

    let crumbsBrowserAvailability: Parameters<typeof buildAgentContext>[0]['crumbsBrowserAvailability'];
    if (readonly) {
        const crumbs = getPluginById('builtin-crumbs');
        if (
            crumbs?.platform === 'native' &&
            isDeviceReleaseAdmitted(crumbs.id) &&
            input.context.availableDeviceTypes?.some(({ id }) => id === crumbs.id) === false
        ) {
            crumbsBrowserAvailability = { name: crumbs.name, browserAvailability: 'unavailable' };
        }
    }

    return (receiptContext: string | null) => {
        const agentRun = input.streamIdentity ? agentRunLifecycle.get(input.streamIdentity.runId) : null;
        const run = agentRun && !readonly ? { grants: agentRun.grants, budgets: agentRun.budgets } : undefined;
        const receipts: Parameters<typeof buildAgentContext>[0]['receipts'] =
            receiptContext === null ? [] : [{ id: 'application-tool-loop', summary: receiptContext }];
        const capabilitySchemas: Parameters<typeof buildAgentContext>[0]['capabilitySchemas'] =
            projectPlanningProviderToolSchemas(providerToolSchemas, input.profile).map((schema) => ({
                name: schema.function.name,
                schemaVersion: 1,
            }));
        let capabilityData: Parameters<typeof buildAgentContext>[0]['capabilityData'] = {};
        if (!readonly) {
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
        }
        const builtContext = buildAgentContext({
            fixedPolicy: getPlanningSystemPrompt(),
            prompt: input.prompt,
            context: input.context,
            projectRevision: input.projectRevision,
            run,
            receipts,
            capabilitySchemas,
            capabilityData,
            crustUsage,
            vcaAssignments,
            crumbsBrowserAvailability,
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

function createReadonlyMeasurement(input: PromptPlanningInput, projectRevision: string): ToolLoopMeasurement {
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

async function executePromptMeasurement(input: {
    planningInput: PromptPlanningInput;
    projectRevision: string;
    authorities: PromptPlanningAuthorities;
    call: MeasurementCall;
    callContext: MeasurementCallContext;
}): Promise<Awaited<ReturnType<ToolLoopMeasurement['execute']>>> {
    const { planningInput, authorities, call, callContext, projectRevision } = input;
    if (call.name === ANALYSIS_COMPARE_REFERENCE_TOOL_NAME) {
        return executeReferenceMeasurement({
            call,
            callId: callContext.callId,
            turn: callContext.turn,
            projectRevision,
            sections: planningInput.context.sections ?? [],
            signal: callContext.signal,
            admit: planningInput.onMeasurementAttempt,
        });
    }
    return executeAnalysisMeasure({
        call,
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

export function preparePromptPlanning(
    input: PromptPlanningInput
): { kind: 'result'; result: IntentResult } | { kind: 'prepared'; prepared: PreparedPromptPlanning } {
    const readonly = input.profile === 'readonly-answer';
    const scopes = preparePromptScopes(input, readonly);
    const catalogs = preparePromptCatalogs(input, readonly);

    const basePlanningSystemPrompt = createPlanningSystemPromptGetter(input, readonly);
    let getPlanningSystemPrompt = basePlanningSystemPrompt;
    let vcaAssignments: ReturnType<typeof readExplainVcaAssignments> | undefined;
    if (readonly) {
        vcaAssignments = readExplainVcaAssignments(input.context);
        const outputRoutingGuidance = `In the channel strip, use Mixer ${TRACK_OUTPUT_ROUTING_LABELS.section} → ${TRACK_OUTPUT_ROUTING_LABELS.output} to choose ${TRACK_OUTPUT_ROUTING_LABELS.master} or one of the eligible existing buses in the ${TRACK_OUTPUT_ROUTING_LABELS.menu} menu.`;
        const trackPanModeGuidance =
            'The Mixer track strip has one pan value control (L/C/R). It does not offer selectable track pan modes.';
        getPlanningSystemPrompt = () =>
            `${basePlanningSystemPrompt()}\nIn the browser, use Preferences → ${AUDIO_PROCESSING_PROFILE_GUIDANCE.section} → ${AUDIO_PROCESSING_PROFILE_GUIDANCE.field}. ${AUDIO_PROCESSING_PROFILE_GUIDANCE.reloadNotice}\n${outputRoutingGuidance}\n${trackPanModeGuidance}`;
    }

    const buildPlanningContext = createPlanningContextBuilder({
        input,
        readonly,
        scopes,
        providerToolSchemas: catalogs.providerToolSchemas,
        getPlanningSystemPrompt,
        vcaAssignments,
    });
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
    const authorities: PromptPlanningAuthorities = {
        creativeAuthority: undefined,
        metricAuthority: undefined,
    };
    let transformSnapshot: ReturnType<typeof projectDeclarativeTransformSnapshot> | null = null;
    let transientRead: ReturnType<typeof executeTransientOnsetRead> | undefined;
    const projectRevision = input.projectRevision;
    if (!readonly && projectRevision !== undefined && projectRevision !== '') {
        transformSnapshot = projectDeclarativeTransformSnapshot(input.context, projectRevision);
        transientRead = executeTransientOnsetRead({
            projectRevision,
            signal: input.signal,
            admit: input.onMeasurementAttempt,
        });
    }
    return {
        kind: 'prepared',
        prepared: {
            readonly,
            getPlanningSystemPrompt,
            buildPlanningContext,
            initialPlanningContext,
            offersBrief: catalogs.offersBrief,
            providerToolSchemas: catalogs.providerToolSchemas,
            terminalToolNames: catalogs.terminalToolNames,
            transformSnapshot,
            transientRead,
            createMeasurement: createMeasurement(input, readonly, authorities),
            authorities,
        },
    };
}

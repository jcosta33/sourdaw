import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandDeviceVersionsPort,
    compileVersionedCommandBatchEnvelope,
    createVersionedCommandEnvelope,
    executeAppAction,
    executeAppActionBatch,
    executeVersionedCommandBatchEnvelope,
    issueCommandApprovalBinding,
    parseVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    undo,
    redo,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { assignGrooveTemplate } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { querySemanticProject, readYeastCommandGrounding, readYeastDeviceControls } from '#/modules/Project/useCases';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type ActionHandler, type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
    proposePendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { agentWorkBudget } from '../agentWorkBudget';
import { bridgeLlmCommandBatch } from '../bridgeLlmCommandBatch';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { compilePendingActionCommandEnvelopes } from '../compilePendingActionCommandEnvelopes';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { getProjectContext } from '../getProjectContext';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';
import { readRetiredRuntimeActionRefusal } from '../readRetiredRuntimeActionRefusal';
import { reproposePendingChatActions } from '../reproposePendingChatActions';
import { validateAgentRiskApproval } from '../validateAgentRiskApproval';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { configuredLiteralMetricState } from './metricGoalWorkflowFixture';
import { createTrack } from './trackFixture';

const visibility = vi.hoisted(() => ({ forceWithheld: false }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        isProviderWithheldAppActionType: (type: string) => {
            if (type === 'setYeastProcessorBypass' && visibility.forceWithheld) {
                return true;
            }
            return actual.isProviderWithheldAppActionType(type);
        },
    };
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

registerDeviceEnginePorts();

type SetTrackGainAction = Extract<AppAction, { type: 'setTrackGain' }>;
type SetCompRegionAction = Extract<AppAction, { type: 'setCompRegion' }>;
type RemoveCompRegionAction = Extract<AppAction, { type: 'removeCompRegion' }>;
type BounceSelectionAction = Extract<AppAction, { type: 'bounceSelection' }>;
type ConsolidateAllTracksAction = Extract<AppAction, { type: 'consolidateAllTracks' }>;
type LoadTrackTemplateAction = Extract<AppAction, { type: 'loadTrackTemplate' }>;
type ZoomTracksVerticalAction = Extract<AppAction, { type: 'zoomTracksVertical' }>;

const TRACK_ID = 'track-verse';
const SET_GAIN_ACTION = {
    type: 'setTrackGain',
    payload: { trackId: TRACK_ID, gain: 0.75, expectedGain: 1 },
} satisfies SetTrackGainAction;
const SET_COMP_REGION_ACTION = {
    type: 'setCompRegion',
    payload: { trackId: TRACK_ID, takeId: 'take-a', startBeat: 0, endBeat: 4 },
} satisfies SetCompRegionAction;
const REMOVE_COMP_REGION_ACTION = {
    type: 'removeCompRegion',
    payload: { trackId: TRACK_ID, startBeat: 0 },
} satisfies RemoveCompRegionAction;
const BOUNCE_ACTION = {
    type: 'bounceSelection',
    payload: { trackId: TRACK_ID, startBeat: 0, endBeat: 8 },
} satisfies BounceSelectionAction;
const CONSOLIDATE_ALL_ACTION = { type: 'consolidateAllTracks' } satisfies ConsolidateAllTracksAction;
const LOAD_TEMPLATE_ACTION = {
    type: 'loadTrackTemplate',
    payload: { templateId: 'template-lead' },
} satisfies LoadTrackTemplateAction;
const ZOOM_VERTICAL_ACTION = {
    type: 'zoomTracksVertical',
    payload: { delta: 10 },
} satisfies ZoomTracksVerticalAction;

const executeSetTrackGain = vi.fn();
const executeSetCompRegion = vi.fn();
const executeRemoveCompRegion = vi.fn();
const executeBounceSelection = vi.fn();
const executeConsolidateAllTracks = vi.fn();
const executeLoadTrackTemplate = vi.fn();
const executeZoomTracksVertical = vi.fn();

function registerTestHandlers(): void {
    registerHandlerMap({
        setTrackGain: {
            validate: () => true,
            canReapplyAfterDivergence: () => true,
            execute: executeSetTrackGain,
            describe: () => ({
                label: 'Set Verse gain',
                inverseAction: {
                    type: 'setTrackGain',
                    payload: { trackId: TRACK_ID, gain: 1, expectedGain: 0.75 },
                },
            }),
            undoable: true,
        } satisfies ActionHandler<SetTrackGainAction>,
        setCompRegion: {
            validate: () => true,
            validateMaterializedCommandArguments: () => true,
            canReapplyAfterDivergence: () => true,
            requiresAbortCompensation: false,
            execute: executeSetCompRegion,
            describe: () => ({ label: 'Set comp region', inverseAction: null }),
            undoable: true,
        } satisfies ActionHandler<SetCompRegionAction>,
        removeCompRegion: {
            validate: () => true,
            validateMaterializedCommandArguments: () => true,
            canReapplyAfterDivergence: () => true,
            requiresAbortCompensation: false,
            execute: executeRemoveCompRegion,
            describe: () => ({ label: 'Remove comp region', inverseAction: REMOVE_COMP_REGION_ACTION }),
            undoable: true,
        } satisfies ActionHandler<RemoveCompRegionAction>,
        bounceSelection: {
            execute: executeBounceSelection,
            describe: () => ({ label: 'Bounce selection to audio', inverseAction: null }),
            undoable: false,
        } satisfies ActionHandler<BounceSelectionAction>,
        consolidateAllTracks: {
            execute: executeConsolidateAllTracks,
            describe: () => ({ label: 'Consolidate all tracks', inverseAction: null }),
            undoable: false,
        } satisfies ActionHandler<ConsolidateAllTracksAction>,
        loadTrackTemplate: {
            execute: executeLoadTrackTemplate,
            describe: () => ({ label: 'Load track template', inverseAction: null }),
            undoable: false,
        } satisfies ActionHandler<LoadTrackTemplateAction>,
        zoomTracksVertical: {
            execute: executeZoomTracksVertical,
            describe: () => ({ label: 'Zoom tracks vertical', inverseAction: null }),
            undoable: false,
        } satisfies ActionHandler<ZoomTracksVerticalAction>,
    });
}

function buildCommandEnvelope(action: AppAction, projectRevision: string) {
    if (action.type === 'setCompRegion') {
        return createVersionedCommandEnvelope({
            action,
            availableDeviceVersions: {},
            expectedEffect: `Execute ${action.type}.`,
            normalizedProjectRevision: projectRevision,
            objectReferences: [
                { argument: 'trackId', id: action.payload.trackId, scope: 'stable' },
                { argument: 'takeId', id: action.payload.takeId, scope: 'stable' },
            ],
            parameterUnits: [
                { argument: 'startBeat', unit: 'beats' },
                { argument: 'endBeat', unit: 'beats' },
            ],
            reason: `Stored proposal containing ${action.type}.`,
            time: [
                { argument: 'startBeat', domain: 'musical', unit: 'beats', value: action.payload.startBeat },
                { argument: 'endBeat', domain: 'musical', unit: 'beats', value: action.payload.endBeat },
            ],
        });
    }
    if (action.type === 'removeCompRegion') {
        return createVersionedCommandEnvelope({
            action,
            availableDeviceVersions: {},
            expectedEffect: `Execute ${action.type}.`,
            normalizedProjectRevision: projectRevision,
            objectReferences: [{ argument: 'trackId', id: action.payload.trackId, scope: 'stable' }],
            parameterUnits: [{ argument: 'startBeat', unit: 'beats' }],
            reason: `Stored proposal containing ${action.type}.`,
            time: [{ argument: 'startBeat', domain: 'musical', unit: 'beats', value: action.payload.startBeat }],
        });
    }
    const objectReferences: Array<{ argument: string; id: string; scope: 'stable' }> = [];
    if (
        'payload' in action &&
        action.payload &&
        'trackId' in action.payload &&
        typeof action.payload.trackId === 'string'
    ) {
        objectReferences.push({ argument: 'trackId', id: action.payload.trackId, scope: 'stable' });
    }
    if (action.type === 'setYeastProcessorBypass') {
        objectReferences.push({ argument: 'processorId', id: action.payload.processorId, scope: 'stable' });
    }
    if (action.type === 'setYeastProcessorBypass' && action.payload.deviceId !== undefined) {
        objectReferences.push({ argument: 'deviceId', id: action.payload.deviceId, scope: 'stable' });
    }
    const parameterUnits: Array<{ argument: string; unit: 'linear-gain' }> = [];
    if (action.type === 'setTrackGain') {
        parameterUnits.push(
            { argument: 'gain', unit: 'linear-gain' },
            { argument: 'expectedGain', unit: 'linear-gain' }
        );
    }
    const time: Array<{ argument: string; domain: 'musical'; unit: 'beats'; value: number }> = [];
    if (action.type === 'bounceSelection') {
        time.push(
            { argument: 'startBeat', domain: 'musical', unit: 'beats', value: action.payload.startBeat },
            { argument: 'endBeat', domain: 'musical', unit: 'beats', value: action.payload.endBeat }
        );
    }
    let availableDeviceVersions = {};
    if (action.type === 'setYeastProcessorBypass') {
        availableDeviceVersions = commandDeviceVersionsPort.capture({
            argumentsValue: action.payload,
            operation: action.type,
        });
    }
    return createVersionedCommandEnvelope({
        action,
        availableDeviceVersions,
        expectedEffect: `Execute ${action.type}.`,
        normalizedProjectRevision: projectRevision,
        objectReferences,
        parameterUnits,
        reason: `Stored proposal containing ${action.type}.`,
        time,
    });
}

type StoredBatch = ReturnType<typeof compileVersionedCommandBatchEnvelope>;
type StoredApproval = ReturnType<typeof compileAgentRiskApproval>;

function buildRawPreRetirementBatch(input: {
    runId: string;
    batchId: string;
    projectId: string;
    baseRevision: string;
    actions: AppAction[];
}): StoredBatch {
    const commands = input.actions.map((action) => buildCommandEnvelope(action, input.baseRevision));
    const scope = {
        targetIds: [TRACK_ID],
        targetRanges: [],
        protectedTargetIds: [],
        protectedRanges: [],
    };
    const grants = {
        allowedOperationPrefixes: [...new Set(commands.map((command) => command.operation))],
        create: false,
        delete: false,
        routing: false,
        tempo: false,
        master: false,
        file: false,
        audioUpload: false,
        remoteGeneration: false,
        autoCommit: false,
    };
    const budgets = {
        maxCommands: commands.length,
        maxCreatedTracks: 0,
        maxDeletedObjects: 0,
        maxAffectedTracks: 1,
        maxAffectedClips: 0,
        maxAutomationPoints: 0,
        maxImportedAssets: 0,
        maxRenderJobs: 0,
    };
    const envelope = {
        schemaVersion: 1,
        runId: input.runId,
        batchId: input.batchId,
        projectId: input.projectId,
        baseRevision: input.baseRevision,
        idempotencyKey: `${input.runId}:${input.batchId}:${input.baseRevision}`,
        intent: 'Apply stored proposal',
        mode: 'commit' as const,
        scope,
        preconditions: [{ kind: 'project-revision' as const, value: input.baseRevision }],
        commands,
        postconditions: [{ kind: 'project-invariants-valid' as const }, { kind: 'audio-graph-valid' as const }],
        dependencies: [],
        batchLocalBindings: [],
        grants,
        budgets,
    };
    return {
        serialized: JSON.stringify(envelope),
        authority: {
            projectId: input.projectId,
            baseRevision: input.baseRevision,
            scope,
            grants,
            budgets,
        },
    };
}

function createStubApproval(baseRevision: string, metricGoalState?: string): StoredApproval {
    const approval: StoredApproval = {
        schemaVersion: 1,
        explicitApprovalRequired: true,
        actionHashes: [],
        sourceRevision: baseRevision,
        targetFingerprints: {},
        advertisedTargetFingerprints: {},
        consequences: {
            audioUpload: false,
            fileAccess: false,
            maxImportedAssets: 0,
            maxRenderJobs: 0,
            remoteGeneration: false,
        },
        localActorId: 'standalone',
        policy: {
            decision: 'confirm',
            reasons: [],
            requiredTrustMode: 'apply-reversible',
            risk: 'bounded-reversible',
        },
    };
    if (metricGoalState !== undefined) {
        approval.metricGoalState = metricGoalState;
    }
    return approval;
}

function seedConfirmation(input: {
    id: string;
    runId: string;
    batchId: string;
    projectRevision: string;
    declaredActions: AppAction[];
    actionLabels: string[];
    commandEnvelopes: string[];
    commandBatch: StoredBatch;
    agentApproval: StoredApproval;
    metricGoalState?: string;
}) {
    const assistantMessageId = `assistant-${input.id}`;
    chatStore.set({
        messages: [
            {
                id: assistantMessageId,
                role: 'assistant',
                content: 'Proposed actions awaiting confirmation.',
                timestamp: 1,
                isCommandAction: true,
                pendingActionConfirmationId: input.id,
                pendingActionConfirmationStatus: 'proposed',
            },
        ],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
    agentRunLifecycle.create({
        runId: input.runId,
        request: 'Apply stored proposal',
        mode: 'macro',
        createdRevision: input.projectRevision,
    });
    agentRunLifecycle.transitionPhase({ runId: input.runId, phase: 'planning' });
    agentRunLifecycle.transitionPhase({ runId: input.runId, phase: 'waiting-for-approval' });
    const proposal: Parameters<typeof proposePendingActionConfirmation>[0] = {
        id: input.id,
        runId: input.runId,
        prompt: 'Apply stored proposal',
        assistantMessageId,
        actions: input.declaredActions,
        actionLabels: input.actionLabels,
        commandEnvelopes: input.commandEnvelopes,
        commandBatch: input.commandBatch,
        agentApproval: input.agentApproval,
        affectedIds: [TRACK_ID],
        protectedUnchanged: [],
        executionMode: 'atomic',
        groupId: input.batchId,
        groupLabel: 'Apply stored proposal',
        projectRevision: input.projectRevision,
    };
    if (input.metricGoalState !== undefined) {
        proposal.metricGoalState = input.metricGoalState;
    }
    proposePendingActionConfirmation(proposal);

    return {
        assistantMessageId,
        commandBatch: input.commandBatch,
        agentApproval: input.agentApproval,
        projectRevision: input.projectRevision,
        runId: input.runId,
        batchId: input.batchId,
    };
}

function setupCompiledProposal(input: {
    id: string;
    declaredActions: AppAction[];
    batchActions?: AppAction[];
    actionLabels?: string[];
    compileWithOwner?: boolean;
}) {
    const projectRevision = captureProjectRevision();
    const runId = `run-${input.id}`;
    const batchId = `batch-${input.id}`;
    const batchActions = input.batchActions ?? input.declaredActions;
    let commandEnvelopes;
    if (input.compileWithOwner) {
        commandEnvelopes = compilePendingActionCommandEnvelopes({
            actions: batchActions,
            actionLabels: batchActions.map((action) => action.type),
            group: { groupId: batchId, groupLabel: 'Apply stored proposal' },
            projectRevision,
        });
    } else {
        commandEnvelopes = batchActions.map((action) =>
            serializeVersionedCommandEnvelope(buildCommandEnvelope(action, projectRevision))
        );
    }
    const commandBatch = compileVersionedCommandBatchEnvelope({
        runId,
        batchId,
        projectId: captureProjectIdentity(),
        baseRevision: projectRevision,
        intent: 'Apply stored proposal',
        commands: commandEnvelopes,
    });
    const metricGoalState = configuredLiteralMetricState(commandBatch);
    const agentApproval = compileAgentRiskApproval({
        commandBatch,
        requireExplicitApproval: true,
        metricGoalState,
    });
    const actionLabels = input.actionLabels ?? input.declaredActions.map((action) => `Run ${action.type}`);
    return seedConfirmation({
        id: input.id,
        runId,
        batchId,
        projectRevision,
        declaredActions: input.declaredActions,
        actionLabels,
        commandEnvelopes,
        commandBatch,
        agentApproval,
        metricGoalState,
    });
}

function setupRawPreRetirementProposal(input: {
    id: string;
    declaredActions: AppAction[];
    batchActions?: AppAction[];
    actionLabels?: string[];
    metricGoalState?: string;
}) {
    const projectRevision = captureProjectRevision();
    const runId = `run-${input.id}`;
    const batchId = `batch-${input.id}`;
    const batchActions = input.batchActions ?? input.declaredActions;
    const commandEnvelopes = batchActions.map((action) =>
        serializeVersionedCommandEnvelope(buildCommandEnvelope(action, projectRevision))
    );
    const commandBatch = buildRawPreRetirementBatch({
        runId,
        batchId,
        projectId: captureProjectIdentity(),
        baseRevision: projectRevision,
        actions: batchActions,
    });
    const agentApproval = createStubApproval(projectRevision, input.metricGoalState);
    const actionLabels = input.actionLabels ?? input.declaredActions.map((action) => `Run ${action.type}`);
    return seedConfirmation({
        id: input.id,
        runId,
        batchId,
        projectRevision,
        declaredActions: input.declaredActions,
        actionLabels,
        commandEnvelopes,
        commandBatch,
        agentApproval,
        metricGoalState: input.metricGoalState,
    });
}

describe('confirming stored proposals with retired runtime actions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        visibility.forceWithheld = false;
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        configureAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('stored-retired-action');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerTestHandlers();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({
            tracks: [createTrack({ id: TRACK_ID, name: 'Verse', gain: 1 })],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        resetAiWorkflowCommandPreflightFixture();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        projectStore.set(null);
        setActiveYeastDevice(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        chatStore.set(null);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    async function seedRealYeastPair(
        processorType: 'arpeggiator' | 'chord' | 'transposer' | 'humanizer' = 'arpeggiator'
    ): Promise<void> {
        registerSupportingServicePorts();
        registerHandlerMap(getYeastHandlers());
        const tracks = ['a', 'b'].map((id) => {
            const track = createTrack({ id: `track-${id}`, name: id, gain: 1 });
            track.devices = [
                { id: `device-${id}`, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
            ];
            return track;
        });
        trackStore.set({ tracks, selectedTrackId: 'track-a', ghostClips: [] });
        yeastStore.hydrate();
        setActiveYeastDevice('device-a');
        for (const deviceId of ['device-a', 'device-b']) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId, processorId: 'same-id', type: processorType, name: 'Processor' },
            });
        }
        flushAutomergeStorageWrites();
        clearUndoHistory();
    }

    it.each([
        ['setCompRegion', SET_COMP_REGION_ACTION, executeSetCompRegion],
        ['removeCompRegion', REMOVE_COMP_REGION_ACTION, executeRemoveCompRegion],
    ] as const)(
        'refuses stored executable-but-retired %s without executing its handler',
        async (actionType, action, handler) => {
            const { assistantMessageId } = setupCompiledProposal({
                id: `confirm-compiled-${actionType}`,
                declaredActions: [action],
            });
            const expectedReason = `This proposal contains an action the AI agent can no longer propose or execute: ${actionType}.`;

            const result = await confirmPendingChatActions({ confirmationId: `confirm-compiled-${actionType}` });

            expect(result).toEqual({ status: 'failed', reason: expectedReason });
            expect(handler).not.toHaveBeenCalled();
            expect(getPendingActionConfirmation(`confirm-compiled-${actionType}`)).toMatchObject({
                status: 'failed',
                error: expectedReason,
            });
            expect(chatStore.value?.messages.find((message) => message.id === assistantMessageId)?.content).toContain(
                expectedReason
            );
        }
    );

    it.each([
        ['bounceSelection', BOUNCE_ACTION, executeBounceSelection],
        ['consolidateAllTracks', CONSOLIDATE_ALL_ACTION, executeConsolidateAllTracks],
        ['loadTrackTemplate', LOAD_TEMPLATE_ACTION, executeLoadTrackTemplate],
        ['zoomTracksVertical', ZOOM_VERTICAL_ACTION, executeZoomTracksVertical],
    ] as const)(
        'refuses stored pre-retirement %s without executing its handler',
        async (actionType, action, handler) => {
            const { assistantMessageId } = setupRawPreRetirementProposal({
                id: `confirm-raw-${actionType}`,
                declaredActions: [action],
            });
            const expectedReason = `This proposal contains an action the AI agent can no longer propose or execute: ${actionType}.`;

            const result = await confirmPendingChatActions({ confirmationId: `confirm-raw-${actionType}` });

            expect(result).toEqual({ status: 'failed', reason: expectedReason });
            expect(handler).not.toHaveBeenCalled();
            expect(getPendingActionConfirmation(`confirm-raw-${actionType}`)).toMatchObject({
                status: 'failed',
                error: expectedReason,
            });
            expect(chatStore.value?.messages.find((message) => message.id === assistantMessageId)?.content).toContain(
                expectedReason
            );
        }
    );

    it('refuses a mixed compiled batch containing a valid and a retired action without executing either handler', async () => {
        setupCompiledProposal({
            id: 'confirm-mixed',
            declaredActions: [SET_GAIN_ACTION, SET_COMP_REGION_ACTION],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: setCompRegion.';

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-mixed' });

        expect(result).toEqual({ status: 'failed', reason: expectedReason });
        expect(executeSetTrackGain).not.toHaveBeenCalled();
        expect(executeSetCompRegion).not.toHaveBeenCalled();
    });

    it('deduplicates multiple retired actions in a plural refusal reason', async () => {
        setupCompiledProposal({
            id: 'confirm-plural',
            declaredActions: [SET_COMP_REGION_ACTION, REMOVE_COMP_REGION_ACTION, SET_COMP_REGION_ACTION],
        });
        const expectedReason =
            'This proposal contains actions the AI agent can no longer propose or execute: setCompRegion, removeCompRegion.';

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-plural' });

        expect(result).toEqual({ status: 'failed', reason: expectedReason });
        expect(executeSetCompRegion).not.toHaveBeenCalled();
        expect(executeRemoveCompRegion).not.toHaveBeenCalled();
    });

    it('refuses a compiled proposal whose actions list is valid but whose serialized commandBatch contains a retired operation', async () => {
        setupCompiledProposal({
            id: 'confirm-compiled-mismatch',
            declaredActions: [SET_GAIN_ACTION],
            batchActions: [SET_COMP_REGION_ACTION],
            actionLabels: ['Set Verse gain'],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: setCompRegion.';

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-compiled-mismatch' });

        expect(result).toEqual({ status: 'failed', reason: expectedReason });
        expect(executeSetTrackGain).not.toHaveBeenCalled();
        expect(executeSetCompRegion).not.toHaveBeenCalled();
    });

    it('fails closed at schema validation when actions say setTrackGain but a raw serialized commandBatch holds bounceSelection', async () => {
        setupRawPreRetirementProposal({
            id: 'confirm-raw-mismatch',
            declaredActions: [SET_GAIN_ACTION],
            batchActions: [BOUNCE_ACTION],
            actionLabels: ['Set Verse gain'],
        });

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-raw-mismatch' });

        expect(result).toEqual({ status: 'failed', reason: 'Command batch commands are malformed' });
        expect(executeSetTrackGain).not.toHaveBeenCalled();
        expect(executeBounceSelection).not.toHaveBeenCalled();
    });

    it('reports retired actions as mismatched and unconfirmable in getAgentApprovalView', () => {
        setupCompiledProposal({
            id: 'view-retired',
            declaredActions: [SET_COMP_REGION_ACTION],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: setCompRegion.';

        const view = getAgentApprovalView({ confirmationId: 'view-retired' });

        expect(view).not.toBeNull();
        expect(view?.canConfirm).toBe(false);
        expect(view?.freshness).toMatchObject({ status: 'mismatched', reason: expectedReason });
        expect(view?.rePreview).toEqual({ available: false, reason: expectedReason });
    });

    it('reports retired declared actions as unconfirmable and non-repreviewable in getAgentApprovalView beside a valid commandBatch', () => {
        setupCompiledProposal({
            id: 'view-retired-declared-actions',
            declaredActions: [BOUNCE_ACTION],
            batchActions: [SET_GAIN_ACTION],
            actionLabels: ['Set Verse gain'],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: bounceSelection.';

        const view = getAgentApprovalView({ confirmationId: 'view-retired-declared-actions' });

        expect(view).not.toBeNull();
        expect(view?.canConfirm).toBe(false);
        expect(view?.freshness).toMatchObject({ status: 'mismatched', reason: expectedReason });
        expect(view?.rePreview).toEqual({ available: false, reason: expectedReason });
    });

    it('rejects a prototype-key action type in stored proposal actions without throwing', async () => {
        const prototypeKeyAction = { type: 'toString', payload: {} } as unknown as AppAction;
        setupCompiledProposal({
            id: 'confirm-prototype-key',
            declaredActions: [prototypeKeyAction],
            batchActions: [SET_GAIN_ACTION],
            actionLabels: ['Prototype key'],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: toString.';

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-prototype-key' });

        expect(result).toEqual({ status: 'failed', reason: expectedReason });
        expect(executeSetTrackGain).not.toHaveBeenCalled();
    });

    it('rejects reproposePendingChatActions when a compiled commandBatch holds setCompRegion even if actions are valid', async () => {
        setupCompiledProposal({
            id: 'repropose-retired-compiled',
            declaredActions: [SET_GAIN_ACTION],
            batchActions: [SET_COMP_REGION_ACTION],
            actionLabels: ['Set Verse gain'],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: setCompRegion.';

        const result = await reproposePendingChatActions({ confirmationId: 'repropose-retired-compiled' });

        expect(result).toEqual({ status: 'rejected', reason: expectedReason });
    });

    it('rejects reproposePendingChatActions with the retired-action reason when actions list bounceSelection', async () => {
        const validBatch = setupCompiledProposal({
            id: 'repropose-seed',
            declaredActions: [SET_GAIN_ACTION],
        });
        const metricGoalState = validBatch.agentApproval.metricGoalState ?? undefined;
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        setupRawPreRetirementProposal({
            id: 'repropose-retired-raw',
            declaredActions: [BOUNCE_ACTION],
            metricGoalState,
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: bounceSelection.';

        const result = await reproposePendingChatActions({ confirmationId: 'repropose-retired-raw' });

        expect(result).toEqual({ status: 'rejected', reason: expectedReason });
    });

    it('returns non-stale invalid from validateAgentRiskApproval even when the revision is stale', () => {
        const { agentApproval, commandBatch } = setupCompiledProposal({
            id: 'validate-retired-stale',
            declaredActions: [SET_COMP_REGION_ACTION],
        });
        const expectedReason =
            'This proposal contains an action the AI agent can no longer propose or execute: setCompRegion.';

        const validation = validateAgentRiskApproval({
            approval: agentApproval,
            commandBatch,
            currentRevision: 'some-other-revision',
        });

        expect(validation).toEqual({ status: 'invalid', reason: expectedReason, stale: false });
    });

    it('reconciles a proposal with a prior verified batch receipt instead of refusing it as retired', async () => {
        const { batchId, commandBatch } = setupCompiledProposal({
            id: 'confirm-retired-committed',
            declaredActions: [REMOVE_COMP_REGION_ACTION],
        });
        const preRetirementApprovalBinding = issueCommandApprovalBinding({
            authority: commandBatch.authority,
            serialized: commandBatch.serialized,
            validate: () => ({ status: 'valid' }),
        });
        const seedResult = await executeVersionedCommandBatchEnvelope({
            authority: commandBatch.authority,
            approvalBinding: preRetirementApprovalBinding,
            serialized: commandBatch.serialized,
            options: {
                groupId: batchId,
                groupLabel: 'Apply stored proposal',
                source: 'prompt',
            },
        });
        expect(seedResult).toMatchObject({ status: 'committed' });
        executeRemoveCompRegion.mockClear();

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-retired-committed' });

        expect(result).toEqual({ status: 'executed' });
        expect(executeRemoveCompRegion).not.toHaveBeenCalled();
    });

    it('refuses withheld actions in each pending approval source', () => {
        visibility.forceWithheld = true;
        const action = { type: 'setYeastProcessorBypass' };
        const reason = 'This proposal contains actions currently withheld from AI proposals: setYeastProcessorBypass.';
        expect(readRetiredRuntimeActionRefusal({ actions: [action] })).toBe(reason);
        expect(readRetiredRuntimeActionRefusal({ approvalActions: [action] })).toBe(reason);
        expect(readRetiredRuntimeActionRefusal({ operationTypes: [action.type] })).toBe(reason);
        expect(readRetiredRuntimeActionRefusal({ operationTypes: ['setTrackGain'] })).toBeNull();
        expect(readRetiredRuntimeActionRefusal({ operationTypes: ['setProductionBrief'] })).toBeNull();
    });

    it('refuses an old pending card containing a withheld action before handler or undo history', async () => {
        visibility.forceWithheld = true;
        const action = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'yeast-1', bypassed: true, expectedBypassed: false },
        } as const;
        const executeYeast = vi.fn();
        registerHandlerMap({
            setYeastProcessorBypass: {
                execute: executeYeast,
                describe: () => ({ label: 'Bypass', inverseAction: null }),
                undoable: true,
            },
        });
        setupCompiledProposal({ id: 'confirm-withheld', declaredActions: [action] });
        const history = structuredClone(undoHistoryStore.value);
        const result = await confirmPendingChatActions({ confirmationId: 'confirm-withheld' });
        expect(result).toEqual({
            status: 'failed',
            reason: 'This proposal contains actions currently withheld from AI proposals: setYeastProcessorBypass.',
        });
        expect(executeYeast).not.toHaveBeenCalled();
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('refuses a withheld operation in the batch even when declared actions are allowed', async () => {
        visibility.forceWithheld = true;
        const action = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'yeast-1', bypassed: true, expectedBypassed: false },
        } as const;
        setupCompiledProposal({
            id: 'confirm-withheld-batch',
            declaredActions: [SET_GAIN_ACTION],
            batchActions: [action],
        });
        const history = structuredClone(undoHistoryStore.value);
        const result = await confirmPendingChatActions({ confirmationId: 'confirm-withheld-batch' });
        expect(result).toEqual({
            status: 'failed',
            reason: 'This proposal contains actions currently withheld from AI proposals: setYeastProcessorBypass.',
        });
        expect(executeSetTrackGain).not.toHaveBeenCalled();
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each(['current', 'approved', 'serialized'] as const)(
        'refuses a fresh stored Yeast action missing its device in %s',
        async (location) => {
            const missing = {
                type: 'setYeastProcessorBypass',
                payload: { processorId: 'processor', bypassed: true, expectedBypassed: false },
            } as const;
            const bound = {
                type: 'setYeastProcessorBypass',
                payload: {
                    processorId: 'processor',
                    bypassed: true,
                    expectedBypassed: false,
                    deviceId: 'device-yeast',
                },
            } as const;
            const executeYeast = vi.fn();
            registerHandlerMap({
                setYeastProcessorBypass: {
                    execute: executeYeast,
                    describe: () => ({ label: 'Bypass', inverseAction: null }),
                    undoable: true,
                },
            });
            const id = `missing-device-${location}`;
            setupCompiledProposal({
                id,
                declaredActions: [bound],
                batchActions: [location === 'serialized' ? missing : bound],
            });
            if (location !== 'serialized') {
                const state = pendingActionConfirmationStore.value;
                if (!state) {
                    throw new Error('Expected confirmation store');
                }
                pendingActionConfirmationStore.set({
                    confirmations: state.confirmations.map((entry) => {
                        if (entry.id !== id) {
                            return entry;
                        }
                        if (location === 'current') {
                            return { ...entry, actions: [missing] };
                        }
                        return { ...entry, approvalSnapshot: { ...entry.approvalSnapshot, actions: [missing] } };
                    }),
                });
            }
            const history = structuredClone(undoHistoryStore.value);
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
                status: 'failed',
                reason: 'This proposal contains a Yeast action without an explicit device ID.',
            });
            expect(executeYeast).not.toHaveBeenCalled();
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it('confirms and undoes a matching real Yeast bypass on the nonselected rack', async () => {
        await seedRealYeastPair();
        const beforeA = structuredClone(readYeastDeviceControls('device-a'));
        const beforeB = structuredClone(readYeastDeviceControls('device-b'));
        const action = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-b' },
        } as const;
        setupCompiledProposal({ id: 'confirm-bound-yeast', declaredActions: [action] });
        expect(await confirmPendingChatActions({ confirmationId: 'confirm-bound-yeast' })).toEqual({
            status: 'executed',
        });
        expect(readYeastDeviceControls('device-a')).toEqual(beforeA);
        expect(readYeastDeviceControls('device-b')?.processors[0]?.bypassed).toBe(true);
        expect(trackStore.value?.selectedTrackId).toBe('track-a');
        await undo();
        expect(readYeastDeviceControls('device-a')).toEqual(beforeA);
        expect(readYeastDeviceControls('device-b')).toEqual(beforeB);
    });

    it('refuses a risk-bound same-target arp command with different approved steps', async () => {
        await seedRealYeastPair();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const expectedSteps = beforeB?.processors[0]?.arpSteps;
        if (!expectedSteps) {
            throw new Error('Expected prior arp pattern');
        }
        const history = structuredClone(undoHistoryStore.value);
        const step = {
            active: true,
            stepType: 'note',
            noteSelector: { type: 'next' },
            velocity: 73,
            velocityOverride: true,
            gateMul: 1,
            octaveOffset: 0,
            semitoneOffset: 0,
            probability: 1,
            ratchet: 1,
        } as const;
        const action = {
            type: 'setYeastArpPattern',
            payload: { deviceId: 'device-b', processorId: 'same-id', steps: [step], expectedSteps },
        } as const;
        const other = { ...action, payload: { ...action.payload, steps: [{ ...step, velocity: 91 }] } };
        setupCompiledProposal({
            id: 'confirm-effect-mismatch',
            declaredActions: [action],
            batchActions: [other],
            compileWithOwner: true,
        });
        const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        try {
            expect(await confirmPendingChatActions({ confirmationId: 'confirm-effect-mismatch' })).toEqual({
                status: 'failed',
                reason: 'The executable Yeast command does not match the approved target.',
            });
            expect(reserve).not.toHaveBeenCalled();
            expect(claim).not.toHaveBeenCalled();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        } finally {
            reserve.mockRestore();
            claim.mockRestore();
        }
    });

    it.each(['bypass', 'reorder', 'add', 'remove'] as const)(
        'refuses a different same-target %s payload before any claim or write',
        async (kind) => {
            await seedRealYeastPair();
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId: 'device-b', processorId: 'second-id', type: 'scale', name: 'Scale' },
            });
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const snapshot = beforeB?.processors[0]?.snapshot;
            if (!snapshot) {
                throw new Error('Expected processor snapshot');
            }
            const history = structuredClone(undoHistoryStore.value);
            const id = `yeast-processor-${crypto.randomUUID()}`;
            const cases: Record<typeof kind, readonly [AppAction, AppAction]> = {
                bypass: [
                    {
                        type: 'setYeastProcessorBypass',
                        payload: {
                            deviceId: 'device-b',
                            processorId: 'same-id',
                            bypassed: true,
                            expectedBypassed: false,
                        },
                    },
                    {
                        type: 'setYeastProcessorBypass',
                        payload: {
                            deviceId: 'device-b',
                            processorId: 'same-id',
                            bypassed: false,
                            expectedBypassed: false,
                        },
                    },
                ],
                reorder: [
                    {
                        type: 'reorderYeastProcessor',
                        payload: {
                            deviceId: 'device-b',
                            processorId: 'same-id',
                            toIndex: 1,
                            expectedOrder: ['same-id', 'second-id'],
                        },
                    },
                    {
                        type: 'reorderYeastProcessor',
                        payload: {
                            deviceId: 'device-b',
                            processorId: 'same-id',
                            toIndex: 0,
                            expectedOrder: ['same-id', 'second-id'],
                        },
                    },
                ],
                add: [
                    {
                        type: 'addYeastProcessor',
                        payload: { deviceId: 'device-b', processorId: id, type: 'chord', name: 'Chord' },
                    },
                    {
                        type: 'addYeastProcessor',
                        payload: { deviceId: 'device-b', processorId: id, type: 'scale', name: 'Scale' },
                    },
                ],
                remove: [
                    {
                        type: 'removeYeastProcessor',
                        payload: {
                            deviceId: 'device-b',
                            processorId: 'same-id',
                            expectedProcessor: snapshot,
                            expectedIndex: 0,
                        },
                    },
                    {
                        type: 'removeYeastProcessor',
                        payload: {
                            deviceId: 'device-b',
                            processorId: 'same-id',
                            expectedProcessor: snapshot,
                            expectedIndex: 1,
                        },
                    },
                ],
            };
            const [action, other] = cases[kind];
            const confirmationId = `effect-${kind}`;
            setupCompiledProposal({
                id: confirmationId,
                declaredActions: [action],
                batchActions: [other],
                compileWithOwner: true,
            });
            const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
            const claim = vi.spyOn(agentRunWorkLease, 'claim');
            try {
                expect(await confirmPendingChatActions({ confirmationId })).toEqual({
                    status: 'failed',
                    reason: 'The executable Yeast command does not match the approved target.',
                });
                expect(reserve).not.toHaveBeenCalled();
                expect(claim).not.toHaveBeenCalled();
                expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
                expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
                expect(undoHistoryStore.value).toEqual(history);
            } finally {
                reserve.mockRestore();
                claim.mockRestore();
            }
        }
    );

    it('refuses a risk-bound serialized Yeast command addressing a different live rack', async () => {
        await seedRealYeastPair();
        const beforeA = structuredClone(readYeastDeviceControls('device-a'));
        const beforeB = structuredClone(readYeastDeviceControls('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const actionA = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-a' },
        } as const;
        const actionB = {
            type: 'setYeastProcessorBypass',
            payload: { ...actionA.payload, deviceId: 'device-b' },
        } as const;
        setupCompiledProposal({ id: 'confirm-rack-mismatch', declaredActions: [actionA], batchActions: [actionB] });
        const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        try {
            const result = await confirmPendingChatActions({ confirmationId: 'confirm-rack-mismatch' });
            expect(result).toEqual({
                status: 'failed',
                reason: 'The executable Yeast command does not match the approved target.',
            });
            expect(reserve).not.toHaveBeenCalled();
            expect(claim).not.toHaveBeenCalled();
            expect(readYeastDeviceControls('device-a')).toEqual(beforeA);
            expect(readYeastDeviceControls('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        } finally {
            reserve.mockRestore();
            claim.mockRestore();
        }
    });

    it('retains exact app-owned Yeast target IDs through normal prompt compilation', async () => {
        await seedRealYeastPair();
        const actions = [
            {
                type: 'addYeastProcessor',
                payload: {
                    deviceId: 'device-b',
                    processorId: `yeast-processor-${crypto.randomUUID()}`,
                    type: 'chord',
                    name: 'Chord',
                },
            },
            {
                type: 'setYeastProcessorBypass',
                payload: { deviceId: 'device-b', processorId: 'same-id', bypassed: true, expectedBypassed: false },
            },
            {
                type: 'reorderYeastProcessor',
                payload: { deviceId: 'device-b', processorId: 'same-id', toIndex: 0, expectedOrder: ['same-id'] },
            },
        ] satisfies AppAction[];
        for (const action of actions) {
            const [serialized] = compilePendingActionCommandEnvelopes({
                actions: [action],
                actionLabels: [action.type],
                group: { groupId: 'compiled-target', groupLabel: 'Compiled target' },
                projectRevision: captureProjectRevision(),
            });
            if (!serialized) {
                throw new Error('Expected compiled command');
            }
            const parsed = parseVersionedCommandEnvelope(serialized);
            expect(parsed.status).toBe('valid');
            if (parsed.status !== 'valid') {
                throw new Error(parsed.reason);
            }
            expect(parsed.envelope.operation).toBe(action.type);
            expect(parsed.envelope.arguments.deviceId).toBe(action.payload.deviceId);
            expect(parsed.envelope.arguments.processorId).toBe(action.payload.processorId);
        }
    });

    it('refuses a risk-bound serialized command naming a different processor on the same rack', async () => {
        await seedRealYeastPair();
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { deviceId: 'device-b', processorId: 'other-id', type: 'arpeggiator', name: 'Other' },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastDeviceControls('device-a'));
        const beforeB = structuredClone(readYeastDeviceControls('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const action = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-b' },
        } as const;
        const other = {
            type: 'setYeastProcessorBypass',
            payload: { ...action.payload, processorId: 'other-id' },
        } as const;
        setupCompiledProposal({ id: 'confirm-processor-mismatch', declaredActions: [action], batchActions: [other] });
        expect(await confirmPendingChatActions({ confirmationId: 'confirm-processor-mismatch' })).toEqual({
            status: 'failed',
            reason: 'The executable Yeast command does not match the approved target.',
        });
        expect(readYeastDeviceControls('device-a')).toEqual(beforeA);
        expect(readYeastDeviceControls('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('refuses a matched Yeast action on a protected owner track', async () => {
        await seedRealYeastPair();
        const beforeA = structuredClone(readYeastDeviceControls('device-a'));
        const beforeB = structuredClone(readYeastDeviceControls('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const action = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-b' },
        } as const;
        const id = 'confirm-protected-yeast';
        setupCompiledProposal({ id, declaredActions: [action] });
        const state = pendingActionConfirmationStore.value;
        if (!state) {
            throw new Error('Expected confirmation store');
        }
        const protectedUnchanged = [{ id: 'track-b', name: 'b' }];
        pendingActionConfirmationStore.set({
            confirmations: state.confirmations.map((entry) => {
                if (entry.id !== id) {
                    return entry;
                }
                return {
                    ...entry,
                    protectedUnchanged,
                    approvalSnapshot: { ...entry.approvalSnapshot, protectedUnchanged },
                };
            }),
        });
        expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
            status: 'failed',
            reason: 'The executable action batch targets protected IDs: track-b.',
        });
        expect(readYeastDeviceControls('device-a')).toEqual(beforeA);
        expect(readYeastDeviceControls('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each(['missing', 'wrong-kind', 'frozen', 'duplicate-owner'] as const)(
        'refuses a matching Yeast action whose owner is %s',
        async (kind) => {
            await seedRealYeastPair();
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => {
                    if (kind === 'duplicate-owner' && track.id === 'track-a') {
                        return {
                            ...track,
                            devices: [
                                ...track.devices,
                                {
                                    id: 'device-b',
                                    name: 'Duplicate',
                                    type: 'yeast' as const,
                                    bypassed: false,
                                    parameterValues: {},
                                },
                            ],
                        };
                    }
                    if (track.id !== 'track-b' || kind === 'duplicate-owner') {
                        return track;
                    }
                    if (kind === 'frozen') {
                        return { ...track, frozen: true };
                    }
                    return {
                        ...track,
                        devices: track.devices.map((device) => {
                            if (kind === 'missing') {
                                return { ...device, id: 'replacement-device' };
                            }
                            return { ...device, type: 'builtin-compressor' as const };
                        }),
                    };
                }),
            });
            flushAutomergeStorageWrites();
            const history = structuredClone(undoHistoryStore.value);
            const action = {
                type: 'setYeastProcessorBypass',
                payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-b' },
            } as const;
            const id = `confirm-owner-${kind}`;
            setupCompiledProposal({ id, declaredActions: [action] });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
                status: 'failed',
                reason: 'The approved Yeast rack is unavailable or frozen.',
            });
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it('refuses a serialized Yeast command paired with a different approved operation', async () => {
        await seedRealYeastPair();
        const before = structuredClone(readYeastDeviceControls('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const action = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-b' },
        } as const;
        setupCompiledProposal({
            id: 'confirm-operation-mismatch',
            declaredActions: [SET_GAIN_ACTION],
            batchActions: [action],
        });
        expect(await confirmPendingChatActions({ confirmationId: 'confirm-operation-mismatch' })).toEqual({
            status: 'failed',
            reason: 'The executable Yeast command does not match the approved target.',
        });
        expect(readYeastDeviceControls('device-b')).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('settles a previously verified Yeast receipt without replaying a now-mismatched action', async () => {
        await seedRealYeastPair();
        const actionB = {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'same-id', bypassed: true, expectedBypassed: false, deviceId: 'device-b' },
        } as const;
        const actionA = {
            type: 'setYeastProcessorBypass',
            payload: { ...actionB.payload, deviceId: 'device-a' },
        } as const;
        const id = 'confirm-yeast-verified-receipt';
        const { batchId, commandBatch } = setupCompiledProposal({ id, declaredActions: [actionB] });
        const approvalBinding = issueCommandApprovalBinding({
            authority: commandBatch.authority,
            serialized: commandBatch.serialized,
            validate: () => ({ status: 'valid' }),
        });
        const execution = await executeVersionedCommandBatchEnvelope({
            authority: commandBatch.authority,
            approvalBinding,
            serialized: commandBatch.serialized,
            options: { groupId: batchId, groupLabel: 'Apply stored proposal', source: 'prompt' },
        });
        expect(execution).toMatchObject({ status: 'committed' });
        const beforeA = structuredClone(readYeastDeviceControls('device-a'));
        const beforeB = structuredClone(readYeastDeviceControls('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const state = pendingActionConfirmationStore.value;
        if (!state) {
            throw new Error('Expected confirmation store');
        }
        pendingActionConfirmationStore.set({
            confirmations: state.confirmations.map((entry) => {
                if (entry.id !== id) {
                    return entry;
                }
                return {
                    ...entry,
                    actions: [actionA],
                    approvalSnapshot: { ...entry.approvalSnapshot, actions: [actionA] },
                };
            }),
        });
        expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
        expect(readYeastDeviceControls('device-a')).toEqual(beforeA);
        expect(readYeastDeviceControls('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each([
        {
            processorType: 'transposer',
            paramId: 'semitones',
            value: 1.25,
            expectedStatus: 'rejected',
            presetFirst: false,
        },
        { processorType: 'transposer', paramId: 'semitones', value: 1, expectedStatus: 'grounded', presetFirst: false },
        { processorType: 'chord', paramId: 'strum_ms', value: 1.25, expectedStatus: 'grounded', presetFirst: false },
        {
            processorType: 'humanizer',
            paramId: 'timing_sigma_ms',
            value: 7,
            expectedStatus: 'rejected',
            presetFirst: false,
        },
        {
            processorType: 'humanizer',
            paramId: 'timing_sigma_ms',
            value: 7,
            expectedStatus: 'grounded',
            presetFirst: true,
        },
    ] as const)(
        'checks structured scalar admission for $processorType.$paramId',
        async ({ processorType, paramId, value, expectedStatus, presetFirst }) => {
            projectStore.set(structuredClone(defaultProjectStoreState));
            await seedRealYeastPair(processorType);
            if (processorType === 'humanizer') {
                if (!presetFirst) {
                    await executeAppAction({
                        type: 'setYeastProcessorParam',
                        payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'timing_sigma_ms', value: 5 },
                    });
                }
                await executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'preset', value: 1 },
                });
            }
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const context = getProjectContext();
            const revision = captureProjectRevision();
            const plan = {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: 'Edit the named rack',
                constraints: [],
                scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            };
            const compiled = compileArbitraryCommandList({
                calls: [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan,
                            list: {
                                schemaVersion: 1,
                                items: [
                                    {
                                        id: 'edit',
                                        name: 'setYeastProcessorParam',
                                        arguments: { processorId: 'same-id', paramId, value },
                                        selector: {
                                            targetArgument: 'deviceId',
                                            entity: 'device',
                                            where: { trackId: 'track-b', type: 'yeast' },
                                            quantity: { unit: 'targets', exactly: 1 },
                                        },
                                    },
                                ],
                            },
                        },
                    },
                ],
                context,
                revision,
            });
            if (compiled.status !== 'accepted' || !compiled.compilerEvidence) {
                throw new Error(`Expected structured compile: ${JSON.stringify(compiled)}`);
            }
            const grounded = groundCompiledCommandBatch({
                prompt: 'Edit the named rack',
                toolCalls: compiled.compilerEvidence.commands,
                context,
                projectRevision: revision,
                workflowCapabilityId: undefined,
                compilerEvidence: compiled.compilerEvidence,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
            });
            let execution: Awaited<ReturnType<typeof confirmPendingChatActions>> | null = null;
            let savedValue: number | undefined;
            if (grounded.status === 'grounded') {
                setupCompiledProposal({
                    id: `worker-red-${processorType}`,
                    declaredActions: grounded.actions,
                    compileWithOwner: true,
                });
                execution = await confirmPendingChatActions({ confirmationId: `worker-red-${processorType}` });
                savedValue = readYeastCommandGrounding('device-b')?.processors[0]?.snapshot.params?.[paramId];
            }
            expect(grounded.status).toBe(expectedStatus);
            expect(execution).toEqual(expectedStatus === 'grounded' ? { status: 'executed' } : null);
            expect(savedValue).toBe(expectedStatus === 'grounded' ? value : undefined);
        }
    );

    it.each([
        { edited: 'timing_sigma_ms', before: 5, after: 7, peer: 'preset', peerValue: 1, grouped: false },
        { edited: 'preset', before: 1, after: 2, peer: 'vel_sigma', peerValue: 9, grouped: false },
        { edited: 'timing_sigma_ms', before: 5, after: 7, peer: 'preset', peerValue: 1, grouped: true },
    ] as const)(
        'replays $edited history after an independent $peer change (grouped: $grouped)',
        async ({ edited, before, after, peer, peerValue, grouped }) => {
            await seedRealYeastPair('humanizer');
            await executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: 'device-b', processorId: 'same-id', paramId: edited, value: before },
            });
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const action = {
                type: 'setYeastProcessorParam',
                payload: {
                    deviceId: 'device-b',
                    processorId: 'same-id',
                    paramId: edited,
                    value: after,
                    expectedValuePresent: true,
                    expectedValue: before,
                },
            } as const;
            const id = `humanizer-replay-${edited}`;
            const bypass = {
                type: 'setYeastProcessorBypass',
                payload: { deviceId: 'device-b', processorId: 'same-id', bypassed: true, expectedBypassed: false },
            } as const;
            setupCompiledProposal({
                id,
                declaredActions: grouped ? [action, bypass] : [action],
                compileWithOwner: true,
            });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
            const history = structuredClone(undoHistoryStore.value);
            expect(history?.past).toHaveLength(grouped ? 2 : 1);
            await executeAppAction(
                {
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId: peer, value: peerValue },
                },
                { skipUndo: true, skipMacroRecording: true }
            );
            expect(undoHistoryStore.value).toEqual(history);
            const entries = () =>
                Object.entries(readYeastCommandGrounding('device-b')?.processors[0]?.snapshot.params ?? {});
            expect(entries()).toEqual([
                [edited, after],
                [peer, peerValue],
            ]);
            expect((await undo()).headConsumed).toBe(true);
            expect(entries()).toEqual([
                [edited, before],
                [peer, peerValue],
            ]);
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(undoHistoryStore.value?.future).toHaveLength(grouped ? 2 : 1);
            await redo();
            expect(entries()).toEqual([
                [edited, after],
                [peer, peerValue],
            ]);
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(undoHistoryStore.value?.past).toHaveLength(grouped ? 2 : 1);
        }
    );

    it('keeps guarded Humanizer history on a same-key conflict', async () => {
        await seedRealYeastPair('humanizer');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'timing_sigma_ms', value: 5 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const action = {
            type: 'setYeastProcessorParam',
            payload: {
                deviceId: 'device-b',
                processorId: 'same-id',
                paramId: 'timing_sigma_ms',
                value: 7,
                expectedValuePresent: true,
                expectedValue: 5,
            },
        } as const;
        setupCompiledProposal({ id: 'humanizer-same-key', declaredActions: [action], compileWithOwner: true });
        expect(await confirmPendingChatActions({ confirmationId: 'humanizer-same-key' })).toEqual({
            status: 'executed',
        });
        await executeAppAction(
            {
                type: 'setYeastProcessorParam',
                payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'timing_sigma_ms', value: 9 },
            },
            { skipUndo: true, skipMacroRecording: true }
        );
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        expect((await undo()).headConsumed).toBe(false);
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each([
        { edited: 'timing_sigma_ms', value: 7, peer: 'preset', peerValue: 1 },
        { edited: 'preset', value: 1, peer: 'timing_sigma_ms', peerValue: 7 },
    ] as const)(
        'holds Undo when removing $edited would lose its order with a later $peer',
        async ({ edited, value, peer, peerValue }) => {
            await seedRealYeastPair('humanizer');
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const action = {
                type: 'setYeastProcessorParam',
                payload: {
                    deviceId: 'device-b',
                    processorId: 'same-id',
                    paramId: edited,
                    value,
                    expectedValuePresent: false,
                },
            } as const;
            const id = `humanizer-absent-${edited}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
            const history = structuredClone(undoHistoryStore.value);
            await executeAppAction(
                {
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId: peer, value: peerValue },
                },
                { skipUndo: true, skipMacroRecording: true }
            );
            expect(undoHistoryStore.value).toEqual(history);
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const entries = () =>
                Object.entries(readYeastCommandGrounding('device-b')?.processors[0]?.snapshot.params ?? {});
            expect(entries()).toEqual([
                [edited, value],
                [peer, peerValue],
            ]);
            expect((await undo()).headConsumed).toBe(false);
            expect(entries()).toEqual([
                [edited, value],
                [peer, peerValue],
            ]);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it('replays an absent Humanizer scalar safely when the preset was first', async () => {
        await seedRealYeastPair('humanizer');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'preset', value: 1 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const action = {
            type: 'setYeastProcessorParam',
            payload: {
                deviceId: 'device-b',
                processorId: 'same-id',
                paramId: 'timing_sigma_ms',
                value: 7,
                expectedValuePresent: false,
            },
        } as const;
        setupCompiledProposal({ id: 'humanizer-preset-first', declaredActions: [action], compileWithOwner: true });
        expect(await confirmPendingChatActions({ confirmationId: 'humanizer-preset-first' })).toEqual({
            status: 'executed',
        });
        const entries = () =>
            Object.entries(readYeastCommandGrounding('device-b')?.processors[0]?.snapshot.params ?? {});
        expect(entries()).toEqual([
            ['preset', 1],
            ['timing_sigma_ms', 7],
        ]);
        expect((await undo()).headConsumed).toBe(true);
        expect(entries()).toEqual([['preset', 1]]);
        await redo();
        expect(entries()).toEqual([
            ['preset', 1],
            ['timing_sigma_ms', 7],
        ]);
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
    });

    it('rejects a same-revision removal with opposite Humanizer precedence', async () => {
        await seedRealYeastPair('humanizer');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'preset', value: 1 },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'timing_sigma_ms', value: 3 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const snapshot = beforeB?.processors[0]?.snapshot;
        if (!snapshot) {
            throw new Error('Expected processor');
        }
        const entries = () =>
            Object.entries(readYeastCommandGrounding('device-b')?.processors[0]?.snapshot.params ?? {});
        const expectedOrder = [
            ['preset', 1],
            ['timing_sigma_ms', 3],
        ];
        expect(entries()).toEqual(expectedOrder);
        const result = await executeAppActionBatch(
            [
                {
                    type: 'removeYeastProcessor',
                    payload: {
                        deviceId: 'device-b',
                        processorId: 'same-id',
                        expectedIndex: 0,
                        expectedProcessor: { ...snapshot, params: { timing_sigma_ms: 3, preset: 1 } },
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true }
        );
        expect(result.status).not.toBe('committed');
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(entries()).toEqual(expectedOrder);
        const match = await executeAppActionBatch(
            [
                {
                    type: 'removeYeastProcessor',
                    payload: {
                        deviceId: 'device-b',
                        processorId: 'same-id',
                        expectedIndex: 0,
                        expectedProcessor: snapshot,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true }
        );
        expect(match.status).toBe('committed');
        expect((await undo()).headConsumed).toBe(true);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(entries()).toEqual(expectedOrder);
        await redo();
        expect(readYeastCommandGrounding('device-b')?.processors).toEqual([]);
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
    });

    it.each([
        { writes: [], expectedSigma: 5, expectedVelocity: 8 },
        { writes: [['preset', 1]], expectedSigma: 10, expectedVelocity: 10 },
        {
            writes: [
                ['preset', 1],
                ['timing_sigma_ms', 7],
            ],
            expectedSigma: 7,
            expectedVelocity: 10,
        },
        {
            writes: [
                ['timing_sigma_ms', 7],
                ['preset', 1],
            ],
            expectedSigma: 10,
            expectedVelocity: 10,
        },
        { writes: [['vel_sigma', 4]], expectedSigma: 5, expectedVelocity: 4 },
    ] as const)(
        'reports effective Humanizer values from the actual nonselected rack: $writes',
        async ({ writes, expectedSigma, expectedVelocity }) => {
            projectStore.set(structuredClone(defaultProjectStoreState));
            await seedRealYeastPair('humanizer');
            for (const [paramId, value] of writes) {
                await executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId, value },
                });
            }
            flushAutomergeStorageWrites();
            const result = querySemanticProject({
                type: 'object',
                filters: { kind: 'yeast-processor', parentId: 'device-b' },
                page: { limit: 1 },
            });
            const rawParams = result.items[0]?.parameters;
            if (!Array.isArray(rawParams)) {
                throw new TypeError('Expected scalar controls');
            }
            const params: unknown[] = rawParams;
            const sigma = params.find(
                (parameter): parameter is Record<string, unknown> =>
                    isRecord(parameter) && parameter.id === 'timing_sigma_ms'
            );
            const velocity = params.find(
                (parameter): parameter is Record<string, unknown> => isRecord(parameter) && parameter.id === 'vel_sigma'
            );
            expect(sigma?.value).toBe(expectedSigma);
            expect(velocity?.value).toBe(expectedVelocity);
            const rawSigma = writes.find(([id]) => id === 'timing_sigma_ms')?.[1];
            const ownerSigma = readYeastDeviceControls('device-b')?.processors[0]?.parameters.find(
                (parameter) => parameter.id === 'timing_sigma_ms'
            );
            expect(ownerSigma?.value).toBe(rawSigma ?? 5);
            expect(ownerSigma?.valuePresent).toBe(rawSigma !== undefined);
            expect(sigma?.valuePresent).toBe(rawSigma !== undefined);
            expect(trackStore.value?.selectedTrackId).toBe('track-a');
        }
    );

    it('refuses a fresh confirmed removal whose approved and serialized Humanizer orders differ', async () => {
        await seedRealYeastPair('humanizer');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'timing_sigma_ms', value: 3 },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'preset', value: 1 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const snapshot = beforeB?.processors[0]?.snapshot;
        if (!snapshot) {
            throw new Error('Expected processor');
        }
        const liveAction = {
            type: 'removeYeastProcessor',
            payload: { deviceId: 'device-b', processorId: 'same-id', expectedIndex: 0, expectedProcessor: snapshot },
        } as const;
        const approvedAction = {
            ...liveAction,
            payload: {
                ...liveAction.payload,
                expectedProcessor: { ...snapshot, params: { preset: 1, timing_sigma_ms: 3 } },
            },
        };
        setupCompiledProposal({
            id: 'humanizer-order-confirm',
            declaredActions: [approvedAction],
            batchActions: [liveAction],
            compileWithOwner: true,
        });
        const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        try {
            const result = await confirmPendingChatActions({ confirmationId: 'humanizer-order-confirm' });
            expect(result.status).toBe('failed');
            expect(reserve).not.toHaveBeenCalled();
            expect(claim).not.toHaveBeenCalled();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
        } finally {
            reserve.mockRestore();
            claim.mockRestore();
        }
    });

    it.each([false, true])(
        'confirms matching Humanizer removal with equivalent independent key order: %s',
        async (reordered) => {
            await seedRealYeastPair('humanizer');
            for (const [paramId, value] of [
                ['preset', 1],
                ['timing_sigma_ms', 3],
                ['vel_sigma', 4],
            ] as const) {
                await executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId, value },
                });
            }
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const snapshot = beforeB?.processors[0]?.snapshot;
            if (!snapshot) {
                throw new Error('Expected Humanizer');
            }
            const live = {
                type: 'removeYeastProcessor',
                payload: {
                    deviceId: 'device-b',
                    processorId: 'same-id',
                    expectedIndex: 0,
                    expectedProcessor: snapshot,
                },
            } as const;
            let approved = live;
            if (reordered) {
                approved = {
                    ...live,
                    payload: {
                        ...live.payload,
                        expectedProcessor: { ...snapshot, params: { preset: 1, vel_sigma: 4, timing_sigma_ms: 3 } },
                    },
                };
            }
            const id = `humanizer-order-match-${reordered}`;
            setupCompiledProposal({ id, declaredActions: [approved], batchActions: [live], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect((await undo()).headConsumed).toBe(true);
            const restored = readYeastCommandGrounding('device-b');
            expect(restored).toEqual(beforeB);
            expect(Object.entries(restored?.processors[0]?.snapshot.params ?? {})).toEqual(
                Object.entries(snapshot.params ?? {})
            );
            await redo();
            expect(readYeastCommandGrounding('device-b')?.processors).toEqual([]);
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        }
    );

    async function prepareLiveRemovalPreimage(id: string, expectedName: string) {
        await seedRealYeastPair('humanizer');
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const snapshot = beforeB?.processors[0]?.snapshot;
        if (!snapshot) {
            throw new Error('Expected Humanizer');
        }
        const action = {
            type: 'removeYeastProcessor',
            payload: {
                deviceId: 'device-b',
                processorId: 'same-id',
                expectedIndex: 0,
                expectedProcessor: { ...snapshot, name: expectedName },
            },
        } as const;
        const { runId } = setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
        return { beforeA, beforeB, history, runId };
    }

    it('refuses a stale live removal preimage before reserving work', async () => {
        const id = 'live-removal-preimage-stale';
        const { beforeA, beforeB, history, runId } = await prepareLiveRemovalPreimage(id, 'stale-name');
        const attempts = structuredClone(agentRunLifecycle.get(runId)?.budgetAttempts);
        const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        const reconcile = vi.spyOn(agentWorkBudget, 'reconcileCommandWork');
        try {
            const result = await confirmPendingChatActions({ confirmationId: id });
            expect(result).toEqual({
                status: 'failed',
                reason: 'The approved Yeast processor is unavailable or changed.',
            });
            expect(reserve).not.toHaveBeenCalled();
            expect(claim).not.toHaveBeenCalled();
            expect(reconcile).not.toHaveBeenCalled();
            expect(agentRunLifecycle.get(runId)?.budgetAttempts).toEqual(attempts);
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        } finally {
            reserve.mockRestore();
            claim.mockRestore();
            reconcile.mockRestore();
        }
    });

    it('confirms and undoes a matching removal on the named nonselected rack', async () => {
        const id = 'live-removal-preimage-matching';
        const { beforeA, beforeB } = await prepareLiveRemovalPreimage(id, 'Processor');
        const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        try {
            const result = await confirmPendingChatActions({ confirmationId: id });
            expect(result).toEqual({ status: 'executed' });
            expect(reserve).toHaveBeenCalledOnce();
            expect(claim).toHaveBeenCalledOnce();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')?.processors).toEqual([]);
            expect((await undo()).headConsumed).toBe(true);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        } finally {
            reserve.mockRestore();
            claim.mockRestore();
        }
    });

    it('refuses a stored shadowed Humanizer scalar before reservations or writes', async () => {
        await seedRealYeastPair('humanizer');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'timing_sigma_ms', value: 5 },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'preset', value: 1 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const action = {
            type: 'setYeastProcessorParam',
            payload: {
                deviceId: 'device-b',
                processorId: 'same-id',
                paramId: 'timing_sigma_ms',
                value: 7,
                expectedValuePresent: true,
                expectedValue: 5,
            },
        } as const;
        setupCompiledProposal({ id: 'humanizer-stored-shadow', declaredActions: [action], compileWithOwner: true });
        const reserve = vi.spyOn(agentWorkBudget, 'reserveCommandWork');
        const claim = vi.spyOn(agentRunWorkLease, 'claim');
        try {
            const result = await confirmPendingChatActions({ confirmationId: 'humanizer-stored-shadow' });
            expect(result).toEqual({
                status: 'failed',
                reason: 'The approved Yeast scalar cannot take effect in the saved rack.',
            });
            expect(reserve).not.toHaveBeenCalled();
            expect(claim).not.toHaveBeenCalled();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        } finally {
            reserve.mockRestore();
            claim.mockRestore();
        }
    });

    it('refuses one structured Yeast item resolving the same processor ID in two racks', async () => {
        projectStore.set(structuredClone(defaultProjectStoreState));
        await seedRealYeastPair();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const plan = {
            semantic: { classification: 'simple', uncertainty: [] },
            objective: 'Edit one processor',
            constraints: [],
            scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
            capabilityIds: [],
            assetIds: [],
            alternatives: [],
            validationStrategy: [],
            stoppingConditions: [],
        };
        const compiled = compileArbitraryCommandList({
            context: getProjectContext(),
            revision: captureProjectRevision(),
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan,
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'edit',
                                    name: 'setYeastProcessorBypass',
                                    arguments: { processorId: 'same-id', bypassed: true },
                                    selector: {
                                        targetArgument: 'deviceId',
                                        entity: 'device',
                                        where: { type: 'yeast' },
                                        quantity: { unit: 'targets', exactly: 2 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        });
        expect(compiled).toMatchObject({
            status: 'rejected',
            reason: 'A Yeast processor command must resolve exactly one rack.',
        });
        const context = getProjectContext();
        const revision = captureProjectRevision();
        const separate = compileArbitraryCommandList({
            context,
            revision,
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan,
                        list: {
                            schemaVersion: 1,
                            items: ['a', 'b'].map((rack) => ({
                                id: `edit-${rack}`,
                                name: 'setYeastProcessorBypass',
                                arguments: { processorId: 'same-id', bypassed: true },
                                selector: {
                                    targetArgument: 'deviceId',
                                    entity: 'device',
                                    where: { trackId: `track-${rack}`, type: 'yeast' },
                                    quantity: { unit: 'targets', exactly: 1 },
                                },
                            })),
                        },
                    },
                },
            ],
        });
        if (separate.status !== 'accepted' || !separate.compilerEvidence) {
            throw new Error('Expected separately bounded rack items');
        }
        const evidence = separate.compilerEvidence;
        expect(
            bridgeLlmCommandBatch({
                context,
                calls: evidence.commands,
                compilerEvidence: evidence,
                projectRevision: revision,
            }).rejections
        ).toEqual([]);
        const [firstItem, secondItem] = evidence.items;
        const [firstSelector, secondSelector] = evidence.selectors;
        if (!firstItem || !secondItem || !firstSelector || !secondSelector) {
            throw new Error('Expected two compiler items');
        }
        const forgedEvidence = {
            ...evidence,
            items: [
                {
                    ...firstItem,
                    canonicalStableIds: [...firstItem.canonicalStableIds, ...secondItem.canonicalStableIds],
                    stableIds: [...firstItem.stableIds, ...secondItem.stableIds],
                    declaredCommandIdentities: [
                        ...firstItem.declaredCommandIdentities,
                        ...secondItem.declaredCommandIdentities,
                    ],
                    declaredCommandCount: 2,
                    commandCount: 2,
                    representativeCommandIndexes: [0, 1],
                },
            ],
            selectors: [
                {
                    ...firstSelector,
                    stableIds: [...firstSelector.stableIds, ...secondSelector.stableIds],
                    preconditions: [...firstSelector.preconditions, ...secondSelector.preconditions],
                },
            ],
        };
        expect(
            bridgeLlmCommandBatch({
                context,
                calls: forgedEvidence.commands,
                compilerEvidence: forgedEvidence,
                projectRevision: revision,
            }).rejections
        ).toEqual([expect.objectContaining({ reason: 'A Yeast processor command must resolve exactly one rack.' })]);
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each([
        { name: 'addYeastProcessor', args: { type: 'scale', name: 'Scale' }, processorType: 'arpeggiator' },
        { name: 'removeYeastProcessor', args: { processorId: 'same-id' }, processorType: 'arpeggiator' },
        { name: 'reorderYeastProcessor', args: { processorId: 'same-id', toIndex: 1 }, processorType: 'arpeggiator' },
        {
            name: 'setYeastProcessorBypass',
            args: { processorId: 'same-id', bypassed: true },
            processorType: 'arpeggiator',
        },
        {
            name: 'setYeastProcessorParam',
            args: { processorId: 'same-id', paramId: 'strum_ms', value: 42 },
            processorType: 'chord',
        },
        {
            name: 'setYeastArpPattern',
            args: {
                processorId: 'same-id',
                steps: [
                    {
                        active: true,
                        stepType: 'note',
                        noteSelector: { type: 'next' },
                        velocity: 73,
                        velocityOverride: true,
                        gateMul: 1,
                        octaveOffset: 0,
                        semitoneOffset: 0,
                        probability: 1,
                        ratchet: 1,
                    },
                ],
            },
            processorType: 'arpeggiator',
        },
    ] as const)(
        'compiles, grounds and confirms structured $name on its queried rack',
        async ({ name, args, processorType }) => {
            projectStore.set(structuredClone(defaultProjectStoreState));
            await seedRealYeastPair(processorType);
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId: 'device-b', processorId: 'second-id', type: 'scale', name: 'Scale' },
            });
            if (name === 'setYeastArpPattern') {
                await executeAppAction({
                    type: 'setYeastArpPattern',
                    payload: {
                        deviceId: 'device-b',
                        processorId: 'same-id',
                        steps: [
                            {
                                active: true,
                                stepType: 'note',
                                noteSelector: { type: 'next' },
                                velocity: 91,
                                velocityOverride: true,
                                gateMul: 1,
                                octaveOffset: 0,
                                semitoneOffset: 0,
                                probability: 1,
                                ratchet: 1,
                            },
                        ],
                    },
                });
            }
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const query = {
                type: 'object' as const,
                filters: { kind: 'yeast-processor', parentId: 'device-b' },
                page: { limit: 1 },
            };
            const first = querySemanticProject(query);
            expect(first.items).toHaveLength(1);
            expect(first.items[0]).toMatchObject({ parentId: 'device-b', processorId: 'same-id' });
            expect(first.nextCursor).toEqual(expect.any(String));
            const second = querySemanticProject({ ...query, page: { limit: 1, cursor: first.nextCursor! } });
            expect(second.items[0]).toMatchObject({ parentId: 'device-b', processorId: 'second-id' });
            const revision = captureProjectRevision();
            const context = getProjectContext();
            const plan = {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: 'Edit the named rack',
                constraints: [],
                scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            };
            const compiled = compileArbitraryCommandList({
                calls: [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan,
                            list: {
                                schemaVersion: 1,
                                items: [
                                    {
                                        id: 'edit',
                                        name,
                                        arguments: args,
                                        selector: {
                                            targetArgument: 'deviceId',
                                            entity: 'device',
                                            where: { trackId: 'track-b', type: 'yeast' },
                                            quantity: { unit: 'targets', exactly: 1 },
                                        },
                                    },
                                ],
                            },
                        },
                    },
                ],
                context,
                revision,
            });
            if (compiled.status !== 'accepted') {
                throw new Error(`Structured compilation failed: ${compiled.reason}`);
            }
            expect(compiled).toMatchObject({ status: 'accepted' });
            const grounded = groundCompiledCommandBatch({
                prompt: 'Edit the named rack',
                toolCalls: compiled.compilerEvidence?.commands ?? [],
                context,
                projectRevision: revision,
                workflowCapabilityId: undefined,
                compilerEvidence: compiled.compilerEvidence,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                providerProposal: null,
            });
            expect(grounded).toMatchObject({ status: 'grounded' });
            if (grounded.status !== 'grounded') {
                throw new Error(`Grounding failed: ${JSON.stringify(grounded)}`);
            }
            const action = grounded.actions[0];
            if (!action || action.type !== name) {
                throw new Error('Expected exact grounded action');
            }
            const description = describePendingActionConfirmation({
                actions: [action],
                context,
                prompt: 'Edit the named rack',
            });
            expect(description.actionLabels[0]).toContain('track "b"');
            expect(description.actionLabels[0]).toContain('rack "Yeast"');
            expect(description.actionLabels[0]).toContain(name === 'addYeastProcessor' ? 'Scale' : 'Processor');
            expect(description.actionLabels[0]).not.toContain('track-b');
            expect(description.actionLabels[0]).not.toContain('device-b');
            expect(description.actionLabels[0]).not.toContain('same-id');
            const expectedDetail = {
                addYeastProcessor: 'Add Yeast processor',
                removeYeastProcessor: 'Remove Yeast processor',
                reorderYeastProcessor: 'position 2',
                setYeastProcessorBypass: 'Bypass Yeast processor',
                setYeastArpPattern: '1 step',
                setYeastProcessorParam: 'strum_ms = 42',
            }[name];
            expect(description.actionLabels[0]).toContain(expectedDetail);
            let describesReenable = false;
            if (action.type === 'setYeastProcessorBypass') {
                const enabled = { ...action, payload: { ...action.payload, bypassed: false } };
                const enabledDescription = describePendingActionConfirmation({
                    actions: [enabled],
                    context,
                    prompt: 'Re-enable',
                }).actionLabels[0];
                describesReenable = enabledDescription?.includes('Re-enable Yeast processor') ?? false;
            }
            expect(describesReenable).toBe(name === 'setYeastProcessorBypass');
            const id = `structured-${name}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            const afterB = structuredClone(readYeastCommandGrounding('device-b'));
            expect(afterB).not.toEqual(beforeB);
            expect(trackStore.value?.selectedTrackId).toBe('track-a');
            let addedProcessorId: string | undefined;
            let lastAddedProcessorId: string | undefined;
            if (action.type === 'addYeastProcessor') {
                addedProcessorId = action.payload.processorId;
                lastAddedProcessorId = afterB?.processors.at(-1)?.snapshot.id;
            }
            expect(lastAddedProcessorId).toBe(addedProcessorId);
            await undo();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            await redo();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(afterB);
        }
    );

    it.each([
        { name: 'removeYeastProcessor', explicitPattern: false },
        { name: 'setYeastArpPattern', explicitPattern: false },
        { name: 'setYeastArpPattern', explicitPattern: true },
    ] as const)(
        'grounds and confirms $name on the nonselected real rack with Undo/Redo (explicit pattern: $explicitPattern)',
        async ({ name, explicitPattern }) => {
            await seedRealYeastPair();
            const step = {
                active: true,
                stepType: 'note',
                noteSelector: { type: 'next' },
                velocity: 73,
                velocityOverride: true,
                gateMul: 1,
                octaveOffset: 0,
                semitoneOffset: 0,
                probability: 1,
                ratchet: 1,
            } as const;
            if (explicitPattern) {
                await executeAppAction({
                    type: 'setYeastArpPattern',
                    payload: { deviceId: 'device-b', processorId: 'same-id', steps: [{ ...step, velocity: 91 }] },
                });
                flushAutomergeStorageWrites();
                clearUndoHistory();
            }
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const args: Record<string, unknown> = { deviceId: 'device-b', processorId: 'same-id' };
            if (name === 'setYeastArpPattern') {
                args.steps = [step];
            }
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name, arguments: args }],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== name) {
                throw new Error('Expected grounded Yeast action');
            }
            let actualPreimage: unknown;
            let expectedPreimage: unknown;
            if (action.type === 'removeYeastProcessor') {
                actualPreimage = action.payload.expectedProcessor;
                expectedPreimage = beforeB?.processors[0]?.snapshot;
            }
            if (action.type === 'setYeastArpPattern') {
                actualPreimage = action.payload.expectedSteps;
                expectedPreimage = beforeB?.processors[0]?.arpSteps;
            }
            expect(actualPreimage).toEqual(expectedPreimage);
            const id = `confirm-grounded-${name}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            const afterB = structuredClone(readYeastCommandGrounding('device-b'));
            expect(afterB).not.toEqual(beforeB);
            expect(trackStore.value?.selectedTrackId).toBe('track-a');
            await undo();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            const undoneB = readYeastCommandGrounding('device-b');
            const observedUndo: unknown[] = [];
            const expectedUndo: unknown[] = [];
            if (name === 'removeYeastProcessor') {
                observedUndo.push(undoneB);
                expectedUndo.push(beforeB);
            } else {
                const beforeProcessor = beforeB?.processors[0];
                const undoneProcessor = undoneB?.processors[0];
                if (!beforeProcessor || !undoneProcessor) {
                    throw new Error('Expected arpeggiator');
                }
                const { params: beforeParams, ...beforeIdentity } = beforeProcessor.snapshot;
                const { params: undoneParams, ...undoneIdentity } = undoneProcessor.snapshot;
                const withoutPattern = (params: Record<string, number> | undefined) =>
                    Object.fromEntries(Object.entries(params ?? {}).filter(([key]) => !key.startsWith('pattern_')));
                observedUndo.push(undoneProcessor.arpSteps, undoneIdentity, withoutPattern(undoneParams));
                expectedUndo.push(beforeProcessor.arpSteps, beforeIdentity, withoutPattern(beforeParams));
                if (explicitPattern) {
                    observedUndo.push(undoneB);
                    expectedUndo.push(beforeB);
                }
            }
            expect(observedUndo).toEqual(expectedUndo);
            await redo();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(afterB);
        }
    );

    it.each(['removeYeastProcessor', 'setYeastArpPattern'] as const)(
        'refuses stale grounded %s before a rack or history write',
        async (name) => {
            await seedRealYeastPair();
            const step = {
                active: true,
                stepType: 'note',
                noteSelector: { type: 'next' },
                velocity: 73,
                velocityOverride: true,
                gateMul: 1,
                octaveOffset: 0,
                semitoneOffset: 0,
                probability: 1,
                ratchet: 1,
            } as const;
            const args: Record<string, unknown> = { deviceId: 'device-b', processorId: 'same-id' };
            if (name === 'setYeastArpPattern') {
                args.steps = [step];
            }
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name, arguments: args }],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== name) {
                throw new Error('Expected grounded action');
            }
            if (name === 'removeYeastProcessor') {
                await executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'gate', value: 0.61 },
                });
            } else {
                await executeAppAction({
                    type: 'setYeastArpPattern',
                    payload: { deviceId: 'device-b', processorId: 'same-id', steps: [{ ...step, velocity: 99 }] },
                });
            }
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const history = structuredClone(undoHistoryStore.value);
            const id = `confirm-stale-${name}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect((await confirmPendingChatActions({ confirmationId: id })).status).not.toBe('executed');
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it.each(['removeYeastProcessor', 'setYeastArpPattern'] as const)(
        'refuses a freshly frozen grounded %s before writing',
        async (name) => {
            await seedRealYeastPair();
            const step = {
                active: true,
                stepType: 'note',
                noteSelector: { type: 'next' },
                velocity: 73,
                velocityOverride: true,
                gateMul: 1,
                octaveOffset: 0,
                semitoneOffset: 0,
                probability: 1,
                ratchet: 1,
            };
            const args: Record<string, unknown> = { deviceId: 'device-b', processorId: 'same-id' };
            if (name === 'setYeastArpPattern') {
                args.steps = [step];
            }
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name, arguments: args }],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== name) {
                throw new Error('Expected grounded action');
            }
            const tracks = trackStore.value;
            if (!tracks) {
                throw new Error('Expected tracks');
            }
            trackStore.set({
                ...tracks,
                tracks: tracks.tracks.map((track) => (track.id === 'track-b' ? { ...track, frozen: true } : track)),
            });
            flushAutomergeStorageWrites();
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const history = structuredClone(undoHistoryStore.value);
            const id = `confirm-frozen-${name}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
                status: 'failed',
                reason: 'The approved Yeast rack is unavailable or frozen.',
            });
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it.each(['removeYeastProcessor', 'setYeastArpPattern'] as const)(
        'refuses a freshly protected grounded %s before writing',
        async (name) => {
            await seedRealYeastPair();
            const step = {
                active: true,
                stepType: 'note',
                noteSelector: { type: 'next' },
                velocity: 73,
                velocityOverride: true,
                gateMul: 1,
                octaveOffset: 0,
                semitoneOffset: 0,
                probability: 1,
                ratchet: 1,
            };
            const args: Record<string, unknown> = { deviceId: 'device-b', processorId: 'same-id' };
            if (name === 'setYeastArpPattern') {
                args.steps = [step];
            }
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name, arguments: args }],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== name) {
                throw new Error('Expected grounded action');
            }
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const history = structuredClone(undoHistoryStore.value);
            const id = `confirm-protected-${name}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            const state = pendingActionConfirmationStore.value;
            if (!state) {
                throw new Error('Expected confirmation store');
            }
            const protectedUnchanged = [{ id: 'track-b', name: 'b' }];
            pendingActionConfirmationStore.set({
                confirmations: state.confirmations.map((entry) => {
                    if (entry.id !== id) {
                        return entry;
                    }
                    return {
                        ...entry,
                        protectedUnchanged,
                        approvalSnapshot: { ...entry.approvalSnapshot, protectedUnchanged },
                    };
                }),
            });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
                status: 'failed',
                reason: 'The executable action batch targets protected IDs: track-b.',
            });
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it.each([false, true])('grounds removal of a Groove processor with shared identity %s safely', async (shared) => {
        await seedRealYeastPair();
        const previousGroove = grooveTemplateStore.value ? structuredClone(grooveTemplateStore.value) : null;
        try {
            grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
            for (const deviceId of shared ? ['device-a', 'device-b'] : ['device-b']) {
                await executeAppAction({
                    type: 'addYeastProcessor',
                    payload: { deviceId, processorId: 'groove-1', type: 'groove', name: 'Groove' },
                });
            }
            expect(
                assignGrooveTemplate({
                    consumerType: 'yeast-processor',
                    consumerId: 'groove-1',
                    templateId: 'swing-light',
                    amount: 0.6,
                }).ok
            ).toBe(true);
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const assignments = structuredClone(grooveTemplateStore.value?.assignments);
            const history = structuredClone(undoHistoryStore.value);
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name: 'removeYeastProcessor', arguments: { deviceId: 'device-b', processorId: 'groove-1' } }],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== 'removeYeastProcessor') {
                throw new Error('Expected grounded removal');
            }
            expect(action.payload.expectedIndex).toBe(1);
            expect(action.payload.expectedProcessor).toEqual(beforeB?.processors[1]?.snapshot);
            const id = `confirm-groove-${String(shared)}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            const result = await confirmPendingChatActions({ confirmationId: id });
            const observedConfirmation: unknown[] = [
                readYeastCommandGrounding('device-a'),
                structuredClone(grooveTemplateStore.value?.assignments),
            ];
            const expectedConfirmation: unknown[] = [beforeA, shared ? assignments : []];
            const observedReplay: unknown[] = [];
            const expectedReplay: unknown[] = [];
            if (shared) {
                observedConfirmation.push(readYeastCommandGrounding('device-b'), undoHistoryStore.value);
                expectedConfirmation.push(beforeB, history);
            } else {
                await undo();
                observedReplay.push(
                    structuredClone(readYeastCommandGrounding('device-b')),
                    structuredClone(grooveTemplateStore.value?.assignments)
                );
                expectedReplay.push(beforeB, assignments);
                await redo();
                observedReplay.push(structuredClone(grooveTemplateStore.value?.assignments));
                expectedReplay.push([]);
            }
            const refusedResult = expect.objectContaining({ status: expect.not.stringMatching(/^executed$/u) });
            let expectedResult: unknown = { status: 'executed' };
            if (shared) {
                expectedResult = refusedResult;
            }
            expect(result).toEqual(expectedResult);
            expect(observedConfirmation).toEqual(expectedConfirmation);
            expect(observedReplay).toEqual(expectedReplay);
        } finally {
            grooveTemplateStore.set(previousGroove);
        }
    });

    it.each([false, true])(
        'grounds and confirms a scalar edit with prior explicit default %s on nonselected rack B',
        async (explicit) => {
            await seedRealYeastPair('chord');
            await executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'voicing', value: 2 },
            });
            if (explicit) {
                await executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 0 },
                });
            }
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [
                    {
                        name: 'setYeastProcessorParam',
                        arguments: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 },
                    },
                ],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== 'setYeastProcessorParam') {
                throw new Error('Expected grounded scalar');
            }
            expect(action.payload.expectedValuePresent).toBe(explicit);
            expect(Object.hasOwn(action.payload, 'expectedValue')).toBe(explicit);
            expect(action.payload.expectedValue).toBe(explicit ? 0 : undefined);
            const id = `confirm-scalar-${String(explicit)}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            const afterB = structuredClone(readYeastCommandGrounding('device-b'));
            expect(afterB?.processors[0]?.snapshot.params).toMatchObject({ voicing: 2, strum_ms: 42 });
            expect(trackStore.value?.selectedTrackId).toBe('track-a');
            await undo();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            await redo();
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(afterB);
        }
    );

    it('rejects invalid and forged provider-looking scalar calls against exact owner controls', async () => {
        await seedRealYeastPair('chord');
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const base = { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 };
        for (const args of [
            { ...base, value: -1 },
            { ...base, value: 101 },
            { ...base, value: Number.NaN },
            { ...base, value: Infinity },
            { ...base, paramId: 'voicing', value: 1.5 },
            { ...base, paramId: 'voicing', value: 4 },
            { ...base, paramId: 'not-a-control' },
            { ...base, paramId: 'pattern_len' },
            { ...base, paramId: 'amount' },
            { ...base, paramId: 'learn' },
            { ...base, deviceId: '$rack' },
            { ...base, processorId: '$processor' },
            { ...base, processorId: 'missing' },
            { ...base, expectedValuePresent: false },
            { ...base, expectedValue: 0 },
            { ...base, deleteParameter: true },
        ]) {
            const result = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name: 'setYeastProcessorParam', arguments: args }],
                projectRevision: captureProjectRevision(),
            });
            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(1);
        }
        for (const value of [0, 3]) {
            const result = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [{ name: 'setYeastProcessorParam', arguments: { ...base, paramId: 'voicing', value } }],
                projectRevision: captureProjectRevision(),
            });
            expect(result.rejections).toEqual([]);
            expect(result.actions).toHaveLength(1);
        }
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('rejects provider-looking special controls on their actual owner processor kinds', async () => {
        await seedRealYeastPair();
        for (const [processorId, type] of [
            ['groove', 'groove'],
            ['memory', 'chordMemory'],
        ] as const) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { deviceId: 'device-b', processorId, type, name: processorId },
            });
        }
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        for (const [processorId, paramId, value] of [
            ['groove', 'amount', 0.5],
            ['memory', 'learn', 1],
            ['memory', 'clear', 1],
            ['same-id', 'pattern_len', 8],
            ['same-id', 'latch', 1],
        ] as const) {
            const result = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [
                    {
                        name: 'setYeastProcessorParam',
                        arguments: { deviceId: 'device-b', processorId, paramId, value },
                    },
                ],
                projectRevision: captureProjectRevision(),
            });
            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(1);
        }
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each([false, true])(
        'refuses a stale scalar presence/value guard after grounding (initially present: %s)',
        async (present) => {
            await seedRealYeastPair('chord');
            if (present) {
                await executeAppAction({
                    type: 'setYeastProcessorParam',
                    payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 0 },
                });
            }
            flushAutomergeStorageWrites();
            const bridged = bridgeLlmCommandBatch({
                context: getProjectContext(),
                calls: [
                    {
                        name: 'setYeastProcessorParam',
                        arguments: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 },
                    },
                ],
                projectRevision: captureProjectRevision(),
            });
            expect(bridged.rejections).toEqual([]);
            const action = bridged.actions[0];
            if (!action || action.type !== 'setYeastProcessorParam') {
                throw new Error('Expected scalar');
            }
            await executeAppAction({
                type: 'setYeastProcessorParam',
                payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: present ? 10 : 0 },
            });
            flushAutomergeStorageWrites();
            clearUndoHistory();
            const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
            const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
            const history = structuredClone(undoHistoryStore.value);
            const id = `confirm-stale-scalar-${String(present)}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect((await confirmPendingChatActions({ confirmationId: id })).status).not.toBe('executed');
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );

    it('refuses scalar targets and internal guards changed only in a risk-bound serialized operation', async () => {
        await seedRealYeastPair('chord');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 0 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const bridged = bridgeLlmCommandBatch({
            context: getProjectContext(),
            calls: [
                {
                    name: 'setYeastProcessorParam',
                    arguments: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 },
                },
            ],
            projectRevision: captureProjectRevision(),
        });
        expect(bridged.rejections).toEqual([]);
        const action = bridged.actions[0];
        if (!action || action.type !== 'setYeastProcessorParam') {
            throw new Error('Expected scalar');
        }
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const changes = [
            { paramId: 'voicing' },
            { value: 43 },
            { expectedValue: 1 },
            { expectedValuePresent: false },
            { deleteParameter: true },
        ];
        for (const [index, change] of changes.entries()) {
            const forged = { ...action, payload: { ...action.payload, ...change } };
            const id = `confirm-forged-scalar-${String(index)}`;
            setupCompiledProposal({ id, declaredActions: [action], batchActions: [forged], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
                status: 'failed',
                reason: 'The executable Yeast command does not match the approved target.',
            });
            expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
            expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
            expect(undoHistoryStore.value).toEqual(history);
        }
    });

    it.each(['frozen', 'wrong-kind'] as const)('rejects scalar grounding for an owner that is %s', async (kind) => {
        await seedRealYeastPair('chord');
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => {
                if (track.id !== 'track-b') {
                    return track;
                }
                if (kind === 'frozen') {
                    return { ...track, frozen: true };
                }
                return {
                    ...track,
                    devices: track.devices.map((device) => ({ ...device, type: 'builtin-compressor' as const })),
                };
            }),
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const history = structuredClone(undoHistoryStore.value);
        const result = bridgeLlmCommandBatch({
            context: getProjectContext(),
            calls: [
                {
                    name: 'setYeastProcessorParam',
                    arguments: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 },
                },
            ],
            projectRevision: captureProjectRevision(),
        });
        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('refuses a newly protected scalar owner before any write', async () => {
        await seedRealYeastPair('chord');
        const bridged = bridgeLlmCommandBatch({
            context: getProjectContext(),
            calls: [
                {
                    name: 'setYeastProcessorParam',
                    arguments: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 },
                },
            ],
            projectRevision: captureProjectRevision(),
        });
        expect(bridged.rejections).toEqual([]);
        const action = bridged.actions[0];
        if (!action || action.type !== 'setYeastProcessorParam') {
            throw new Error('Expected scalar');
        }
        const beforeA = structuredClone(readYeastCommandGrounding('device-a'));
        const beforeB = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const id = 'confirm-protected-scalar';
        setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
        const state = pendingActionConfirmationStore.value;
        if (!state) {
            throw new Error('Expected confirmation');
        }
        const protectedUnchanged = [{ id: 'track-b', name: 'b' }];
        pendingActionConfirmationStore.set({
            confirmations: state.confirmations.map((entry) => {
                if (entry.id !== id) {
                    return entry;
                }
                return {
                    ...entry,
                    protectedUnchanged,
                    approvalSnapshot: { ...entry.approvalSnapshot, protectedUnchanged },
                };
            }),
        });
        expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
            status: 'failed',
            reason: 'The executable action batch targets protected IDs: track-b.',
        });
        expect(readYeastCommandGrounding('device-a')).toEqual(beforeA);
        expect(readYeastCommandGrounding('device-b')).toEqual(beforeB);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('confirms a scalar negative zero without rejecting JSON numeric normalization', async () => {
        await seedRealYeastPair('chord');
        const before = structuredClone(readYeastCommandGrounding('device-b'));
        const bridged = bridgeLlmCommandBatch({
            context: getProjectContext(),
            calls: [
                {
                    name: 'setYeastProcessorParam',
                    arguments: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: -0 },
                },
            ],
            projectRevision: captureProjectRevision(),
        });
        expect(bridged.rejections).toEqual([]);
        const action = bridged.actions[0];
        if (!action || action.type !== 'setYeastProcessorParam') {
            throw new Error('Expected scalar');
        }
        const id = 'confirm-negative-zero-scalar';
        setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
        expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({ status: 'executed' });
        await undo();
        expect(readYeastCommandGrounding('device-b')).toEqual(before);
    });

    it('refuses a fresh legacy-shaped or delete-bearing scalar even if its serialized action matches', async () => {
        await seedRealYeastPair('chord');
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 0 },
        });
        flushAutomergeStorageWrites();
        clearUndoHistory();
        const before = structuredClone(readYeastCommandGrounding('device-b'));
        const history = structuredClone(undoHistoryStore.value);
        const base = { deviceId: 'device-b', processorId: 'same-id', paramId: 'strum_ms', value: 42 };
        const actions = [
            { type: 'setYeastProcessorParam', payload: base },
            { type: 'setYeastProcessorParam', payload: { ...base, expectedValuePresent: true } },
            { type: 'setYeastProcessorParam', payload: { ...base, expectedValuePresent: false, expectedValue: 0 } },
            {
                type: 'setYeastProcessorParam',
                payload: { ...base, expectedValuePresent: true, expectedValue: 0, deleteParameter: true },
            },
        ] satisfies AppAction[];
        for (const [index, action] of actions.entries()) {
            const id = `confirm-unguarded-scalar-${String(index)}`;
            setupCompiledProposal({ id, declaredActions: [action], compileWithOwner: true });
            expect(await confirmPendingChatActions({ confirmationId: id })).toEqual({
                status: 'failed',
                reason: 'The executable Yeast command does not match the approved target.',
            });
            expect(readYeastCommandGrounding('device-b')).toEqual(before);
            expect(undoHistoryStore.value).toEqual(history);
        }
    });

    it('still confirms and executes a valid runtime action', async () => {
        setupCompiledProposal({
            id: 'confirm-valid',
            declaredActions: [SET_GAIN_ACTION],
        });

        const result = await confirmPendingChatActions({ confirmationId: 'confirm-valid' });

        expect(result).toEqual({ status: 'executed' });
        expect(executeSetTrackGain).toHaveBeenCalledOnce();
    });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    compileVersionedCommandBatchEnvelope,
    configureCommandBatchIdempotency,
    executeAppAction,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    projectRevisionMatchesLiveIgnoringCommandCheckpoint,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, defaultChordTrackState } from '#/modules/MIDI/stores';
import { getChordTrackHandlers } from '#/modules/MIDI/useCases';
import {
    arrangementStore,
    defaultArrangementId,
    defaultProjectStoreState,
    projectStore,
    type ProjectStoreState,
} from '#/modules/Project/stores';
import { buildProjectData } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';

import { type ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    proposePendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { beginConfirmedCommandExecution } from '../agentRequestOrchestration/beginConfirmedCommandExecution';
import { confirmationAdmission } from '../agentRequestOrchestration/resolveConfirmationAdmission';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { executePlannedActions } from '../executePlannedActions';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { getProjectContext } from '../getProjectContext';
import { issueAgentCommandApprovalBinding } from '../issueAgentCommandApprovalBinding';
import { materializeActionStateGuards } from '../materializeActionStateGuards';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { configuredLiteralMetricState } from './metricGoalWorkflowFixture';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();
registerSupportingServicePorts();

const CONFIRMATION_ID = 'confirmation-after-save';
const DEFAULT_TRACK_COLOR = '#ffffff';
const APPROVED_COLOR = '#ff5500';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createTrack(id: string, name: string): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: DEFAULT_TRACK_COLOR,
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 72,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: '',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function seedProject(): void {
    trackStore.set({
        tracks: [createTrack('track-vocals', 'Vocals'), createTrack('track-drums', 'Drums')],
        selectedTrackId: 'track-vocals',
        ghostClips: [],
    });
    arrangementStore.set({
        activeArrangementId: defaultArrangementId,
        arrangements: [
            {
                id: defaultArrangementId,
                name: 'Arrangement 1',
                tracks: { tracks: [], selectedTrackId: null },
                automation: { lanes: [] },
                midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
            },
        ],
    });
    flushAutomergeStorageWrites();
}

function currentProject(): ProjectStoreState {
    return projectStore.value ?? defaultProjectStoreState;
}

/**
 * The root writes `saveProject` performs, in its order: it publishes a fresh save timestamp, then
 * serializes through `buildProjectData`, which refreshes the active arrangement's entry from the
 * live slots. Nothing a musician edited moves.
 */
async function writeSave(): Promise<void> {
    const project = currentProject();
    projectStore.set({ ...project, updatedAt: project.updatedAt + 30_000, dirty: true });
    await buildProjectData({ includeAudioBuffers: false });
    flushAutomergeStorageWrites();
}

function activeArrangementTrackIds(): string[] {
    const root = getCrdtDoc<{
        arrangements?: { arrangements: { id: string; tracks: { tracks: { id: string }[] } }[] };
    }>('root');
    const entry = root?.arrangements?.arrangements.find((candidate) => candidate.id === defaultArrangementId);
    return entry?.tracks.tracks.map((track) => track.id) ?? [];
}

/** The vocals-color batch planned against the live project, as the planner hands it to approval. */
function planVocalsColor() {
    const context = getProjectContext();
    const projectRevision = captureProjectRevision();
    const materialized = materializeActionStateGuards(
        [{ type: 'setTrackColor', payload: { trackId: 'track-vocals', color: APPROVED_COLOR } }],
        context
    );
    if (materialized.status !== 'accepted') {
        throw new Error(materialized.reason);
    }
    const actions: ExecutableRuntimeAction[] = materialized.actions;
    const commandBatch = compileVersionedCommandBatchEnvelope({
        runId: CONFIRMATION_ID,
        batchId: CONFIRMATION_ID,
        projectId: captureProjectIdentity(),
        baseRevision: projectRevision,
        intent: 'color the vocals orange',
        commands: actions.map((action) =>
            serializeVersionedCommandEnvelope(
                migrateLegacyAppActionToVersionedCommandEnvelope({
                    action,
                    expectedEffect: 'Vocals turn orange.',
                    normalizedProjectRevision: projectRevision,
                    options: { groupId: CONFIRMATION_ID, groupLabel: 'Color vocals', source: 'prompt' },
                })
            )
        ),
    });
    const metricGoalState = configuredLiteralMetricState(commandBatch);
    return { projectRevision, actions, commandBatch, metricGoalState };
}

function proposeVocalsColor(): string {
    const { projectRevision, actions, commandBatch, metricGoalState } = planVocalsColor();
    proposePendingActionConfirmation({
        id: CONFIRMATION_ID,
        prompt: 'color the vocals orange',
        assistantMessageId: 'assistant-1',
        actions,
        actionLabels: ['Color vocals'],
        commandBatch,
        metricGoalState,
        agentApproval: compileAgentRiskApproval({ commandBatch, metricGoalState }),
        executionMode: 'atomic',
        groupId: CONFIRMATION_ID,
        groupLabel: 'Color vocals',
        projectRevision,
    });
    return projectRevision;
}

function vocalsColor(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.color;
}

function renameDrums(): void {
    const tracks = trackStore.value?.tracks ?? [];
    trackStore.set({
        tracks: tracks.map((track) => (track.id === 'track-drums' ? { ...track, name: 'Drum Bus' } : track)),
        selectedTrackId: 'track-vocals',
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

function editProjectMeta(edit: (project: ProjectStoreState) => ProjectStoreState): void {
    projectStore.set(edit(currentProject()));
    flushAutomergeStorageWrites();
}

type ProjectContentEdit = { field: string; edit: (project: ProjectStoreState) => ProjectStoreState };

const PROJECT_CONTENT_EDITS: readonly ProjectContentEdit[] = [
    { field: 'project name', edit: (project) => ({ ...project, name: 'Renamed Song' }) },
    { field: 'key', edit: (project) => ({ ...project, keyRoot: 7 }) },
    { field: 'scale', edit: (project) => ({ ...project, scaleName: 'minor' }) },
    { field: 'tuning', edit: (project) => ({ ...project, tuning: { ...project.tuning, name: 'Stretched' } }) },
    {
        field: 'production brief',
        edit: (project) => ({ ...project, productionBrief: { ...project.productionBrief, vision: 'A darker mix' } }),
    },
];

const PROJECT_CONTENT_EDIT_ROWS = PROJECT_CONTENT_EDITS.flatMap((row) => [
    { ...row, saved: false },
    { ...row, saved: true },
]);

describe('Confirm after a save', () => {
    beforeEach(() => {
        configureAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('confirm after save test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setArrangementEventBus({ emit: () => Promise.resolve() });
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        agentProjectRepairStateStore.set(null);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        projectStore.set(defaultProjectStoreState);
        chatStore.set({
            messages: [{ id: 'assistant-1', role: 'assistant', content: 'Awaiting confirmation', timestamp: 1 }],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
        seedProject();
    });

    afterEach(() => {
        resetAiWorkflowCommandPreflightFixture();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        agentProjectRepairStateStore.set(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        projectStore.set(defaultProjectStoreState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('executes the approved batch on the first Confirm after a save', async () => {
        const approvedRevision = proposeVocalsColor();

        await writeSave();

        // The save really moved root: the strict matcher sees it, and the active arrangement's entry
        // now carries the live tracks.
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(approvedRevision)).toBe(false);
        expect(activeArrangementTrackIds()).toEqual(['track-vocals', 'track-drums']);

        await expect(confirmPendingChatActions({ confirmationId: CONFIRMATION_ID })).resolves.toEqual({
            status: 'executed',
        });

        expect(vocalsColor()).toBe(APPROVED_COLOR);
        expect(getPendingActionConfirmation(CONFIRMATION_ID)?.status).toBe('executed');
    });

    it('keeps the card confirmable after a save', async () => {
        proposeVocalsColor();

        await writeSave();

        const card = getAgentApprovalView({ confirmationId: CONFIRMATION_ID });
        expect(card?.freshness.status).toBe('current');
        expect(card?.canConfirm).toBe(true);
    });

    it('marks the card stale after a track edit, saved or not', async () => {
        proposeVocalsColor();

        renameDrums();
        await writeSave();

        const card = getAgentApprovalView({ confirmationId: CONFIRMATION_ID });
        expect(card?.freshness.status).toBe('stale');
        expect(card?.canConfirm).toBe(false);
    });

    it('admits a card without a command batch after a save instead of invalidating it', async () => {
        const projectRevision = captureProjectRevision();
        proposePendingActionConfirmation({
            id: CONFIRMATION_ID,
            prompt: 'color the vocals orange',
            assistantMessageId: 'assistant-1',
            actions: [{ type: 'setTrackColor', payload: { trackId: 'track-vocals', color: APPROVED_COLOR } }],
            actionLabels: ['Color vocals'],
            executionMode: 'atomic',
            projectRevision,
        });

        await writeSave();

        const admission = await confirmationAdmission.resolveConfirmationAdmission({ confirmationId: CONFIRMATION_ID });
        expect(admission.status).toBe('ready');
        expect(getPendingActionConfirmation(CONFIRMATION_ID)?.status).toBe('proposed');
    });

    it.each([false, true])('still asks again after a track edit (saved: %s)', async (saved) => {
        proposeVocalsColor();

        renameDrums();
        if (saved) {
            await writeSave();
        }

        const result = await confirmPendingChatActions({ confirmationId: CONFIRMATION_ID });

        expect(result.status).toBe('reapproval_required');
        expect(vocalsColor()).toBe(DEFAULT_TRACK_COLOR);
        expect(getPendingActionConfirmation(CONFIRMATION_ID)?.status).toBe('proposed');
    });

    it.each(PROJECT_CONTENT_EDIT_ROWS)(
        'still asks again after a $field change (saved: $saved)',
        async ({ edit, saved }) => {
            proposeVocalsColor();

            editProjectMeta(edit);
            if (saved) {
                await writeSave();
            }

            const result = await confirmPendingChatActions({ confirmationId: CONFIRMATION_ID });

            expect(result.status).toBe('reapproval_required');
            expect(vocalsColor()).toBe(DEFAULT_TRACK_COLOR);
        }
    );

    it('keeps naming the meter a chord bar was counted in once the project meter changes', async () => {
        registerHandlerMap(getChordTrackHandlers());
        registerHandlerMap(getTransportHandlers());
        chordTrackStore.set(defaultChordTrackState);
        flushAutomergeStorageWrites();
        const prompt = 'add a C major chord at bar 3';
        const context = getProjectContext();
        const projectRevision = captureProjectRevision();
        const actions: ExecutableRuntimeAction[] = [
            { type: 'addChordEvent', payload: { beat: 8, root: 0, quality: 'major' } },
        ];
        const commandBatch = compileVersionedCommandBatchEnvelope({
            runId: CONFIRMATION_ID,
            batchId: CONFIRMATION_ID,
            projectId: captureProjectIdentity(),
            baseRevision: projectRevision,
            intent: prompt,
            commands: actions.map((action) =>
                serializeVersionedCommandEnvelope(
                    migrateLegacyAppActionToVersionedCommandEnvelope({
                        action,
                        expectedEffect: 'A C major chord is added.',
                        normalizedProjectRevision: projectRevision,
                        options: { groupId: CONFIRMATION_ID, groupLabel: 'Add chord', source: 'prompt' },
                    })
                )
            ),
        });
        const metricGoalState = configuredLiteralMetricState(commandBatch);
        proposePendingActionConfirmation({
            id: CONFIRMATION_ID,
            prompt,
            assistantMessageId: 'assistant-1',
            actions,
            actionLabels: describePendingActionConfirmation({ actions, context, prompt }).actionLabels,
            commandBatch,
            metricGoalState,
            agentApproval: compileAgentRiskApproval({ commandBatch, metricGoalState }),
            executionMode: 'atomic',
            groupId: CONFIRMATION_ID,
            groupLabel: 'Add chord',
            projectRevision,
        });
        const planned = 'Add C major chord at bar 3 (3.1.1), length 1.0.0, planned in 4/4';

        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });
        flushAutomergeStorageWrites();
        expect(getProjectContext().timeSignature).toEqual([3, 4]);

        await expect(confirmPendingChatActions({ confirmationId: CONFIRMATION_ID })).resolves.toMatchObject({
            status: 'reapproval_required',
        });
        expect(chatStore.value?.messages[0]?.content).toContain(planned);
        expect(chatStore.value?.messages[0]?.content).toContain('Review and confirm again');

        await expect(confirmPendingChatActions({ confirmationId: CONFIRMATION_ID })).resolves.toEqual({
            status: 'executed',
        });
        expect(chatStore.value?.messages[0]?.content).toContain(planned);
        expect(chatStore.value?.messages[0]?.content).not.toContain('Review and confirm again');
        expect(chordTrackStore.value?.events).toMatchObject([{ beat: 8, root: 0, quality: 'major' }]);
    });

    it('refuses at execution a batch whose source revision differs in content, saved or not', async () => {
        proposeVocalsColor();
        const confirmation = getPendingActionConfirmation(CONFIRMATION_ID);
        if (!confirmation) {
            throw new Error('Expected the pending confirmation');
        }

        renameDrums();
        await writeSave();

        const execution = beginConfirmedCommandExecution({
            confirmation,
            priorVerifiedBatchReceipt: null,
            recoveringPendingEffects: false,
        });

        expect(execution.status).toBe('settled');
        expect(vocalsColor()).toBe(DEFAULT_TRACK_COLOR);
    });
});

describe('Direct commit after a save', () => {
    beforeEach(() => {
        configureAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('direct commit after save test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setArrangementEventBus({ emit: () => Promise.resolve() });
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        agentRunLifecycle.clear();
        agentProjectRepairStateStore.set(null);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        projectStore.set(defaultProjectStoreState);
        seedProject();
    });

    afterEach(() => {
        resetAiWorkflowCommandPreflightFixture();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        agentRunLifecycle.clear();
        agentProjectRepairStateStore.set(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        projectStore.set(defaultProjectStoreState);
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    /**
     * This tab is the collaboration host when Command admits the durable batch and has handed the
     * role off by the time the batch would run, so Command cancels it for lost authority before it
     * ever asks whether the project changed.
     */
    function loseHostRoleAfterAdmission(): void {
        let hostChecks = 0;
        configureCommandBatchIdempotency({
            canExecute: () => {
                hostChecks += 1;
                return hostChecks === 1;
            },
        });
    }

    /** Runs the batch the way a direct commit does: bound to its approval, against the revision it was planned at. */
    function commitPlanned(planned: ReturnType<typeof planVocalsColor>) {
        const approval = compileAgentRiskApproval({
            commandBatch: planned.commandBatch,
            metricGoalState: planned.metricGoalState,
        });
        return executePlannedActions({
            prompt: 'color the vocals orange',
            actions: planned.actions,
            projectRevision: planned.projectRevision,
            executionMode: 'atomic',
            commandBatch: {
                ...planned.commandBatch,
                approvalBinding: issueAgentCommandApprovalBinding({ approval, commandBatch: planned.commandBatch }),
            },
        });
    }

    it('commits a batch planned before the project was saved', async () => {
        const planned = planVocalsColor();

        await writeSave();

        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(planned.projectRevision)).toBe(false);
        await expect(commitPlanned(planned)).resolves.toMatchObject({ status: 'committed' });
        expect(vocalsColor()).toBe(APPROVED_COLOR);
    });

    it('refuses a batch planned before a track was renamed, saved or not', async () => {
        const planned = planVocalsColor();

        renameDrums();
        await writeSave();

        await expect(commitPlanned(planned)).resolves.toEqual({
            status: 'invalidated',
            reason: 'The project changed after this proposal was created. Review and submit the command again.',
        });
        expect(vocalsColor()).toBe(DEFAULT_TRACK_COLOR);
    });

    it('reports a batch cancelled for lost host authority after a save as cancelled, not as a project change', async () => {
        const planned = planVocalsColor();
        loseHostRoleAfterAdmission();

        await writeSave();

        await expect(commitPlanned(planned)).resolves.toEqual({ status: 'cancelled' });
        expect(vocalsColor()).toBe(DEFAULT_TRACK_COLOR);
    });

    it('reports a batch cancelled for lost host authority after a rename and a save as invalidated', async () => {
        const planned = planVocalsColor();
        loseHostRoleAfterAdmission();

        renameDrums();
        await writeSave();

        await expect(commitPlanned(planned)).resolves.toEqual({
            status: 'invalidated',
            reason: 'The project changed after this proposal was created. Review and submit the command again.',
        });
        expect(vocalsColor()).toBe(DEFAULT_TRACK_COLOR);
    });
});

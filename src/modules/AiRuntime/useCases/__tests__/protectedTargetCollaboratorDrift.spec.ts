import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { captureCommandBatchPreflightState } from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, runtimeGraphTopology, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
} from '#/modules/AudioEngine/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    compileVersionedCommandBatchEnvelope,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { midiStore } from '#/modules/MIDI/stores';
import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';

import { type ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    proposePendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { admitPlanningInterpretation } from '../admitPlanningInterpretation';
import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getProjectContext } from '../getProjectContext';
import { prepareAnswerInterpretationCatalog } from '../prepareAnswerInterpretationCatalog';
import { prepareCreativeInterpretationCatalog } from '../prepareCreativeInterpretationCatalog';
import { prepareMetricIntentCatalog } from '../prepareMetricIntentCatalog';

import {
    configureAiWorkflowCommandCheckpointRuntime,
    resetAiWorkflowCommandCheckpointRuntime,
} from './aiWorkflowCommandCheckpointRuntime';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

function hasMetricAuthority(result: ReturnType<typeof admitPlanningInterpretation>): result is ReturnType<
    typeof admitPlanningInterpretation
> & {
    metricAuthority: Extract<
        ReturnType<typeof import('../admitMetricIntent').admitMetricIntent>,
        { status: 'admitted' }
    >['authority'];
} {
    return 'metricAuthority' in result && result.metricAuthority !== undefined && result.metricAuthority !== null;
}

const fixtureStorageOwners = vi.hoisted(() => new Map<string, { flushPendingUnscopedWrite(): void }>());

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>();
    return {
        ...original,
        createAutomergeStorage: (...args: Parameters<typeof original.createAutomergeStorage>) => {
            const storage = original.createAutomergeStorage(...args);
            fixtureStorageOwners.set(`${args[0]}:${args[1]}`, storage);
            return storage;
        },
    };
});

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const LEAD_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'lead-root', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
    { id: 'lead-third', pitch: 64, startBeat: 0, duration: 2, velocity: 92, channel: 0 },
];

const ADDED_LEAD_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'lead-arp-offbeat', pitch: 67, startBeat: 0.5, duration: 0.5, velocity: 88, channel: 0 },
];

const PAD_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'pad-root', pitch: 48, startBeat: 0, duration: 4, velocity: 70, channel: 0 },
];

const ADDED_PAD_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'pad-arp-offbeat', pitch: 55, startBeat: 0.5, duration: 0.5, velocity: 66, channel: 0 },
];

const COLLABORATOR_PAD_NOTES: MidiClipNoteSnapshot[] = [
    ...PAD_NOTES,
    { id: 'pad-collaborator', pitch: 52, startBeat: 2, duration: 1, velocity: 64, channel: 0 },
];

type RawMidiProjectDocument = {
    midi?: {
        notesByClipId?: Record<string, unknown>;
    };
};

function createClip(id: string, trackId: string, name: string): Clip {
    return {
        id,
        trackId,
        name,
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function createTrack(id: string, name: string, clipId: string): Track {
    return {
        id,
        name,
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [createClip(clipId, id, `${name} Phrase`)],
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

function flushFixtureProjectWrites(): void {
    for (const slot of ['tracks', 'midi']) {
        const storage = fixtureStorageOwners.get(`root:${slot}`);
        if (!storage) {
            throw new Error(`Expected fixture-owned ${slot} storage adapter`);
        }
        storage.flushPendingUnscopedWrite();
    }
}

function arpeggiateAction(input: {
    addedNotes: MidiClipNoteSnapshot[];
    clipId: string;
    expectedNotes: MidiClipNoteSnapshot[];
    trackId: string;
    trackName: string;
}): ExecutableRuntimeAction {
    return {
        type: 'arpeggiate',
        payload: {
            clipId: input.clipId,
            expectedTrackId: input.trackId,
            trackName: input.trackName,
            expectedTrackFrozen: false,
            clipName: `${input.trackName} Phrase`,
            expectedClipLocked: false,
            expectedNotes: input.expectedNotes,
            addedNotes: input.addedNotes,
        },
    };
}

function propose(input: { actions: ExecutableRuntimeAction[]; id: string; protectedTrackId: string }): void {
    const projectRevision = captureProjectRevision();
    const prompt = 'add a syncopated arpeggio without touching the protected track';
    const commandBatch = compileVersionedCommandBatchEnvelope({
        runId: input.id,
        batchId: input.id,
        projectId: captureProjectIdentity(),
        baseRevision: projectRevision,
        intent: prompt,
        protectedTargetIds: [input.protectedTrackId],
        commands: input.actions.map((action) =>
            serializeVersionedCommandEnvelope(
                migrateLegacyAppActionToVersionedCommandEnvelope({
                    action,
                    expectedEffect: action.type,
                    normalizedProjectRevision: projectRevision,
                    options: { groupId: input.id, groupLabel: 'Arpeggiate', source: 'prompt' },
                })
            )
        ),
    });
    // This fixture approves a bounded MIDI transform, with no acoustic quality claim or fabricated proof.
    const context = getProjectContext();
    const catalogInput = { prompt, context, projectRevision };
    const creative = prepareCreativeInterpretationCatalog(catalogInput);
    const answer = prepareAnswerInterpretationCatalog(catalogInput);
    const metric = prepareMetricIntentCatalog({ prompt, answer });
    const target = creative.targets.find((entry) => entry.objectIds.includes('track-lead'));
    const dimension = creative.dimensions.find((entry) => entry.dimension === 'midi-content');
    if (target === undefined || dimension === undefined) {
        throw new TypeError('Expected the actual selected Lead target and MIDI edit dimension.');
    }
    const admitted = admitPlanningInterpretation({
        creative,
        answer,
        metric,
        projectRevision,
        turn: 1,
        call: {
            id: 'protected-midi-intake',
            name: 'selectCreativeInterpretation',
            arguments: {
                catalogId: creative.catalogId,
                modeId: 'edit',
                targetCandidateIds: [target.candidateId],
                editDimensionCandidateIds: [dimension.candidateId],
                constraintCandidateIds: [],
                creationSlotIds: [],
                uncertainty: 'none',
                answer: null,
                metricIntent: { kind: 'non-acoustic', objectives: [], uncertainty: 'none' },
            },
        },
    });
    if (admitted.status !== 'admitted' || admitted.kind !== 'creative' || !hasMetricAuthority(admitted)) {
        throw new TypeError('Expected genuine non-acoustic MIDI intake.');
    }
    const metricGoalState = JSON.stringify(
        bindMetricGoalsToBatch({
            commandBatch,
            state: {
                schemaVersion: 1,
                authorities: [admitted.metricAuthority],
                steps: [],
                proofs: [],
                binding: null,
            },
        })
    );
    proposePendingActionConfirmation({
        id: input.id,
        prompt: 'add a syncopated arpeggio',
        assistantMessageId: 'assistant-1',
        actions: input.actions,
        actionLabels: input.actions.map((action) => action.type),
        commandBatch,
        metricGoalState,
        agentApproval: compileAgentRiskApproval({ commandBatch, metricGoalState }),
        protectedUnchanged: [{ id: input.protectedTrackId, name: 'Pad' }],
        executionMode: 'atomic',
        projectRevision,
    });
}

/**
 * Queue an independent live write while the batch's candidate is being inspected.
 * Its pending value is newer than the raw document and must revoke source authority.
 */
function queueCollaboratorPadNoteDuringPostcondition(): void {
    const baseline = midiStore.value;
    if (!baseline) {
        throw new Error('Expected the committed MIDI baseline for the collaborator note');
    }
    expect(getCrdtDoc<RawMidiProjectDocument>('root')?.midi?.notesByClipId).toEqual(baseline.notesByClipId);
    const collaboratorState = structuredClone({
        ...baseline,
        notesByClipId: { ...baseline.notesByClipId, 'clip-pad': COLLABORATOR_PAD_NOTES },
    });
    let landed = false;
    commandBatchPreflightPort.setProvider((input) => {
        if (input.projectDocument && !landed) {
            landed = true;
            midiStore.set(collaboratorState);
        }
        return captureCommandBatchPreflightState(input);
    });
}

describe('protected target authority under collaborator drift', () => {
    beforeEach(() => {
        configureAiWorkflowCommandCheckpointRuntime();
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('protected target collaborator drift test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        commandBatchPreflightPort.setProvider(captureCommandBatchPreflightState);
        configureCollaborationAssetOwner({ captureOwnerId: () => 'project:protected-target-collaborator-drift' });
        configureRuntimeGraphProjectRevisionValidator(
            (expectedProjectRevision) => captureProjectRevision() === expectedProjectRevision
        );
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getMidiNoteTransformHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [createTrack('track-lead', 'Lead', 'clip-lead'), createTrack('track-pad', 'Pad', 'clip-pad')],
            selectedTrackId: 'track-lead',
            ghostClips: [],
        });
        midiStore.set({
            notesByClipId: { 'clip-lead': structuredClone(LEAD_NOTES), 'clip-pad': structuredClone(PAD_NOTES) },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushFixtureProjectWrites();
        chatStore.set({
            messages: [{ id: 'assistant-1', role: 'assistant', content: 'Awaiting confirmation', timestamp: 1 }],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
    });

    afterEach(() => {
        resetAiWorkflowCommandCheckpointRuntime();
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('refuses a batch when a foreign pending write appears during candidate validation', async () => {
        propose({
            actions: [
                arpeggiateAction({
                    addedNotes: ADDED_LEAD_NOTES,
                    clipId: 'clip-lead',
                    expectedNotes: LEAD_NOTES,
                    trackId: 'track-lead',
                    trackName: 'Lead',
                }),
            ],
            id: 'confirmation-untouched-protected-track',
            protectedTrackId: 'track-pad',
        });
        queueCollaboratorPadNoteDuringPostcondition();

        await expect(
            confirmPendingChatActions({ confirmationId: 'confirmation-untouched-protected-track' })
        ).resolves.toEqual({
            status: 'failed',
            reason: 'Command batch project changed after execution source preparation',
        });

        expect(midiStore.value?.notesByClipId['clip-lead']).toEqual(LEAD_NOTES);
        expect(midiStore.value?.notesByClipId['clip-pad']).toEqual(COLLABORATOR_PAD_NOTES);
        expect(getCrdtDoc<RawMidiProjectDocument>('root')?.midi?.notesByClipId).toMatchObject({
            'clip-lead': LEAD_NOTES,
            'clip-pad': PAD_NOTES,
        });
        expect(getCrdtDoc('root')).not.toHaveProperty('commandBatchIdempotency');
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation('confirmation-untouched-protected-track')?.executedActions).toEqual([]);
        flushFixtureProjectWrites();
        expect(midiStore.value?.notesByClipId['clip-lead']).toEqual(LEAD_NOTES);
        expect(midiStore.value?.notesByClipId['clip-pad']).toEqual(COLLABORATOR_PAD_NOTES);
        const rawMidi = getCrdtDoc<RawMidiProjectDocument>('root')?.midi?.notesByClipId;
        expect(rawMidi?.['clip-lead']).toEqual(LEAD_NOTES);
        expect(rawMidi?.['clip-pad']).toEqual(COLLABORATOR_PAD_NOTES);
        expect(getPendingActionConfirmation('confirmation-untouched-protected-track')?.status).toBe('failed');
    });

    it('commits from a settled collaborator baseline without changing the protected track', async () => {
        const state = midiStore.value;
        if (!state) {
            throw new Error('Expected MIDI state for the settled collaborator note');
        }
        midiStore.set({ ...state, notesByClipId: { ...state.notesByClipId, 'clip-pad': COLLABORATOR_PAD_NOTES } });
        flushFixtureProjectWrites();
        expect(getCrdtDoc<RawMidiProjectDocument>('root')?.midi?.notesByClipId?.['clip-pad']).toEqual(
            COLLABORATOR_PAD_NOTES
        );
        propose({
            actions: [
                arpeggiateAction({
                    addedNotes: ADDED_LEAD_NOTES,
                    clipId: 'clip-lead',
                    expectedNotes: LEAD_NOTES,
                    trackId: 'track-lead',
                    trackName: 'Lead',
                }),
            ],
            id: 'confirmation-settled-collaborator',
            protectedTrackId: 'track-pad',
        });

        await expect(
            confirmPendingChatActions({ confirmationId: 'confirmation-settled-collaborator' })
        ).resolves.toEqual({
            status: 'executed',
        });

        flushFixtureProjectWrites();
        expect(midiStore.value?.notesByClipId['clip-lead']).toEqual([...LEAD_NOTES, ...ADDED_LEAD_NOTES]);
        expect(midiStore.value?.notesByClipId['clip-pad']).toEqual(COLLABORATOR_PAD_NOTES);
        const rawMidi = getCrdtDoc<RawMidiProjectDocument>('root')?.midi?.notesByClipId;
        expect(rawMidi?.['clip-lead']).toEqual([...LEAD_NOTES, ...ADDED_LEAD_NOTES]);
        expect(rawMidi?.['clip-pad']).toEqual(COLLABORATOR_PAD_NOTES);
        expect(getPendingActionConfirmation('confirmation-settled-collaborator')?.status).toBe('executed');
    });

    it('refuses a batch that writes notes into a clip on its own protected track', async () => {
        propose({
            actions: [
                arpeggiateAction({
                    addedNotes: ADDED_PAD_NOTES,
                    clipId: 'clip-pad',
                    expectedNotes: PAD_NOTES,
                    trackId: 'track-pad',
                    trackName: 'Pad',
                }),
            ],
            id: 'confirmation-protected-track-written',
            protectedTrackId: 'track-pad',
        });

        const result = await confirmPendingChatActions({ confirmationId: 'confirmation-protected-track-written' });

        expect(result.status).toBe('failed');
        expect(midiStore.value?.notesByClipId['clip-pad']).toEqual(PAD_NOTES);
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation('confirmation-protected-track-written')?.executedActions).toEqual([]);
    });
});

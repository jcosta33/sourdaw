import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, timelineEditingStore, trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers, getAutomationValueAtBeat } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { subscribeToProjectIdentityChanges } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    chordTrackStore,
    defaultChordTrackState,
    defaultMidiStoreState,
    midiStore,
    type MidiStoreState,
} from '#/modules/MIDI/stores';
import { getChordTrackHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { cancelPendingChatActions } from '../cancelPendingChatActions';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { getPendingGainAutomationPreviewSource } from '../getPendingGainAutomationPreviewSource';
import { getPendingMidiClipPreviewSource } from '../getPendingMidiClipPreviewSource';
import { getProjectContext } from '../getProjectContext';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';
import { sendChatMessage } from '../sendChatMessage';
import { submitAdmittedPromptRequest } from '../submitAdmittedPromptRequest';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';

const runtimeMocks = vi.hoisted(() => ({
    generateWebLlmCompletion: vi.fn(),
}));

vi.mock('../../models/ModelInfo', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../models/ModelInfo')>();
    return {
        ...actual,
        DEFAULT_WEBLLM_MODEL_ID: 'Qwen3-8B-q4f16_1-MLC',
        WEBLLM_PLANNING_MODEL_IDS: new Set(['Qwen3-8B-q4f16_1-MLC', 'Llama-3.1-70B-Instruct-q3f16_1-MLC']),
    };
});

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({ getBackendChain: () => ['webllm'] }));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({ resolveBackend: () => 'webllm' }));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({ isWebLlmLoaded: () => true }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    resolveToasterPadBinding: () => null,
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: () => [],
}));

registerDeviceEnginePorts();

const SCOPE_REFUSAL = 'Provider attempted to enlarge or omit the application-owned scope.';
const SCOPE_REFUSAL_REPLY =
    "Command not executed: the plan's stated scope did not match its commands. Nothing was changed.";
const CONTRACT_REFUSAL = 'Provider command batch proposal does not match the strict catalog contract.';

type Range = { startBeat: number; endBeat: number };
type Call = { name: string; arguments: Record<string, unknown> };
type Plan = {
    calls: readonly Call[];
    targetRanges?: unknown;
    targetIds?: readonly string[];
    protectedRanges?: unknown;
    alternatives?: readonly unknown[];
    asList?: boolean;
    /** The model answers every turn after discovery with the same proposal. */
    repeatsProposal?: boolean;
};

const at = (...beats: number[]): Range[] => beats.map((beat) => ({ startBeat: beat, endBeat: beat }));

const chord = (beat: number, root: number): Call => ({
    name: 'addChordEvent',
    arguments: { beat, root, quality: 'major' },
});
const marker = (beat: number): Call => ({ name: 'addMarker', arguments: { beat, name: 'Chorus' } });
const notes = (clipId: string, ...startBeats: number[]): Call => ({
    name: 'addNotes',
    arguments: { clipId, notes: startBeats.map((startBeat) => ({ pitch: 60, startBeat, duration: 1, velocity: 100 })) },
});

const CHORD_PROMPT = 'Add C, F and G chords at bars 1, 2 and 3';
const THREE_CHORDS = [chord(0, 0), chord(4, 5), chord(8, 7)];
const CHORD_RANGES = at(0, 4, 8);
const NOTES_PROMPT = 'add notes to the Verse clip in bars 1 to 2';

function storeTrack(id: string, name: string, kind: Track['kind'], clips: Clip[]): Track {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips,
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

function midiClip(id: string, name: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: 'track-bass',
        name,
        type: 'midi',
        startBeat,
        endBeat,
        color: '#ffffff',
        gain: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        muted: false,
        locked: false,
    };
}

function resetProject(): void {
    configureAiWorkflowCommandPreflightFixture();
    fillCommandRegisteredPorts();
    vi.clearAllMocks();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('application derived target ranges');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getChordTrackHandlers());
    registerHandlerMap(getTransportHandlers());
    registerHandlerMap(getMidiNoteTransformHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    clearAiHistory();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    setArrangementEventBus({ emit: () => Promise.resolve() });
    setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn(() => () => undefined) });
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    trackStore.set({
        tracks: [
            storeTrack('track-bass', 'Bass', 'midi', [
                midiClip('clip-verse', 'Verse', 0, 16),
                midiClip('clip-hook', 'Hook', 16, 32),
            ]),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    markerStore.set({ ...markerStore.value!, markers: [], sections: [] });
    chordTrackStore.set(defaultChordTrackState);
    midiStore.set(defaultMidiStoreState);
    transportStore.set(defaultTransportState);
    chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
}

/** Scripts the local model: intake, command discovery, then the one proposal under test. */
function scriptModel(plan: Plan): void {
    const capabilityIds = [...new Set(plan.calls.map((call) => call.name))];
    let turn = 0;
    runtimeMocks.generateWebLlmCompletion.mockImplementation(() => {
        turn += 1;
        if (plan.repeatsProposal === true ? turn === 1 : turn % 2 === 1) {
            return Promise.resolve(
                JSON.stringify([
                    { name: 'agent.catalog.discover', arguments: { category: 'command', names: capabilityIds } },
                ])
            );
        }
        const proposal = {
            semantic: { classification: 'simple', uncertainty: [] },
            objective: 'Do it.',
            constraints: [],
            scope: {
                targetIds: plan.targetIds ?? [],
                targetRanges: plan.targetRanges,
                protectedTargetIds: [],
                protectedRanges: plan.protectedRanges ?? [],
            },
            capabilityIds,
            assetIds: [],
            alternatives: plan.alternatives ?? [],
            validationStrategy: ['Validate.'],
            stoppingConditions: ['Stop.'],
        };
        const items = plan.calls.map((call, index) => ({ id: `item-${String(index)}`, ...call }));
        let body: Record<string, unknown> = { commands: plan.calls, plan: proposal };
        if (plan.asList) {
            body = { list: { schemaVersion: 1, items }, plan: proposal };
        }
        return Promise.resolve(JSON.stringify([{ name: 'command.batch.propose', arguments: body }]));
    });
}

async function ask(prompt: string, plan: Plan): Promise<void> {
    scriptModel(plan);
    flushAutomergeStorageWrites();
    await sendChatMessage(prompt);
}

function readProject() {
    return structuredClone({
        chords: chordTrackStore.value?.events,
        notes: midiStore.value?.notesByClipId,
        markers: markerStore.value?.markers,
        tracks: trackStore.value?.tracks,
    });
}

function writtenNoteBeats(clipId: string): number[] {
    return (midiStore.value?.notesByClipId[clipId] ?? []).map((note) => note.startBeat);
}

function proposedRanges() {
    return (pendingActionConfirmationStore.value?.confirmations ?? [])
        .filter((confirmation) => confirmation.status === 'proposed')
        .map((confirmation) => confirmation.approvalSnapshot.commandBatch?.authority.scope.targetRanges);
}

/** Runs the dip whose beats come from a section, and reads back the automation it wrote. */
async function dipLeadVocalInChorus(targetRanges: readonly Range[]) {
    registerHandlerMap(getAutomationHandlers());
    automationStore.set({ lanes: [] });
    trackStore.set({
        tracks: [storeTrack('track-vocal', 'Lead Vocal', 'audio', [])],
        selectedTrackId: null,
        ghostClips: [],
    });
    markerStore.set({
        ...markerStore.value!,
        sections: [{ id: 'section-chorus', name: 'Chorus', startBeat: 48, endBeat: 80, color: '#000000' }],
    });

    await ask('Dip the Lead Vocal by 6 dB in the Chorus.', {
        calls: [
            {
                name: 'automateParameterRange',
                arguments: {
                    trackId: 'track-vocal',
                    parameterId: 'gain',
                    range: { section: 'Chorus' },
                    deltaDb: -6,
                },
            },
        ],
        targetIds: ['track-vocal'],
        targetRanges,
    });

    const points = (automationStore.value?.lanes ?? []).flatMap((lane) => lane.points);
    return {
        error: lastReply()?.error,
        cards: proposedRanges(),
        beats: points.map((point) => point.beat),
        values: points.map((point) => point.value),
    };
}

function lastReply() {
    return chatStore.value?.messages.findLast((message) => message.role === 'assistant');
}

const span = (startBeat: number, endBeat: number): Range[] => [{ startBeat, endBeat }];
const call = (name: string, args: Record<string, unknown>): Call => ({ name, arguments: args });
const newTrackClip = (startBeat: number, endBeat: number): Call[] => [
    call('addTrack', { name: 'Blues Comp', kind: 'midi', binding: 'comp' }),
    call('addClip', { trackId: '$comp', startBeat, endBeat, name: 'Twelve Bar' }),
];
const trimEnd = (newEndBeat: number): Call => call('trimClipEnd', { clipId: 'clip-verse', newEndBeat });
const trimStart = (newStartBeat: number): Call => call('trimClipStart', { clipId: 'clip-verse', newStartBeat });
const nudge = (beats: number): Call => call('nudgeClip', { clipId: 'clip-verse', beats });
const TRANSPOSE = call('transposeNotes', { clipId: 'clip-verse', semitones: 12 });
const MUTE = call('muteTrack', { trackId: 'track-bass', muted: true });
const dip = (section: string): Call =>
    call('automateParameterRange', { trackId: 'track-vocal', parameterId: 'gain', range: { section }, deltaDb: -6 });

const TRIM_END_PROMPT = 'trim clip end on Verse to bar 3';
const TRIM_START_PROMPT = 'trim clip start on Verse to bar 3';
const NUDGE_PROMPT = 'nudge clip Verse by 2 bars';
const NEW_CLIP_PROMPT = 'add a midi track named Blues Comp and add a midi clip named Twelve Bar on it in bars 5 to 8';
const DIP_PROMPT = 'Dip the Lead Vocal by 6 dB in the Chorus';

/** A song of 32 beats: two notes in the Verse clip, a Chorus over the second half and a vocal track to dip. */
function seedSong(): void {
    registerHandlerMap(getAutomationHandlers());
    automationStore.set({ lanes: [] });
    midiStore.set({
        ...midiStore.value!,
        notesByClipId: {
            'clip-verse': [
                { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
                { id: 'note-2', pitch: 60, startBeat: 12, duration: 1, velocity: 100 },
            ],
        },
    });
    trackStore.set({
        ...trackStore.value!,
        tracks: [...trackStore.value!.tracks, storeTrack('track-vocal', 'Lead Vocal', 'audio', [])],
    });
    markerStore.set({
        ...markerStore.value!,
        sections: [
            { id: 'section-intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#000000' },
            { id: 'section-chorus', name: 'Chorus', startBeat: 16, endBeat: 32, color: '#000000' },
        ],
    });
}

/** Sends the request and confirms the card it leaves, if it leaves one. */
async function askAndConfirm(prompt: string, plan: Plan): Promise<void> {
    await ask(prompt, plan);
    const card = pendingActionConfirmationStore.value?.confirmations.find(
        (confirmation) => confirmation.status === 'proposed'
    );
    if (card) {
        await confirmPendingChatActions({ confirmationId: card.id });
    }
}

const clipsOf = (trackName: string) =>
    trackStore.value?.tracks
        .find((track) => track.name === trackName)
        ?.clips.map((clip) => [clip.startBeat, clip.endBeat]);
const bassMuted = () => trackStore.value?.tracks.find((track) => track.id === 'track-bass')?.muted;
const versePitches = () => midiStore.value?.notesByClipId['clip-verse']?.map((note) => note.pitch);
const dipBeats = () => (automationStore.value?.lanes ?? []).flatMap((lane) => lane.points.map((point) => point.beat));
const dipSpan = () => [Math.min(...dipBeats()), Math.max(...dipBeats())];

describe('application-derived plan target ranges', () => {
    beforeEach(resetProject);

    async function proposeGainPreview(enabled = true) {
        registerHandlerMap(getAutomationHandlers());
        mutateCrdtDoc<{ projectMeta?: { name: string; createdAt: number; updatedAt: number } }>({
            id: 'root',
            changeFn: (document) => {
                document.projectMeta = { name: 'Gain preview', createdAt: 100, updatedAt: 100 };
            },
        });
        automationStore.set({
            lanes: [
                {
                    id: 'gain-ride',
                    trackId: 'track-bass',
                    parameterId: 'gain',
                    parameterName: 'Volume',
                    minValue: 0,
                    maxValue: 1,
                    enabled,
                    visible: true,
                    collapsed: false,
                    objects: [],
                    points: [
                        {
                            beat: 0,
                            value: 0.8,
                            curve: 'bezier',
                            tension: 0.3,
                            cp1: { x: 0.2, y: 0.1 },
                            cp2: { x: 0.7, y: 0.9 },
                        },
                        { beat: 4, value: 0.4, curve: 'stairs', tension: -0.4, stairSteps: 5 },
                        { beat: 8, value: 0.7, curve: 'step', tension: 0 },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
        const before = structuredClone(automationStore.value);
        const authority = getCrdtDoc<{ automation?: typeof before }>('root')?.automation;
        expect(authority).toMatchObject({
            lanes: [{ id: 'gain-ride', points: [{ curve: 'bezier' }, { curve: 'stairs' }, { curve: 'step' }] }],
        });
        await ask('Scale the Bass volume automation by 2.', {
            calls: [call('scaleAutomation', { laneId: 'gain-ride', factor: 2 })],
            targetIds: ['gain-ride', 'track-bass'],
        });
        expect(lastReply()?.error).toBeUndefined();
        const source = getPendingGainAutomationPreviewSource();
        const preview = source.getSnapshot();
        expect(preview).toMatchObject({ trackId: 'track-bass', laneId: 'gain-ride' });
        if (preview === null) {
            throw new Error('Expected the approval-bound gain proposal');
        }
        expect(source.getSnapshot()).toBe(preview);
        expect(automationStore.value).toEqual(before);
        expect(getCrdtDoc<{ automation?: typeof before }>('root')?.automation).toEqual(authority);
        return { preview, before, source, authority };
    }

    it('projects curved legacy gain without writes, survives save-only writes, and matches Confirm and one Undo', async () => {
        const { preview, before, source, authority } = await proposeGainPreview();
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(preview.points.map((point) => point.value)).toEqual([1.6, 0.8, 1.4]);
        expect(preview.points[0]?.cp1).toEqual(before?.lanes[0]?.points[0]?.cp1);
        expect(preview.points[0]?.cp2).toEqual(before?.lanes[0]?.points[0]?.cp2);
        expect(preview.points[1]).toMatchObject({ curve: 'stairs', tension: -0.4, stairSteps: 5 });
        expect(preview.valueAtBeat(2)).not.toBe(getAutomationValueAtBeat('gain-ride', 2));
        mutateCrdtDoc<{ projectMeta: { name: string; createdAt: number; updatedAt: number } }>({
            id: 'root',
            changeFn: (document) => {
                document.projectMeta.updatedAt = 200;
            },
        });
        expect(source.getSnapshot()).not.toBeNull();
        const beats = [0, 0.5, 2, 3.75, 4, 5.25, 7.75, 8];
        const sampled = beats.map(preview.valueAtBeat);
        expect(await confirmPendingChatActions({ confirmationId: preview.confirmationId })).toEqual({
            status: 'executed',
        });
        expect(source.getSnapshot()).toBeNull();
        expect(automationStore.value?.lanes[0]?.points).toEqual(preview.points);
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<{ automation?: typeof before }>('root')?.automation?.lanes[0]?.points).toEqual(
            preview.points
        );
        expect(beats.map((beat) => getAutomationValueAtBeat('gain-ride', beat))).toEqual(sampled);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(automationStore.value).toEqual(before);
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<{ automation?: typeof before }>('root')?.automation).toEqual(authority);
        expect(source.getSnapshot()).toBeNull();
    });

    it('retires a cancelled gain proposal without changing its lane or history', async () => {
        const { preview, before, source, authority } = await proposeGainPreview();
        const observed: Array<ReturnType<typeof source.getSnapshot>> = [];
        const unsubscribe = source.subscribe((value) => observed.push(value));
        try {
            await cancelPendingChatActions({ confirmationId: preview.confirmationId });
            expect(source.getSnapshot()).toBeNull();
            expect(observed).toContain(null);
            expect(automationStore.value).toEqual(before);
            flushAutomergeStorageWrites();
            expect(getCrdtDoc<{ automation?: typeof before }>('root')?.automation).toEqual(authority);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
        } finally {
            unsubscribe();
        }
    });

    it('previews a visible disabled gain lane and preserves its disabled state on Confirm', async () => {
        const { preview } = await proposeGainPreview(false);
        expect(await confirmPendingChatActions({ confirmationId: preview.confirmationId })).toEqual({
            status: 'executed',
        });
        expect(automationStore.value?.lanes[0]).toMatchObject({ enabled: false, points: preview.points });
    });

    it.each(['stale content', 'supersession', 'project switch'] as const)(
        'retires a gain preview on %s',
        async (change) => {
            const { source } = await proposeGainPreview();
            if (change === 'stale content') {
                mutateCrdtDoc<Record<string, unknown>>({
                    id: 'root',
                    changeFn: (document) => {
                        document.gainPreviewWitness = true;
                    },
                });
            } else if (change === 'supersession') {
                const state = pendingActionConfirmationStore.value!;
                pendingActionConfirmationStore.set({
                    ...state,
                    confirmations: state.confirmations.map((confirmation) => ({
                        ...confirmation,
                        supersededBy: 'replacement',
                    })),
                });
            } else {
                resetCrdtProjectAuthority('gain preview replacement');
            }
            expect(source.getSnapshot()).toBeNull();
        }
    );

    async function proposeMidiPreview() {
        await ask('Add a MIDI clip named Melody to Bass from beat 32 to 36 and add C4 and G4.', {
            calls: [
                call('addClip', {
                    trackId: 'track-bass',
                    startBeat: 32,
                    endBeat: 36,
                    name: 'Melody',
                    binding: 'melody',
                }),
                call('addNotes', {
                    clipId: '$melody',
                    notes: [
                        { pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
                        { pitch: 67, startBeat: 1, duration: 1, velocity: 92 },
                    ],
                }),
            ],
            targetIds: ['track-bass'],
            targetRanges: [...span(32, 36), ...span(0, 1)],
        });
        expect(lastReply()?.error).toBeUndefined();
        const preview = getPendingMidiClipPreviewSource().getSnapshot();
        expect(preview).toMatchObject({
            trackId: 'track-bass',
            name: 'Melody',
            startBeat: 32,
            endBeat: 36,
            midiNotes: [
                { pitch: 60, startBeat: 0, duration: 1 },
                { pitch: 67, startBeat: 1, duration: 1 },
            ],
        });
        if (preview === null) {
            throw new Error('Expected the live Chat MIDI proposal');
        }
        return preview;
    }

    it('projects the live proposal without writes, removes it on Cancel, and retains a stable snapshot', async () => {
        flushAutomergeStorageWrites();
        const before = readProject();
        const history = structuredClone(undoHistoryStore.value);
        const authority = readMidiAuthority();
        const preview = await proposeMidiPreview();
        const source = getPendingMidiClipPreviewSource();
        expect(source.getSnapshot()).toBe(preview);
        expect(readMidiAuthority()).toEqual(authority);
        const observed: Array<ReturnType<typeof source.getSnapshot>> = [];
        const unsubscribe = source.subscribe((value) => observed.push(value));
        expect(readProject()).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
        await cancelPendingChatActions({ confirmationId: preview.confirmationId });
        expect(source.getSnapshot()).toBeNull();
        expect(readProject()).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
        expect(readMidiAuthority()).toEqual(authority);
        expect(observed).toContain(null);
        unsubscribe();
    });

    function readMidiAuthority() {
        flushAutomergeStorageWrites();
        const root = getCrdtDoc<{ tracks?: { tracks: Track[] }; midi?: MidiStoreState }>('root');
        return { tracks: root?.tracks?.tracks, notes: root?.midi?.notesByClipId };
    }

    it('commits only through Confirm and restores the original project with grouped Undo', async () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: [...trackStore.value!.tracks, storeTrack('other-midi', 'Countermelody', 'midi', [])],
        });
        flushAutomergeStorageWrites();
        const before = readProject();
        const beforeAuthority = readMidiAuthority();
        const preview = await proposeMidiPreview();
        expect(await confirmPendingChatActions({ confirmationId: preview.confirmationId })).toEqual({
            status: 'executed',
        });
        expect(getPendingMidiClipPreviewSource().getSnapshot()).toBeNull();
        expect(trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === preview.clipId)).toMatchObject({
            type: 'midi',
            name: 'Melody',
            startBeat: 32,
            endBeat: 36,
        });
        expect(midiStore.value?.notesByClipId[preview.clipId]).toMatchObject(
            preview.midiNotes.map(({ id: _id, ...note }) => note)
        );
        expect(trackStore.value?.tracks[1]).toEqual(before.tracks?.[1]);
        expect(readMidiAuthority().tracks?.[1]).toEqual(beforeAuthority.tracks?.[1]);
        expect(readMidiAuthority().notes?.[preview.clipId]).toHaveLength(2);
        const entries = undoHistoryStore.value?.past ?? [];
        expect(entries).toHaveLength(2);
        expect(entries[0]?.groupId).toEqual(expect.any(String));
        expect(entries[1]?.groupId).toBe(entries[0]?.groupId);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(readProject()).toEqual(before);
        expect(readMidiAuthority()).toEqual(beforeAuthority);
        expect(getPendingMidiClipPreviewSource().getSnapshot()).toBeNull();
    });

    it('removes a proposal when its Chat association is removed', async () => {
        await proposeMidiPreview();
        const source = getPendingMidiClipPreviewSource();
        const chat = chatStore.value!;
        chatStore.set({ ...chat, messages: [] });
        expect(source.getSnapshot()).toBeNull();
        chatStore.set(chat);
        expect(source.getSnapshot()).not.toBeNull();
    });

    it('notifies preview subscribers when authoritative root content changes without a track-store event', async () => {
        const preview = await proposeMidiPreview();
        const source = getPendingMidiClipPreviewSource();
        expect(source.getSnapshot()).toBe(preview);
        const identity = captureProjectIdentity();
        const observed: Array<ReturnType<typeof source.getSnapshot>> = [];
        const unsubscribe = source.subscribe((value) => observed.push(value));
        const trackChanges = vi.fn();
        const unsubscribeTracks = trackStore.subscribe(trackChanges);
        try {
            expect(observed).toEqual([]);
            mutateCrdtDoc<Record<string, unknown>>({
                id: 'root',
                changeFn: (document) => {
                    document.previewContentWitness = 'edited after proposal';
                },
            });
            await vi.waitFor(() => expect(observed).toContain(null));
            expect(captureProjectIdentity()).toBe(identity);
            expect(trackChanges).not.toHaveBeenCalled();
        } finally {
            unsubscribeTracks();
            unsubscribe();
        }
    });

    it('notifies preview subscribers on project replacement from a live pending preview', async () => {
        const preview = await proposeMidiPreview();
        const source = getPendingMidiClipPreviewSource();
        expect(source.getSnapshot()).toBe(preview);
        const identity = captureProjectIdentity();
        const observed: Array<ReturnType<typeof source.getSnapshot>> = [];
        const unsubscribe = source.subscribe((value) => observed.push(value));
        try {
            expect(observed).toEqual([]);
            resetCrdtProjectAuthority('another project');
            await vi.waitFor(() => expect(observed).toContain(null));
            expect(captureProjectIdentity()).not.toBe(identity);
        } finally {
            unsubscribe();
        }
    });

    it('notifies preview subscribers on non-root removal even when another identity observer fails', async () => {
        const childId = 'pending-midi-preview-child';
        createCrdtDoc(childId);
        const preview = await proposeMidiPreview();
        const source = getPendingMidiClipPreviewSource();
        const identity = captureProjectIdentity();
        expect(source.getSnapshot()).toBe(preview);
        expect(getCrdtDoc(childId)).toBeDefined();
        const failure = new Error('Identity observer failure fixture');
        const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const unsubscribeFailure = subscribeToProjectIdentityChanges(() => {
            throw failure;
        });
        const observed: Array<ReturnType<typeof source.getSnapshot>> = [];
        const unsubscribe = source.subscribe((value) => observed.push(value));
        try {
            expect(observed).toEqual([]);
            removeCrdtDoc(childId);
            await vi.waitFor(() => expect(observed).toContain(null));
            expect(captureProjectIdentity()).not.toBe(identity);
            expect(getCrdtDoc(childId)).toBeUndefined();
            expect(warning).toHaveBeenCalledWith('[CrdtDocument] Project identity listener error:', failure);
        } finally {
            unsubscribe();
            unsubscribeFailure();
            warning.mockRestore();
            removeCrdtDoc(childId);
        }
    });

    afterEach(() => {
        clearHandlerRegistry();
        resetAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each([
        { stated: 'the exact ranges', targetRanges: CHORD_RANGES },
        { stated: 'an empty list', targetRanges: [] },
        { stated: 'no list', targetRanges: undefined },
        { stated: 'a null list', targetRanges: null },
        { stated: 'a wrong range', targetRanges: [{ startBeat: 0, endBeat: 12 }] },
        { stated: 'an extra range', targetRanges: [...CHORD_RANGES, { startBeat: 0, endBeat: 999 }] },
    ])('proposes the ranges of the commands when the model states $stated', async ({ targetRanges }) => {
        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges });

        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it('proposes one card while every target range and an alternative carry an extra field', async () => {
        await ask(CHORD_PROMPT, {
            calls: THREE_CHORDS,
            targetRanges: CHORD_RANGES.map((range) => ({ ...range, label: 'chord' })),
            alternatives: [
                {
                    id: 'open-voicings',
                    label: 'Use open voicings',
                    changesAuthority: false,
                    description: 'Spread the notes of each chord.',
                },
            ],
        });

        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it('proposes a time signature change stated by bar while the model states no beats', async () => {
        await ask('add a time signature change to 3/4 at bar 3', {
            calls: [
                {
                    name: 'addTimeSignatureChange',
                    arguments: { range: { startBar: 3, endBar: 3 }, numerator: 3, denominator: 4 },
                },
            ],
            targetRanges: [],
        });

        expect(proposedRanges()).toEqual([at(8)]);
    });

    it('replaces wrong ranges on the list route', async () => {
        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges: at(99), asList: true });

        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it.each([
        { reach: 'a target no command touches', plan: { calls: THREE_CHORDS, targetIds: ['track-bass'] } },
        {
            reach: 'a protected range over an edit',
            plan: { calls: THREE_CHORDS, protectedRanges: [{ startBeat: 8, endBeat: 12 }] },
        },
        {
            reach: 'a protected range with an extra field over an edit',
            plan: { calls: THREE_CHORDS, protectedRanges: [{ startBeat: 8, endBeat: 12, label: 'keep' }] },
        },
        {
            reach: 'a protected range elsewhere',
            plan: { calls: THREE_CHORDS, protectedRanges: [{ startBeat: 32, endBeat: 36 }] },
        },
    ])('refuses $reach in the chat and says the scope did not match', async ({ plan }) => {
        const before = readProject();

        await ask(CHORD_PROMPT, { ...plan, targetRanges: CHORD_RANGES });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(proposedRanges()).toEqual([]);
        expect(readProject()).toEqual(before);
    });

    it.each([
        { edit: 'a chord at a wrong beat', calls: [chord(0, 0), chord(4, 5), chord(12, 7)] },
        { edit: 'an extra chord', calls: [...THREE_CHORDS, chord(12, 2)] },
    ])('derives the scope from the commands for $edit', async ({ calls }) => {
        await ask(CHORD_PROMPT, { calls, targetRanges: CHORD_RANGES });

        expect(lastReply()?.error).toBeUndefined();
        expect(proposedRanges()).toEqual([calls.flatMap((call) => at(Number(call.arguments.beat)))]);
    });

    it.each([{ form: 'a reversed range', targetRanges: [{ startBeat: 8, endBeat: 0 }] }])(
        'refuses $form',
        async ({ targetRanges }) => {
            const before = readProject();

            await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges });

            expect(lastReply()?.error).toBe(`Provider action rejected: ${CONTRACT_REFUSAL}`);
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        }
    );

    it('tells the model which range has no beats and proposes nothing while it repeats it', async () => {
        const before = readProject();

        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges: [{}], repeatsProposal: true });

        // The fourth request is the one that follows the first proposal.
        const afterFirstProposal: unknown = runtimeMocks.generateWebLlmCompletion.mock.calls[2]?.[1];
        expect(afterFirstProposal).toContain('invalid-tool-arguments');
        expect(afterFirstProposal).toMatch(
            /command\.batch\.propose arguments do not match the advertised tool schema at [^:]*targetRanges[^:]*:/
        );
        expect(lastReply()?.error).toBe(
            'Provider planning rejected: Provider tool arguments missed the advertised contract on the final application tool-loop turn.'
        );
        expect(proposedRanges()).toEqual([]);
        expect(readProject()).toEqual(before);
    });

    it.each([
        { stated: 'an empty list', targetRanges: [] },
        { stated: 'no list', targetRanges: undefined },
    ])("uses the application's own ranges when the model states $stated for notes", async ({ targetRanges }) => {
        await ask(NOTES_PROMPT, { calls: [notes('clip-verse', 4)], targetIds: ['clip-verse'], targetRanges });

        expect(writtenNoteBeats('clip-verse')).toEqual([4]);
    });

    it.each([{ stated: 'its exact range', beats: [4], targetRanges: at(4) }])(
        'writes notes when the model states $stated',
        async ({ beats, targetRanges }) => {
            await ask(NOTES_PROMPT, {
                calls: [notes('clip-verse', ...beats)],
                targetIds: ['clip-verse'],
                targetRanges,
            });

            expect(writtenNoteBeats('clip-verse')).toEqual(beats);
        }
    );

    it('refuses notes stated with a range of its own for each note', async () => {
        const before = readProject();

        await ask(NOTES_PROMPT, {
            calls: [notes('clip-verse', 0, 4)],
            targetIds: ['clip-verse'],
            targetRanges: [...span(0, 1), ...span(4, 5)],
        });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    it('refuses a note in a later clip while its song bars are stated', async () => {
        const before = readProject();

        await ask('add notes to the Hook clip in bars 5 to 6', {
            calls: [notes('clip-hook', 0)],
            targetIds: ['clip-hook'],
            targetRanges: [{ startBeat: 16, endBeat: 24 }],
        });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    it.each([
        { left: 'the only note', beats: [12], targetRanges: at(4) },
        { left: 'one of several notes', beats: [0, 4], targetRanges: at(0) },
    ])("refuses notes when the model's ranges leave out $left", async ({ beats, targetRanges }) => {
        const before = readProject();

        await ask(NOTES_PROMPT, { calls: [notes('clip-verse', ...beats)], targetIds: ['clip-verse'], targetRanges });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    const mixedPrompt = 'add notes to the Verse clip in bars 1 to 2 and add a marker at beat 16 named Chorus';
    const mixedCalls = [notes('clip-verse', 4), marker(16)];

    it("refuses stated ranges that leave the other command's range out", async () => {
        const before = readProject();

        await ask(mixedPrompt, {
            calls: mixedCalls,
            targetIds: ['clip-verse'],
            targetRanges: [{ startBeat: 4, endBeat: 5 }],
        });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    it("refuses the batch in the chat when the other command's range leaves a note out", async () => {
        const before = readProject();

        await ask(mixedPrompt, { calls: mixedCalls, targetIds: ['clip-verse'], targetRanges: at(16) });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(readProject()).toEqual(before);
    });

    it('accepts exact ranges for a clip on a track the same batch creates', async () => {
        await ask(
            'add a midi track named Blues Comp and add a midi clip named Twelve Bar on the Blues Comp track from beat 0 to beat 12',
            {
                calls: [
                    { name: 'addTrack', arguments: { name: 'Blues Comp', kind: 'midi', binding: 'comp' } },
                    { name: 'addClip', arguments: { trackId: '$comp', startBeat: 0, endBeat: 12, name: 'Twelve Bar' } },
                ],
                targetRanges: [{ startBeat: 0, endBeat: 12 }],
            }
        );

        expect(proposedRanges()).toEqual([[{ startBeat: 0, endBeat: 12 }]]);
        await confirmPendingChatActions({
            confirmationId: pendingActionConfirmationStore.value!.confirmations[0]!.id,
        });

        expect(lastReply()?.error).toBeUndefined();
        expect(
            trackStore.value?.tracks
                .find((track) => track.name === 'Blues Comp')
                ?.clips.map((clip) => [clip.startBeat, clip.endBeat])
        ).toEqual([[0, 12]]);
    });

    it('writes a section dip the same with or without stated ranges', async () => {
        const exact = await dipLeadVocalInChorus([{ startBeat: 48, endBeat: 80 }]);
        resetProject();

        const unstated = await dipLeadVocalInChorus([]);

        expect(exact).toMatchObject({ error: undefined, cards: [] });
        expect([Math.min(...exact.beats), Math.max(...exact.beats)]).toEqual([48, 80]);
        expect(unstated).toEqual(exact);
    });

    // The empty list already reached its card before beat ranges were derived; the missing list did not.
    it.each([
        { stated: 'an empty list', targetRanges: [] },
        { stated: 'no list', targetRanges: undefined },
    ])('brings a Prompt Bar request to its card at the command beats with $stated', async ({ targetRanges }) => {
        scriptModel({ calls: THREE_CHORDS, targetRanges });
        flushAutomergeStorageWrites();

        const submitted = await submitAdmittedPromptRequest({ prompt: CHORD_PROMPT, source: 'prompt-bar' });

        expect(submitted.status).toBe('awaiting-approval');
        expect(proposedRanges()).toEqual([CHORD_RANGES]);
    });

    it('keeps the generic text for a failure that is not a scope mismatch', async () => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());

        await ask(CHORD_PROMPT, { calls: THREE_CHORDS, targetRanges: CHORD_RANGES });

        expect(lastReply()?.content).toBe('Failed to execute prompt command.');
    });

    describe('stated ranges held to what each command writes', () => {
        beforeEach(seedSong);

        it.each([
            {
                reach: 'a clip end trimmed to another beat',
                prompt: TRIM_END_PROMPT,
                plan: { calls: [trimEnd(3)], targetIds: ['clip-verse'], targetRanges: at(8) },
            },
            {
                reach: 'a clip start trimmed to another beat',
                prompt: TRIM_START_PROMPT,
                plan: { calls: [trimStart(3)], targetIds: ['clip-verse'], targetRanges: at(8) },
            },
            {
                reach: 'a clip nudged by another distance',
                prompt: NUDGE_PROMPT,
                plan: { calls: [nudge(2)], targetIds: ['clip-verse'], targetRanges: at(8) },
            },
            {
                reach: 'a new clip outside the stated bars',
                prompt: NEW_CLIP_PROMPT,
                plan: { calls: newTrackClip(0, 12), targetRanges: span(16, 32) },
            },
            {
                reach: 'a whole clip quantized outside the stated bars',
                prompt: 'quantize notes in Verse in bars 1 to 2 to 0.5',
                plan: {
                    calls: [call('quantizeNotes', { clipId: 'clip-verse', gridSize: 0.5 })],
                    targetIds: ['clip-verse'],
                    targetRanges: span(16, 32),
                },
            },
            {
                reach: 'a whole track muted for a stated section',
                prompt: 'mute Bass in the Chorus',
                plan: { calls: [MUTE], targetIds: ['track-bass'], targetRanges: span(16, 32) },
            },
        ])('refuses $reach and says the scope did not match', async ({ prompt, plan }) => {
            const before = readProject();

            await askAndConfirm(prompt, plan);

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        });

        it.each([
            {
                prompt: 'trim clip end on Verse to beat 8',
                only: trimEnd(8),
                clips: [
                    [0, 8],
                    [16, 32],
                ],
            },
            {
                prompt: 'trim clip start on Verse to beat 8',
                only: trimStart(8),
                clips: [
                    [8, 16],
                    [16, 32],
                ],
            },
            {
                prompt: 'nudge clip Verse by 8 beats',
                only: nudge(8),
                clips: [
                    [8, 24],
                    [16, 32],
                ],
            },
        ])('applies "$prompt" while the stated beat is the one it names', async ({ prompt, only, clips }) => {
            await askAndConfirm(prompt, { calls: [only], targetIds: ['clip-verse'], targetRanges: at(8) });

            expect(lastReply()?.error).toBeUndefined();
            expect(clipsOf('Bass')).toEqual(clips);
        });

        it('adds the new clip in the stated bars', async () => {
            await askAndConfirm(NEW_CLIP_PROMPT, { calls: newTrackClip(16, 32), targetRanges: span(16, 32) });

            expect(lastReply()?.error).toBeUndefined();
            expect(clipsOf('Blues Comp')).toEqual([[16, 32]]);
        });

        it('refuses a stated range for a whole clip transpose', async () => {
            const before = readProject();

            await askAndConfirm('transpose notes in Verse up 12', {
                calls: [TRANSPOSE],
                targetIds: ['clip-verse'],
                targetRanges: span(0, 16),
            });

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(versePitches()).toEqual([60, 60]);
            expect(readProject()).toEqual(before);
        });

        it.each([
            { stated: 'a wider range', targetRanges: span(12, 36) },
            { stated: 'a narrower range', targetRanges: span(16, 28) },
            { stated: 'its exact range', targetRanges: span(16, 32) },
        ])('dips only the Chorus while the model states $stated', async ({ targetRanges }) => {
            await askAndConfirm(DIP_PROMPT, { calls: [dip('Chorus')], targetIds: ['track-vocal'], targetRanges });

            expect(lastReply()?.error).toBeUndefined();
            expect(dipSpan()).toEqual([16, 32]);
        });

        it.each([
            { stated: 'an empty list', targetRanges: [] },
            { stated: 'no list', targetRanges: undefined },
            { stated: 'the whole song', targetRanges: span(0, 32) },
        ])('mutes a track for the whole request while the model states $stated', async ({ targetRanges }) => {
            await askAndConfirm('mute Bass', { calls: [MUTE], targetIds: ['track-bass'], targetRanges });

            expect(lastReply()?.error).toBeUndefined();
            expect(bassMuted()).toBe(true);
        });

        it('reads no place in a section name the request states without "in" or "during"', async () => {
            await askAndConfirm('rename Bass to Chorus Bass', {
                calls: [call('renameTrack', { trackId: 'track-bass', name: 'Chorus Bass' })],
                targetIds: ['track-bass'],
                targetRanges: [],
            });

            expect(lastReply()?.error).toBeUndefined();
            expect(trackStore.value?.tracks[0]?.name).toBe('Chorus Bass');
        });

        it('dips the Chorus and mutes a track beside it', async () => {
            await askAndConfirm(`${DIP_PROMPT} and mute Bass`, {
                calls: [dip('Chorus'), MUTE],
                targetIds: ['track-vocal', 'track-bass'],
                targetRanges: span(16, 32),
            });

            expect(lastReply()?.error).toBeUndefined();
            expect(dipSpan()).toEqual([16, 32]);
            expect(bassMuted()).toBe(true);
        });

        it.each([
            {
                prompt: TRIM_END_PROMPT,
                only: trimEnd(8),
            },
            {
                prompt: NUDGE_PROMPT,
                only: nudge(8),
            },
            {
                prompt: 'transpose notes in Verse in bars 1 to 2 up 12',
                only: TRANSPOSE,
            },
        ])('refuses "$prompt" at a stated range that leaves its changes out', async ({ prompt, only }) => {
            const before = readProject();

            await askAndConfirm(prompt, { calls: [only], targetIds: ['clip-verse'], targetRanges: span(0, 8) });

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        });

        it('proposes one card with a dip and a mute both named for the Chorus', async () => {
            await ask(`${DIP_PROMPT} and mute Bass in the Chorus`, {
                calls: [dip('Chorus'), MUTE],
                targetIds: ['track-vocal', 'track-bass'],
                targetRanges: span(16, 32),
            });

            expect(proposedRanges()).toEqual([span(16, 32)]);
            await confirmPendingChatActions({
                confirmationId: pendingActionConfirmationStore.value!.confirmations[0]!.id,
            });

            expect(dipSpan()).toEqual([16, 32]);
            expect(bassMuted()).toBe(true);
        });

        it('accepts a marker the stated range leaves out beside a track the batch creates', async () => {
            await ask('add a midi track named Blues Comp and add a marker at beat 16 named Chorus', {
                calls: [call('addTrack', { name: 'Blues Comp', kind: 'midi', binding: 'comp' }), marker(16)],
                targetRanges: span(0, 8),
            });

            expect(lastReply()?.error).toBeUndefined();
            expect(proposedRanges()).toEqual([at(16)]);
        });
    });

    describe("clip and note edits held to the application's own ranges", () => {
        beforeEach(seedSong);

        afterEach(() => {
            timelineEditingStore.set({ ...timelineEditingStore.value!, rippleEditing: false });
        });

        const removeVerse = call('removeClip', { clipId: 'clip-verse' });
        // Everything the application derives for the removal: the clip, its track and its notes.
        const REMOVAL_IDS = ['track-bass', 'clip-verse', 'note-1', 'note-2'];
        // A ripple also shifts the later clip on that track.
        const RIPPLE_REMOVAL_IDS = [...REMOVAL_IDS, 'clip-hook'];

        it.each([
            {
                reach: 'a note whose song beat only the clip-relative range holds',
                prompt: 'add notes to the Hook clip in bars 5 to 6',
                plan: { calls: [notes('clip-hook', 0)], targetIds: ['clip-hook'], targetRanges: span(0, 8) },
                ripple: false,
            },
            {
                reach: 'a clip that lies outside the stated bars',
                prompt: 'add notes to the Hook clip in bars 1 to 2',
                plan: { calls: [notes('clip-hook', 0)], targetIds: ['clip-hook'], targetRanges: span(0, 8) },
                ripple: false,
            },
            {
                reach: 'a trim that cuts beats past the stated range',
                prompt: 'trim clip end on Verse to beat 8',
                plan: { calls: [trimEnd(8)], targetIds: ['clip-verse'], targetRanges: span(4, 12) },
                ripple: false,
            },
            {
                reach: 'a removal that ripples later clips',
                prompt: 'delete clip Verse',
                plan: { calls: [removeVerse], targetIds: RIPPLE_REMOVAL_IDS, targetRanges: span(0, 16) },
                ripple: true,
            },
            {
                reach: 'a trim whose removed beats the range holds',
                prompt: 'trim clip end on Verse to beat 8',
                plan: { calls: [trimEnd(8)], targetIds: ['clip-verse'], targetRanges: span(0, 16) },
                ripple: false,
            },
        ])('refuses $reach', async ({ prompt, plan, ripple }) => {
            timelineEditingStore.set({ ...timelineEditingStore.value!, rippleEditing: ripple });
            const before = readProject();

            await askAndConfirm(prompt, plan);

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        });

        it('refuses a looped clip trim stated as the beats it cuts, since its loop changes too', async () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) =>
                        clip.id === 'clip-verse' ? { ...clip, loopEnabled: true } : clip
                    ),
                })),
            });
            const before = readProject();

            await askAndConfirm('trim clip end on Verse to beat 8', {
                calls: [trimEnd(8)],
                targetIds: ['clip-verse'],
                targetRanges: span(8, 16),
            });

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        });

        it('refuses a stated range for a removal', async () => {
            const before = readProject();

            await ask('delete clip Verse', { calls: [removeVerse], targetIds: REMOVAL_IDS, targetRanges: span(0, 16) });

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        });

        it('offers a card for a removal that ripples later clips while no range is stated', async () => {
            timelineEditingStore.set({ ...timelineEditingStore.value!, rippleEditing: true });

            await ask('delete clip Verse', { calls: [removeVerse], targetIds: RIPPLE_REMOVAL_IDS });

            expect(lastReply()?.error).toBeUndefined();
            expect(proposedRanges()).toHaveLength(1);
        });

        it('refuses new-clip notes stated by the clip span alone', async () => {
            const before = readProject();

            await askAndConfirm(`${NEW_CLIP_PROMPT} and add notes to it`, {
                calls: [
                    call('addTrack', { name: 'Blues Comp', kind: 'midi', binding: 'comp' }),
                    call('addClip', {
                        trackId: '$comp',
                        startBeat: 16,
                        endBeat: 32,
                        name: 'Twelve Bar',
                        binding: 'bar',
                    }),
                    notes('$bar', 0),
                ],
                targetRanges: span(16, 32),
            });

            expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
            expect(proposedRanges()).toEqual([]);
            expect(readProject()).toEqual(before);
        });
    });

    it('keeps the stated scope for a workflow batch instead of deriving ranges from its commands', () => {
        const grounded = groundCompiledCommandBatch({
            toolCalls: [marker(16)],
            context: getProjectContext(),
            prompt: 'add a marker at beat 16 named Chorus',
            projectRevision: undefined,
            workflowCapabilityId: 'stem-import-starting-mix',
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: 'Do it.',
                constraints: [],
                scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            },
        });

        expect(grounded.status).toBe('grounded');
        if (grounded.status !== 'grounded') {
            return;
        }
        expect(grounded.providerProposal?.scope.targetRanges).toEqual([]);
    });

    it('refuses a whole-arrangement stated scope for a sidechain batch the resolver scopes as a workflow', async () => {
        const kick = storeTrack('track-kick', 'Kick', 'audio', []);
        const bass = storeTrack('track-bass', 'Bass', 'midi', [
            midiClip('clip-verse', 'Verse', 0, 16),
            midiClip('clip-hook', 'Hook', 16, 32),
        ]);
        bass.devices = [
            {
                id: 'device-bass-compressor',
                name: 'Bass Compressor',
                type: 'builtin-sidechain-compressor',
                bypassed: false,
                parameterValues: {},
            },
        ];
        trackStore.set({ tracks: [kick, bass], selectedTrackId: null, ghostClips: [] });

        await ask('connect the Kick to the Bass compressor sidechain input', {
            calls: [
                call('addSidechainRoute', {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass',
                    targetDeviceId: 'device-bass-compressor',
                }),
            ],
            targetIds: ['track-kick', 'track-bass', 'device-bass-compressor'],
            targetRanges: span(0, 32),
        });

        expect(lastReply()).toMatchObject({ content: SCOPE_REFUSAL_REPLY, error: SCOPE_REFUSAL });
        expect(proposedRanges()).toEqual([]);
    });
});

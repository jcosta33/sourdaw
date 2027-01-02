import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    const input = Object.assign(new EventTarget(), { id: 'live-input', name: 'Live input', manufacturer: 'Test' });
    const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), onstatechange: null };
    Object.defineProperty(navigator, 'requestMIDIAccess', {
        configurable: true,
        value: () => Promise.resolve(access),
    });
});

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    startRecording,
    stopRecording,
    admitRecordingMidiNoteOn,
    admitRecordingMidiNoteOff,
    admitRecordingMidiExpression,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getRecordingMidiAdmission,
    retireRecordingMidiAdmission,
    takeOwnsRecordingRoot,
    recordingMidiSourceBeatAt,
    isRecordingMidiInputExcluded,
} from '#/modules/Arrangement/useCases';
import { builtinSynthVoice, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { playheadPositionRef, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { isTransportIdle, stopPlayback } from '#/modules/Transport/useCases';

import { recordedControllerTakeState } from '../../../repositories/webMidi/recordedControllerTakeState';
import { activeNotes } from '../../../repositories/webMidi/state';
import { defaultMidiStoreState, midiStore } from '../../../stores/midiStore';
import { getWebMidiInputHandlers } from '../../getWebMidiInputHandlers';
import { isOverdubLanding } from '../../recordedControllerTake/isOverdubLanding';
import { waitForOverdubLanding } from '../../recordedControllerTake/waitForOverdubLanding';
import { destroyWebMidi } from '../destroyWebMidi';
import { disposeWebMidiSubscriptions } from '../disposeWebMidiSubscriptions';
import { handleWebMidiMessage } from '../handleWebMidiMessage';
import { initWebMidi } from '../initWebMidi';
import { setRecordingMidiAdmissionPort } from '../recordingMidiAdmissionPort';
import { resetMidiState } from '../resetMidiState';
import { setMidiInputTrack } from '../setMidiInputTrack';
import { setWebMidiRuntimeEventBus } from '../setWebMidiRuntimeEventBus';
import { subscribeToRecordedControllerTake } from '../subscribeToRecordedControllerTake';

fillCommandRegisteredPorts();
registerDeviceEnginePorts();
registerSupportingServicePorts();

const TRACK_ID = 'track-midi';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const mocks = vi.hoisted(() => {
    const audioClock = { currentTime: 0, baseLatency: 0, outputLatency: 0 };
    let capturedAudioTerminal:
        | ((result: {
              kind: 'completed';
              buffer: { duration: number };
              sampleZeroContextFrame: number;
              sampleRate: number;
          }) => void)
        | null = null;
    return {
        audioClock,
        getAudioContext: vi.fn(() => audioClock),
        getCompensationDelay: vi.fn(() => 0),
        getMixLatencySeconds: vi.fn(() => 0),
        cacheAudioBuffer: vi.fn(),
        startAudioRecording: vi.fn((_trackId, terminal) => {
            capturedAudioTerminal = terminal;
            return Promise.resolve(true);
        }),
        stopAudioRecording: vi.fn(() => {
            const terminal = capturedAudioTerminal;
            capturedAudioTerminal = null;
            terminal?.({ kind: 'completed', buffer: { duration: 2 }, sampleZeroContextFrame: 0, sampleRate: 48000 });
            return Promise.resolve();
        }),
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: mocks.cacheAudioBuffer,
    getAudioContext: mocks.getAudioContext,
    getCompensationDelay: mocks.getCompensationDelay,
    getMixLatencySeconds: mocks.getMixLatencySeconds,
    startAudioRecording: mocks.startAudioRecording,
    stopAudioRecording: mocks.stopAudioRecording,
    prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn(() => true),
    releasePreparedAudioRecording: vi.fn(),
}));

function recordingTrack(): Track {
    return {
        id: TRACK_ID,
        name: 'MIDI',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: true,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

async function holdSnapshotTransaction(): Promise<{ release: () => void; settled: Promise<unknown> }> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const settled = transactSnapshot(async () => {
        markStarted();
        await released;
    });
    await started;
    return { release, settled };
}

describe('overdub notes and controller undo integration', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('overdub notes undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getWebMidiInputHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [recordingTrack()],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        setRecordingMidiAdmissionPort({
            admitRecordingMidiNoteOn,
            admitRecordingMidiNoteOff,
            admitRecordingMidiExpression,
            findOpenRecordingMidiAdmission,
            findOpenRecordingMidiMemberAdmission,
            getRecordingMidiAdmission,
            retireRecordingMidiAdmission,
            takeOwnsRecordingRoot,
            recordingMidiSourceBeatAt,
            isRecordingMidiInputExcluded,
        });
        transportStore.set({
            ...transportStore.value!,
            isRecording: false,
            overdubEnabled: false,
            isLooping: false,
            playheadPosition: 4,
        });
        resetMidiState();
        activeNotes.clear();
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        subscribeToRecordedControllerTake();

        const audioEngine = readAudioEngine();
        const gainNode = {} as GainNode;
        vi.spyOn(audioEngine, 'ensureTrackStrip').mockReturnValue({
            trackId: TRACK_ID,
            gainNode,
            preFaderTap: gainNode,
            faderNode: gainNode,
            vcaGainNode: gainNode,
            postFaderGain: gainNode,
            carrierGate: gainNode,
            postFaderSendGate: gainNode,
            preFaderSendGate: gainNode,
            panNode: {} as StereoPannerNode,
            panLawGain: gainNode,
            analyserNode: {} as AnalyserNode,
            meterNode: null,
            muted: false,
            nativeCarried: false,
            directOutputMuted: false,
            soloGated: false,
            soloed: false,
            deviceNodes: [],
            midiFxNodes: [],
            meterBuffer: new Float32Array(),
        });
        vi.spyOn(audioEngine, 'getTrackStrip').mockReturnValue(undefined);
        const realVoice = builtinSynthVoice.read('overdubNotesUndo.integration.spec');
        const mockScheduleNote = vi.fn<typeof realVoice.scheduleNote>();
        vi.spyOn(builtinSynthVoice, 'read').mockReturnValue({
            ...realVoice,
            scheduleNote: mockScheduleNote,
        });

        Object.defineProperty(audioEngine.context, 'currentTime', {
            configurable: true,
            writable: true,
            value: mocks.audioClock.currentTime,
        });
        setGestureClockSource({
            getAudioTimeSeconds: () => mocks.audioClock.currentTime,
            readNativeCursorBeats: () => null,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        transportStore.set({ ...transportStore.value!, isRecording: false, overdubEnabled: false });
        disposeWebMidiSubscriptions();
        destroyWebMidi();
        const audioEngine = readAudioEngine();
        Reflect.deleteProperty(audioEngine.context, 'currentTime');
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        activeNotes.clear();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    const sendMidi = async (beat: number, seconds: number, ...bytes: number[]): Promise<void> => {
        mocks.audioClock.currentTime = seconds;
        const audioEngine = readAudioEngine();
        (audioEngine.context as { currentTime: number }).currentTime = seconds;
        playheadPositionRef.current = beat;
        transportStore.set({ ...transportStore.value!, playheadPosition: beat });
        await handleWebMidiMessage({ data: Uint8Array.from(bytes), timeStamp: undefined });
    };

    async function startLiveTake(): Promise<string> {
        await initWebMidi();
        setMidiInputTrack(TRACK_ID);
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        transportStore.set({ ...transportStore.value!, isRecording: true });
        return provisional.id;
    }

    it('lands overdubbed notes and controller rows as ONE undoable action, removing both on Undo and restoring the same ids on Redo', async () => {
        const clipId = await startLiveTake();
        await sendMidi(4.25, 0.125, 0x90, 60, 100);
        await sendMidi(4.75, 0.375, 0x80, 60, 0);
        await sendMidi(4.5, 0.25, 0xb0, 1, 55);
        await stopRecording(12);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const takeNotes = structuredClone(midiStore.value?.notesByClipId[clipId] ?? []);
        const takeCc = structuredClone(midiStore.value?.ccByClipId[clipId] ?? []);

        transportStore.set({ ...transportStore.value!, overdubEnabled: true });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        await sendMidi(6.25, 1.125, 0x90, 64, 100);
        await sendMidi(6.5, 1.25, 0xb0, 1, 90);
        await sendMidi(6.75, 1.375, 0x80, 64, 0);
        await sendMidi(7.0, 1.5, 0xe0, 0, 96);

        await stopRecording(8);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(2);
        const overdubbedNotes = structuredClone(midiStore.value?.notesByClipId[clipId] ?? []);
        const overdubbedCc = structuredClone(midiStore.value?.ccByClipId[clipId] ?? []);
        const overdubbedBend = structuredClone(midiStore.value?.pitchBendByClipId[clipId] ?? []);

        expect(overdubbedNotes.length).toBe(2);

        await undo();
        flushAutomergeStorageWrites();

        expect(midiStore.value?.notesByClipId[clipId]).toEqual(takeNotes);
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(takeCc);
        expect(midiStore.value?.pitchBendByClipId[clipId] ?? []).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();

        expect(midiStore.value?.notesByClipId[clipId]).toEqual(overdubbedNotes);
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(overdubbedCc);
        expect(midiStore.value?.pitchBendByClipId[clipId]).toEqual(overdubbedBend);
    });

    it('lands a notes-only overdub pass as one undo step and drops a notes list the pass created on Undo', async () => {
        const clipId = await startLiveTake();
        await sendMidi(4.5, 0.25, 0xb0, 1, 55);
        await stopRecording(12);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        flushAutomergeStorageWrites();

        expect(Object.hasOwn(midiStore.value?.notesByClipId ?? {}, clipId)).toBe(false);

        transportStore.set({ ...transportStore.value!, overdubEnabled: true });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        await sendMidi(6.25, 1.125, 0x90, 64, 100);
        await sendMidi(6.75, 1.375, 0x80, 64, 0);

        await stopRecording(8);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(2);
        const overdubbedNotes = structuredClone(midiStore.value?.notesByClipId[clipId] ?? []);
        expect(overdubbedNotes.length).toBe(1);

        await undo();
        flushAutomergeStorageWrites();

        expect(Object.hasOwn(midiStore.value?.notesByClipId ?? {}, clipId)).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();

        expect(midiStore.value?.notesByClipId[clipId]).toEqual(overdubbedNotes);
    });

    it('preserves a peer note edit made after the overdub when the overdub is undone', async () => {
        const clipId = await startLiveTake();
        await sendMidi(4.25, 0.125, 0x90, 60, 100);
        await sendMidi(4.75, 0.375, 0x80, 60, 0);
        await stopRecording(12);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        flushAutomergeStorageWrites();

        transportStore.set({ ...transportStore.value!, overdubEnabled: true });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        await sendMidi(6.25, 1.125, 0x90, 64, 100);
        await sendMidi(6.75, 1.375, 0x80, 64, 0);

        await stopRecording(8);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        const currentNotes = midiStore.value?.notesByClipId[clipId] ?? [];
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                ...midiStore.value!.notesByClipId,
                [clipId]: [
                    ...currentNotes,
                    { id: 'peer-note', pitch: 72, startBeat: 8, duration: 1, velocity: 100, channel: 0 },
                ],
            },
        });
        flushAutomergeStorageWrites();

        await undo();
        flushAutomergeStorageWrites();

        const notesAfterUndo = midiStore.value?.notesByClipId[clipId] ?? [];
        expect(notesAfterUndo.some((n) => n.id === 'peer-note')).toBe(true);
        expect(notesAfterUndo.some((n) => n.pitch === 64)).toBe(false);
    });

    it('waits on stopPlayback while an overdub pass with notes is still landing behind a snapshot transaction, so Undo undoes the overdub notes', async () => {
        const clipId = await startLiveTake();
        await sendMidi(4.25, 0.125, 0x90, 60, 100);
        await sendMidi(4.75, 0.375, 0x80, 60, 0);
        await stopRecording(12);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        flushAutomergeStorageWrites();

        transportStore.set({ ...transportStore.value!, overdubEnabled: true });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        await sendMidi(6.25, 1.125, 0x90, 64, 100);
        await sendMidi(6.75, 1.375, 0x80, 64, 0);

        const held = await holdSnapshotTransaction();
        let stopped = false;
        let settledEarly = false;
        let idleEarly = false;
        const stopping = stopPlayback().then(() => {
            stopped = true;
            return undefined;
        });
        try {
            await vi.waitFor(() => {
                expect(isOverdubLanding()).toBe(true);
            });
            settledEarly = stopped;
            idleEarly = isTransportIdle();
        } finally {
            held.release();
        }
        await held.settled;
        await stopping;

        expect(settledEarly).toBe(false);
        expect(idleEarly).toBe(false);
        expect(isTransportIdle()).toBe(true);

        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(2);

        await undo();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clipId] ?? [];
        expect(notes.some((n) => n.pitch === 60)).toBe(true);
        expect(notes.some((n) => n.pitch === 64)).toBe(false);
    });

    it('lands a suffix-window note released after commitRecording describe and before finish via appendOverdubControllers across Undo/Redo', async () => {
        const arrangementHandlers = getArrangementHandlers();
        const originalCommit = arrangementHandlers.commitRecording;
        if (originalCommit.previewExecution !== 'unsupported-external') {
            throw new Error('Suffix-window fixture requires the recording handler’s external contract');
        }
        clearHandlerRegistry();
        registerHandlerMap(getWebMidiInputHandlers());
        registerHandlerMap({
            ...arrangementHandlers,
            commitRecording: {
                ...originalCommit,
                execute: (action, context) => {
                    const result = originalCommit.execute(action, context);
                    if (!result || result instanceof Promise || result.status !== 'written' || !result.afterCommit) {
                        return result;
                    }
                    const originalAfterCommit = result.afterCommit;
                    return {
                        ...result,
                        afterCommit: async () => {
                            await sendMidi(5.25, 0.625, 0x90, 64, 100);
                            await sendMidi(5.75, 0.875, 0x80, 64, 0);
                            transportStore.set({ ...transportStore.value!, isRecording: false });
                            await originalAfterCommit();
                        },
                    };
                },
            },
        });

        const clipId = await startLiveTake();
        await sendMidi(4.25, 0.125, 0x90, 60, 100);
        await sendMidi(4.75, 0.375, 0x80, 60, 0);

        await stopRecording(12);
        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(2);
        const allNotes = structuredClone(midiStore.value?.notesByClipId[clipId] ?? []);
        expect(allNotes.map((n) => n.pitch)).toEqual([60, 64]);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]).toBeUndefined();
        expect(undoHistoryStore.value?.past).toHaveLength(0);

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60]);

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]).toEqual(allNotes);
    });

    it('keeps a carried-over take note in commitRecording and lands the next take overdub note via appendOverdubControllers', async () => {
        const clipId = await startLiveTake();
        await sendMidi(4.25, 0.125, 0x90, 60, 100);
        await sendMidi(4.75, 0.375, 0x80, 60, 0);

        const held = await holdSnapshotTransaction();
        let stoppingFirst!: ReturnType<typeof stopRecording>;
        try {
            transportStore.set({ ...transportStore.value!, isRecording: false });
            stoppingFirst = stopRecording(8);

            transportStore.set({ ...transportStore.value!, overdubEnabled: true });
            expect(startRecording(6)).toEqual([]);
            transportStore.set({ ...transportStore.value!, isRecording: true });

            // Pre-describe carried-over notes and CCs still belong to Take 1's commitRecording entry.
            await sendMidi(6.25, 1.125, 0x90, 64, 100);
            await sendMidi(6.5, 1.25, 0xb0, 1, 55);
            await sendMidi(6.75, 1.375, 0x80, 64, 0);
            expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60, 64]);
        } finally {
            held.release();
        }
        await held.settled;
        await stoppingFirst;
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60, 64]);
        expect(midiStore.value?.ccByClipId[clipId]?.map((c) => c.value)).toEqual([55]);

        // After Take 1's commit finishes while Take 2 is still recording, notes and CCs buffer as overdub.
        await sendMidi(7.25, 1.625, 0x90, 67, 100);
        await sendMidi(7.5, 1.75, 0xb0, 1, 90);
        await sendMidi(7.75, 1.875, 0x80, 67, 0);
        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60, 64]);

        await stopRecording(8);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(2);
        const allNotes = structuredClone(midiStore.value?.notesByClipId[clipId] ?? []);
        const allCc = structuredClone(midiStore.value?.ccByClipId[clipId] ?? []);
        expect(allNotes.map((n) => n.pitch)).toEqual([60, 64, 67]);
        expect(allCc.map((c) => c.value)).toEqual([55, 90]);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60, 64]);
        expect(midiStore.value?.ccByClipId[clipId]?.map((c) => c.value)).toEqual([55]);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]).toBeUndefined();
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60, 64]);
        expect(midiStore.value?.ccByClipId[clipId]?.map((c) => c.value)).toEqual([55]);

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]).toEqual(allNotes);
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(allCc);
    });

    it('does not leak a post-commit note-off into midiStore while openedClipIds still holds the committed clipId', async () => {
        const clipId = await startLiveTake();
        await sendMidi(4.25, 0.125, 0x90, 60, 100);
        await sendMidi(4.75, 0.375, 0x80, 60, 0);

        await stopRecording(8);
        flushAutomergeStorageWrites();

        expect(transportStore.value?.isRecording).toBe(true);
        expect(activeRecordingRef.current).toEqual([]);
        expect(recordedControllerTakeState.openedClipIds.has(clipId)).toBe(true);
        expect(recordedControllerTakeState.committedClipIds.has(clipId)).toBe(true);

        await sendMidi(6.25, 1.125, 0x90, 64, 100);
        await sendMidi(6.75, 1.375, 0x80, 64, 0);
        flushAutomergeStorageWrites();

        expect(midiStore.value?.notesByClipId[clipId]?.map((n) => n.pitch)).toEqual([60]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[clipId]).toBeUndefined();
    });
});

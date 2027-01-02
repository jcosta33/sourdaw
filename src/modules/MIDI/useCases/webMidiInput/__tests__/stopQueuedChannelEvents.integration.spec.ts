import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    admitRecordingMidiExpression,
    admitRecordingMidiNoteOff,
    admitRecordingMidiNoteOn,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getArrangementHandlers,
    getRecordingMidiAdmission,
    isRecordingMidiInputExcluded,
    recordingMidiSourceBeatAt,
    retireRecordingMidiAdmission,
    startRecording,
    takeOwnsRecordingRoot,
} from '#/modules/Arrangement/useCases';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    playheadClockRef,
    playheadPositionRef,
    playheadWrapCountRef,
    setGestureClockSource,
    tempoMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';

import { processRealtimeMidiInput } from '../../../repositories/webMidi/processRealtimeMidiInput';
import { recordedControllerTakeState } from '../../../repositories/webMidi/recordedControllerTakeState';
import { resetInputDeviceControllerState } from '../../../repositories/webMidi/resetInputDeviceControllerState';
import { setMpeEnabledInternal } from '../../../repositories/webMidi/setMpeEnabledInternal';
import { activeNotes, channelToNote } from '../../../repositories/webMidi/state';
import { defaultMidiStoreState, midiStore } from '../../../stores/midiStore';
import { handleWebMidiMessage } from '../handleWebMidiMessage';
import { setRecordingMidiAdmissionPort } from '../recordingMidiAdmissionPort';
import { setMidiInputTrack } from '../setMidiInputTrack';
import { subscribeToRecordedControllerTake } from '../subscribeToRecordedControllerTake';
import { webMidiSubscriptionState } from '../webMidiSubscriptionState';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();
registerSupportingServicePorts();
const audioEngine = readAudioEngine();

const TRACK_ID = 'track-recording';

const mocks = vi.hoisted(() => {
    const audioClock = { currentTime: 0, baseLatency: 0, outputLatency: 0 };
    return {
        audioClock,
        getAudioContext: vi.fn(() => audioClock),
        getCompensationDelay: vi.fn(() => 0),
        getMixLatencySeconds: vi.fn(() => 0),
        notifyUser: vi.fn<(message: string, level: string) => void>(),
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: mocks.getAudioContext,
    getCompensationDelay: mocks.getCompensationDelay,
    getMixLatencySeconds: mocks.getMixLatencySeconds,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

const liveMidiGate = vi.hoisted(() => ({ pending: null as Promise<void> | null }));
vi.mock('../../../repositories/webMidi/processRealtimeMidiInput', () => ({
    processRealtimeMidiInput: vi.fn(async () => {
        await liveMidiGate.pending;
        return [];
    }),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function createGate(): { pending: Promise<void>; release: () => void } {
    let release = (): void => {};
    const pending = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { pending, release };
}

function midiTrackWithYeast(): Track {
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
        devices: [{ id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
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

function committedEntryCount(): number {
    return (undoHistoryStore.value?.past ?? []).filter(
        (entry) => entry.kind === 'action' && entry.action.type === 'commitRecording'
    ).length;
}

function midiEvent(bytes: number[]): { data: Uint8Array; timeStamp: number } {
    return { data: new Uint8Array(bytes), timeStamp: performance.now() };
}

type MidiLearnState = NonNullable<typeof midiLearnStore.value>;

const emptyMidiLearnState: MidiLearnState = {
    mappingsSchemaVersion: 1,
    mappings: [],
    isLearning: false,
    learningTarget: null,
};

function startRollingRecordingAtBeatFive(): { id: string } {
    tempoMapStore.set({ changes: [] });
    mocks.audioClock.currentTime = 0.5;
    vi.spyOn(performance, 'now').mockReturnValue(500);
    playheadClockRef.hold = null;
    playheadClockRef.beat = 5;
    playheadClockRef.audioTimeSeconds = 0.5;
    playheadClockRef.pendingLoopSeam = null;
    playheadPositionRef.current = 5;
    playheadWrapCountRef.current = 0;
    const [clip] = startRecording(4);
    if (!clip) {
        throw new Error('Missing recording clip');
    }
    transportStore.set({
        ...transportStore.value!,
        tempo: 120,
        isPlaying: true,
        isRecording: true,
        isLooping: false,
        playheadPosition: 5,
    });
    return clip;
}

function stubTrackStrip(): void {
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
}

function resetRecordedTakeState(): void {
    recordedControllerTakeState.buffers.clear();
    recordedControllerTakeState.openedClipIds.clear();
    recordedControllerTakeState.committedClipIds.clear();
    recordedControllerTakeState.heldPedalSeeds.clear();
    recordedControllerTakeState.bendRangeSeeds.clear();
    recordedControllerTakeState.heldWheelSeeds.clear();
    recordedControllerTakeState.carriedOverClips.clear();
}

describe('queued channel events retained at recording Stop (#5773)', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('stop queued channel events');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        midiLearnStore.set(structuredClone(emptyMidiLearnState));
        trackStore.set({ tracks: [midiTrackWithYeast()], selectedTrackId: TRACK_ID, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        resetRecordedTakeState();
        resetInputDeviceControllerState();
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
        activeNotes.clear();
        channelToNote.clear();
        playheadClockRef.pendingLoopSeam = null;
        playheadWrapCountRef.current = 0;
        setMidiInputTrack(TRACK_ID);
        setMpeEnabledInternal(false);
        transportStore.set({
            ...transportStore.value!,
            tempo: 120,
            isPlaying: false,
            isRecording: false,
            isLooping: false,
            playheadPosition: 5,
        });
        Object.defineProperty(audioEngine.context, 'currentTime', {
            configurable: true,
            get: () => mocks.audioClock.currentTime,
        });
        setGestureClockSource({
            getAudioTimeSeconds: () => mocks.audioClock.currentTime,
            readNativeCursorBeats: () => null,
        });
        mocks.audioClock.currentTime = 0;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getMixLatencySeconds.mockReturnValue(0);
        mocks.notifyUser.mockClear();
        vi.mocked(processRealtimeMidiInput).mockClear();
        stubTrackStrip();
        subscribeToRecordedControllerTake();
    });

    afterEach(() => {
        webMidiSubscriptionState.disposeRecordedControllerTakeSubscription?.();
        webMidiSubscriptionState.disposeRecordedControllerTakeSubscription = null;
        vi.restoreAllMocks();
        Reflect.deleteProperty(audioEngine.context, 'currentTime');
        liveMidiGate.pending = null;
        agentProjectRepairStateStore.set(null);
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        midiLearnStore.set(structuredClone(emptyMidiLearnState));
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        resetRecordedTakeState();
        resetInputDeviceControllerState();
        activeNotes.clear();
        channelToNote.clear();
        setMidiInputTrack(null);
        setMpeEnabledInternal(false);
        setGestureClockSource({
            getAudioTimeSeconds: () => mocks.audioClock.currentTime,
            readNativeCursorBeats: () => null,
        });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('records member expression at the strike in arrival order while an earlier release is pending', async () => {
        setMpeEnabledInternal(true);
        const clip = startRollingRecordingAtBeatFive();

        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));

        const gate = createGate();
        const entered = createGate();
        vi.mocked(processRealtimeMidiInput).mockImplementationOnce(async () => {
            entered.release();
            await gate.pending;
            return [];
        });
        mocks.audioClock.currentTime = 0.6;
        const release = handleWebMidiMessage(midiEvent([0x81, 60, 0]));
        await entered.pending;

        mocks.audioClock.currentTime = 0.7;
        const bend = handleWebMidiMessage(midiEvent([0xe1, 0, 96]));
        const pressure = handleWebMidiMessage(midiEvent([0xd1, 45]));
        const slide = handleWebMidiMessage(midiEvent([0xb1, 74, 60]));

        mocks.audioClock.currentTime = 0.8;
        const strike = handleWebMidiMessage(midiEvent([0x91, 64, 100]));
        mocks.audioClock.currentTime = 0.9;
        const laterBend = handleWebMidiMessage(midiEvent([0xe1, 0, 32]));
        const laterPressure = handleWebMidiMessage(midiEvent([0xd1, 85]));
        const laterSlide = handleWebMidiMessage(midiEvent([0xb1, 74, 100]));

        mocks.audioClock.currentTime = 1;
        const finalRelease = handleWebMidiMessage(midiEvent([0x81, 64, 0]));
        gate.release();
        await Promise.all([release, bend, pressure, slide, strike, laterBend, laterPressure, laterSlide, finalRelease]);
        await stopPlayback();
        flushAutomergeStorageWrites();

        const note = midiStore.value?.notesByClipId[clip.id]?.find((candidate) => candidate.pitch === 64);
        expect(note).toMatchObject({
            pitchBend: 4096,
            pressure: 45,
            slide: 60,
            expression: {
                pitchBend: [{ offsetBeats: expect.closeTo(0.2), value: -4096 }],
                pressure: [{ offsetBeats: expect.closeTo(0.2), value: 85 }],
                slide: [{ offsetBeats: expect.closeTo(0.2), value: 100 }],
            },
        });
    });

    it('records a queued member slide that acts after MIDI Learn is canceled', async () => {
        setMpeEnabledInternal(true);
        const clip = startRollingRecordingAtBeatFive();
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));

        const gate = createGate();
        const entered = createGate();
        vi.mocked(processRealtimeMidiInput).mockImplementationOnce(async () => {
            entered.release();
            await gate.pending;
            return [];
        });
        const release = handleWebMidiMessage(midiEvent([0x81, 60, 0]));
        await entered.pending;

        midiLearnStore.set({
            ...emptyMidiLearnState,
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: TRACK_ID },
        });
        const slide = handleWebMidiMessage(midiEvent([0xb1, 74, 73]));
        midiLearnStore.set(structuredClone(emptyMidiLearnState));
        gate.release();
        await release;
        await slide;

        mocks.audioClock.currentTime = 0.8;
        await handleWebMidiMessage(midiEvent([0x91, 64, 100]));
        mocks.audioClock.currentTime = 1;
        await handleWebMidiMessage(midiEvent([0x81, 64, 0]));
        await stopPlayback();
        flushAutomergeStorageWrites();

        const note = midiStore.value?.notesByClipId[clip.id]?.find((candidate) => candidate.pitch === 64);
        expect(note?.slide).toBe(73);
    });

    it('retains a queued CC behind a pending note-on when Stop completes before the worker resolves', async () => {
        const clip = startRollingRecordingAtBeatFive();

        void handleWebMidiMessage(midiEvent([0xb0, 64, 127]));

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const noteOn = handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const queuedCc = handleWebMidiMessage(midiEvent([0xb1, 64, 64]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        const committedCc = midiStore.value?.ccByClipId[clip.id] ?? [];
        const rawCc = getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.ccByClipId[clip.id] ?? [];
        expect(committedCc.map((row) => [row.channel, row.controller, row.value])).toEqual([
            [0, 64, 127],
            [1, 64, 64],
            [0, 64, 0],
            [1, 64, 0],
        ]);
        expect(rawCc).toEqual(committedCc);
        expect(committedEntryCount()).toBe(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual(committedCc);

        const afterRedoCc = structuredClone(midiStore.value?.ccByClipId[clip.id] ?? []);
        gate.release();
        await noteOn;
        await queuedCc;
        flushAutomergeStorageWrites();

        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual(afterRedoCc);
        expect(recordedControllerTakeState.buffers.size).toBe(0);
    });

    it('retains queued non-member pitch bend with MPE off and keeps Undo/Redo and post-Stop release clean', async () => {
        const clip = startRollingRecordingAtBeatFive();

        void handleWebMidiMessage(midiEvent([0xe0, 0, 96]));

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const noteOn = handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const queuedBend = handleWebMidiMessage(midiEvent([0xe1, 0, 32]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        const committedBends = midiStore.value?.pitchBendByClipId[clip.id] ?? [];
        const rawBends = getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.pitchBendByClipId[clip.id] ?? [];
        expect(committedBends.map((row) => [row.channel, row.value, row.channelScoped])).toEqual([
            [0, 4096, true],
            [1, -4096, true],
        ]);
        expect(rawBends).toEqual(committedBends);
        expect(committedEntryCount()).toBe(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.pitchBendByClipId[clip.id] ?? []).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.pitchBendByClipId[clip.id] ?? []).toEqual(committedBends);

        const afterRedoBends = structuredClone(midiStore.value?.pitchBendByClipId[clip.id] ?? []);
        gate.release();
        await noteOn;
        await queuedBend;
        flushAutomergeStorageWrites();

        expect(midiStore.value?.pitchBendByClipId[clip.id] ?? []).toEqual(afterRedoBends);
        expect(recordedControllerTakeState.buffers.size).toBe(0);
    });

    it('with MPE on, retains queued master pitch bend and excludes member pitch bend and slide', async () => {
        setMpeEnabledInternal(true);
        const clip = startRollingRecordingAtBeatFive();

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const masterNoteOn = handleWebMidiMessage(midiEvent([0x90, 60, 100]));
        const masterBend = handleWebMidiMessage(midiEvent([0xe0, 0, 96]));
        const memberNoteOn = handleWebMidiMessage(midiEvent([0x91, 64, 100]));
        const memberBend = handleWebMidiMessage(midiEvent([0xe1, 0, 32]));
        const memberSlide = handleWebMidiMessage(midiEvent([0xb1, 74, 90]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        const committedBends = midiStore.value?.pitchBendByClipId[clip.id] ?? [];
        const committedCc = midiStore.value?.ccByClipId[clip.id] ?? [];
        expect(committedBends.map((row) => [row.channel, row.value, row.channelScoped])).toEqual([
            [0, 4096, undefined],
        ]);
        expect(committedCc).toEqual([]);

        gate.release();
        await masterNoteOn;
        await masterBend;
        await memberNoteOn;
        await memberBend;
        await memberSlide;
        flushAutomergeStorageWrites();

        expect(midiStore.value?.pitchBendByClipId[clip.id] ?? []).toEqual(committedBends);
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual([]);
    });

    it('does not double-record queued CC or pitch bend when the held note-on resolves before Stop', async () => {
        const clip = startRollingRecordingAtBeatFive();

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const noteOn = handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const queuedCc = handleWebMidiMessage(midiEvent([0xb1, 64, 64]));
        const queuedBend = handleWebMidiMessage(midiEvent([0xe1, 0, 32]));

        gate.release();
        await noteOn;
        await queuedCc;
        await queuedBend;

        await stopPlayback();
        flushAutomergeStorageWrites();

        const committedCc = midiStore.value?.ccByClipId[clip.id] ?? [];
        const committedBends = midiStore.value?.pitchBendByClipId[clip.id] ?? [];
        expect(committedCc.map((row) => [row.channel, row.controller, row.value])).toEqual([
            [1, 64, 64],
            [1, 64, 0],
        ]);
        expect(committedBends.map((row) => [row.channel, row.value])).toEqual([[1, -4096]]);
    });

    it('preserves arrival order, RPN state, and excludes unconsumed mapped CCs', async () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'map-cc6',
                    channel: 1,
                    cc: 6,
                    targetType: 'trackGain',
                    trackId: TRACK_ID,
                    minValue: 0,
                    maxValue: 1,
                },
                {
                    id: 'map-cc1',
                    channel: 1,
                    cc: 1,
                    targetType: 'trackPan',
                    trackId: TRACK_ID,
                    minValue: -50,
                    maxValue: 50,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });
        const clip = startRollingRecordingAtBeatFive();

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const noteOn = handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const rpnMsb = handleWebMidiMessage(midiEvent([0xb1, 101, 0]));
        const rpnLsb = handleWebMidiMessage(midiEvent([0xb1, 100, 0]));
        const dataEntry = handleWebMidiMessage(midiEvent([0xb1, 6, 12]));
        const mappedCc1 = handleWebMidiMessage(midiEvent([0xb1, 1, 99]));
        const sustainCc = handleWebMidiMessage(midiEvent([0xb1, 64, 64]));
        const queuedBend = handleWebMidiMessage(midiEvent([0xe1, 0, 96]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        const committedCc = midiStore.value?.ccByClipId[clip.id] ?? [];
        const committedBends = midiStore.value?.pitchBendByClipId[clip.id] ?? [];
        expect(committedCc.map((row) => [row.channel, row.controller, row.value])).toEqual([
            [1, 101, 0],
            [1, 100, 0],
            [1, 6, 12],
            [1, 64, 64],
            [1, 64, 0],
        ]);
        expect(committedBends.map((row) => [row.channel, row.value])).toEqual([[1, 4096]]);

        gate.release();
        await Promise.all([noteOn, rpnMsb, rpnLsb, dataEntry, mappedCc1, sustainCc, queuedBend]);
        flushAutomergeStorageWrites();

        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual(committedCc);
        expect(midiStore.value?.pitchBendByClipId[clip.id] ?? []).toEqual(committedBends);
    });

    it('excludes a queued CC when MIDI Learn is actively capturing', async () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackGain', trackId: TRACK_ID },
        });
        const clip = startRollingRecordingAtBeatFive();

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const noteOn = handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const queuedCc = handleWebMidiMessage(midiEvent([0xb1, 64, 64]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual([]);

        gate.release();
        await noteOn;
        await queuedCc;
        flushAutomergeStorageWrites();

        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual([]);
    });

    it('does not write queued channel events to a replaced project root after authority reset', async () => {
        const clip = startRollingRecordingAtBeatFive();

        const gate = createGate();
        liveMidiGate.pending = gate.pending;
        const noteOn = handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const queuedCc = handleWebMidiMessage(midiEvent([0xb1, 64, 64]));

        resetCrdtProjectAuthority('switched project');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();

        await stopPlayback();
        flushAutomergeStorageWrites();

        expect(getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.ccByClipId[clip.id] ?? []).toEqual([]);

        gate.release();
        await noteOn;
        await queuedCc;
        flushAutomergeStorageWrites();

        expect(getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.ccByClipId[clip.id] ?? []).toEqual([]);
    });
});

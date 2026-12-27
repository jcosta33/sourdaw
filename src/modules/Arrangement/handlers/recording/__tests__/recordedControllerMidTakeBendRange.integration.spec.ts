import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const liveMidi = vi.hoisted(() => {
    const input = Object.assign(new EventTarget(), { id: 'live-input', name: 'Live input', manufacturer: 'Test' });
    const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), onstatechange: null };
    Object.defineProperty(navigator, 'requestMIDIAccess', {
        configurable: true,
        value: () => Promise.resolve(access),
    });
    return { input };
});

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { builtinSynthVoice } from '#/modules/AudioEngine/useCases';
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
import { midiStore } from '#/modules/MIDI/stores';
import {
    decodeRegisteredParameterState,
    destroyWebMidi,
    getWebMidiInputHandlers,
    initWebMidi,
    setMidiInputTrack,
    setRecordingMidiAdmissionPort,
    setWebMidiRuntimeEventBus,
    waitForOverdubLanding,
} from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { admitRecordingMidiExpression } from '../../../useCases/recording/admitRecordingMidiExpression';
import { admitRecordingMidiNoteOff } from '../../../useCases/recording/admitRecordingMidiNoteOff';
import { admitRecordingMidiNoteOn } from '../../../useCases/recording/admitRecordingMidiNoteOn';
import { findOpenRecordingMidiAdmission } from '../../../useCases/recording/findOpenRecordingMidiAdmission';
import { findOpenRecordingMidiMemberAdmission } from '../../../useCases/recording/findOpenRecordingMidiMemberAdmission';
import { getRecordingMidiAdmission } from '../../../useCases/recording/getRecordingMidiAdmission';
import { isRecordingMidiInputExcluded } from '../../../useCases/recording/isRecordingMidiInputExcluded';
import { recordingMidiSourceBeatAt } from '../../../useCases/recording/recordingMidiSourceBeatAt';
import { retireRecordingMidiAdmission } from '../../../useCases/recording/retireRecordingMidiAdmission';
import { startRecording } from '../../../useCases/recording/startRecording';
import { stopRecording } from '../../../useCases/recording/stopRecording';
import { takeOwnsRecordingRoot } from '../../../useCases/recording/takeOwnsRecordingRoot';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerSupportingServicePorts();
builtinSynthVoice.configure(synthVoices);

const TRACK_ID = 'track-midi';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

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

function sendLive(beat: number, ...bytes: number[]): void {
    transportStore.set({ ...transportStore.value!, playheadPosition: beat });
    liveMidi.input.dispatchEvent(Object.assign(new Event('midimessage'), { data: Uint8Array.from(bytes) }));
}

function sendRange(beat: number, semitones: number): void {
    sendLive(beat, 0xb0, 101, 0);
    sendLive(beat, 0xb0, 100, 0);
    sendLive(beat, 0xb0, 6, semitones);
    sendLive(beat, 0xb0, 38, 0);
}

function sendNullRpn(beat: number): void {
    sendLive(beat, 0xb0, 101, 127);
    sendLive(beat, 0xb0, 100, 127);
}

function rangesAt(clipId: string, ...beats: number[]): (number | undefined)[] {
    const channelRows = (midiStore.value?.ccByClipId[clipId] ?? [])
        .filter((row) => row.channel === 0)
        .toSorted((left, right) => left.beat - right.beat);
    return beats.map(
        (beat) => decodeRegisteredParameterState(channelRows.filter((row) => row.beat <= beat)).bendRangeSemitones
    );
}

describe('carried-over clip bend-range commit order and undo/redo identity (#5534)', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('carried-over mid-take bend range integration');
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
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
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
            overdubEnabled: true,
            isLooping: false,
            playheadPosition: 4,
        });
    });

    afterEach(() => {
        transportStore.set({ ...transportStore.value!, isRecording: false, overdubEnabled: false });
        destroyWebMidi();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('preserves each take bend range and exact row IDs across mid-take commit, undo, and redo', async () => {
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        await initWebMidi();
        setMidiInputTrack(TRACK_ID);

        // Keyboard declares 12 semitones before Take A starts.
        sendRange(4, 12);
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        const clipId = provisional.id;
        transportStore.set({ ...transportStore.value!, isRecording: true });
        sendLive(5, 0xe0, 0, 96); // beat 1
        sendLive(7, 0xe0, 0, 96); // beat 3

        // Gate Take A's commit behind a held snapshot transaction.
        const held = await holdSnapshotTransaction();
        transportStore.set({ ...transportStore.value!, isRecording: false });
        const stoppingA = stopRecording(8);

        // Keyboard switches to 2 semitones + Null RPN; Take B starts into Take A's clip.
        sendRange(5, 2);
        sendNullRpn(5);
        expect(startRecording(5)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        sendLive(5.5, 0xe0, 0, 96); // beat 1.5

        // Release Take A's commit mid-take.
        held.release();
        await held.settled;
        await stoppingA;
        flushAutomergeStorageWrites();

        const takeACommittedCc = structuredClone(midiStore.value?.ccByClipId[clipId]);
        const takeACommittedBend = structuredClone(midiStore.value?.pitchBendByClipId[clipId]);
        const takeAEntry = undoHistoryStore.value?.past[0];
        const takeARedo = takeAEntry && 'redoAction' in takeAEntry ? takeAEntry.redoAction : undefined;
        expect(takeARedo?.type).toBe('restoreRecording');
        const takeASnapshot = takeARedo?.type === 'restoreRecording' ? takeARedo.payload : undefined;
        expect(takeACommittedCc).toEqual(takeASnapshot?.midiCcSnapshot);
        expect(takeACommittedBend).toEqual(takeASnapshot?.midiPitchBendSnapshot);
        expect(rangesAt(clipId, 1, 1.5, 3)).toEqual([12, 2, 12]);

        // Take B records a bend at beat 2.5 and ends.
        sendLive(6.5, 0xe0, 0, 96); // beat 2.5
        const entriesBefore = undoHistoryStore.value?.past.length ?? 0;
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await vi.waitFor(() => {
            expect(undoHistoryStore.value?.past.length ?? 0).toBe(entriesBefore + 1);
        });
        await waitForOverdubLanding();
        flushAutomergeStorageWrites();

        const fullCc = structuredClone(midiStore.value?.ccByClipId[clipId]);
        const fullBend = structuredClone(midiStore.value?.pitchBendByClipId[clipId]);
        expect(rangesAt(clipId, 1, 1.5, 2.5, 3)).toEqual([12, 2, 2, 12]);

        // Undo once (Take B overdub pass).
        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(takeACommittedCc);
        expect(midiStore.value?.pitchBendByClipId[clipId]).toEqual(takeACommittedBend);
        expect(rangesAt(clipId, 1, 1.5, 3)).toEqual([12, 2, 12]);

        // Redo once (Take B overdub pass).
        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(fullCc);
        expect(midiStore.value?.pitchBendByClipId[clipId]).toEqual(fullBend);
        expect(rangesAt(clipId, 1, 1.5, 2.5, 3)).toEqual([12, 2, 2, 12]);

        // Undo twice (Take B + Take A).
        await undo();
        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value!.tracks[0]!.clips).toEqual([]);
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
        expect(midiStore.value?.pitchBendByClipId[clipId]).toBeUndefined();

        // Redo once (Take A).
        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(takeASnapshot?.midiCcSnapshot);
        expect(midiStore.value?.pitchBendByClipId[clipId]).toEqual(takeASnapshot?.midiPitchBendSnapshot);
        expect(rangesAt(clipId, 1, 1.5, 3)).toEqual([12, 2, 12]);

        // Redo again (Take B).
        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clipId]).toEqual(fullCc);
        expect(midiStore.value?.pitchBendByClipId[clipId]).toEqual(fullBend);
        expect(rangesAt(clipId, 1, 1.5, 2.5, 3)).toEqual([12, 2, 2, 12]);
    });
});

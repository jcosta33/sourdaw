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
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    admitRecordingMidiExpression,
    admitRecordingMidiNoteOff,
    admitRecordingMidiNoteOn,
    createTrack,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getArrangementHandlers,
    getRecordingMidiAdmission,
    isRecordingMidiInputExcluded,
    recordingMidiSourceBeatAt,
    retireRecordingMidiAdmission,
    startRecording,
    stopRecording,
    takeOwnsRecordingRoot,
} from '#/modules/Arrangement/useCases';
import { createAudioEngine } from '../../engineAccess/createAudioEngine';
import { readAudioEngine } from '../../engineAccess/readAudioEngine';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    loadCrdtProject,
    persistCrdtProject,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    createGrooveMidiEventProjector,
    destroyWebMidi,
    getWebMidiInputHandlers,
    initWebMidi,
    projectChannelBend,
    projectClipControllerEvents,
    setMidiInputTrack,
    setRecordingMidiAdmissionPort,
    setWebMidiRuntimeEventBus,
} from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import { playheadClockRef, playheadWrapCountRef, transportStore } from '#/modules/Transport/stores';
import { projectPpqEndpoints } from '#/modules/Transport/useCases';
import { resolvePianoPedalMove } from '#/utils/pianoPedalController';

import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { schedulePendingSuspends } from '../schedulePendingSuspends';
import { scheduleTrackClips } from '../scheduleTrackClips';
import { type PendingWorkletEvent } from '../types';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

builtinSynthVoice.configure(synthVoices);
registerSupportingServicePorts();

const TRACK_ID = 'track-midi';
const DEVICE_ID = 'gb-1';
const SAMPLE_RATE = 48_000;
/** At 120 BPM and 48 kHz one beat is 24 000 frames. */
const BEAT_FRAMES = 24_000;

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let idbInstallation: ReturnType<typeof installTransactionalIndexedDb> | null = null;
let inputClock: ReturnType<typeof createMockAudioContext> | null = null;

function setupProject(deviceType: string): void {
    idbInstallation = installTransactionalIndexedDb();
    inputClock = createMockAudioContext();
    const mockContext = Object.assign(inputClock, { baseLatency: 0, outputLatency: 0 });
    vi.stubGlobal(
        'AudioContext',
        vi.fn(function () {
            return mockContext;
        })
    );
    vi.stubGlobal(
        'AudioWorkletNode',
        vi.fn(function () {
            return createMockAudioNode('audio-worklet');
        })
    );
    fillAudioEngineToken(createAudioEngine());
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('recorded expression and controllers round-trip');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getWebMidiInputHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort(noActionHistoryMetadataPort);
    trackStore.set({
        tracks: [
            {
                ...createTrack({ id: TRACK_ID, name: deviceType, kind: 'midi', withoutDefaultDevice: true }),
                armed: true,
                devices: [
                    {
                        id: DEVICE_ID,
                        name: deviceType,
                        type: deviceType,
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        ],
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
        tempo: 120,
        isRecording: false,
        isPlaying: false,
        overdubEnabled: false,
        isLooping: false,
        playheadPosition: 0,
    });
}

async function saveAndReloadProject(): Promise<void> {
    vi.stubGlobal('Worker', undefined);
    flushAutomergeStorageWrites();
    await persistCrdtProject();

    removeCrdtDoc('root');
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    takeLaneStore.set({ lanes: [] });
    midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    expect(getCrdtDoc('root')).toBeUndefined();

    expect(await loadCrdtProject()).toBe(true);
    registerProjectSlotProjections();
    projectCrdtToStores({ resetProjections: true });
}

async function renderOffline(deviceType: string): Promise<{
    sustains: Array<{ position: number; sampleFrame: number | undefined }>;
    expressions: Array<{
        sampleFrame: number | undefined;
        note: number;
        channel: number;
        pressure: number;
        bendSemitones: number;
    }>;
    notes: Array<{ kind: 'on' | 'off'; sampleFrame: number | undefined; note: number; channel: number }>;
}> {
    const sustains: Array<{ position: number; sampleFrame: number | undefined }> = [];
    const expressions: Array<{
        sampleFrame: number | undefined;
        note: number;
        channel: number;
        pressure: number;
        bendSemitones: number;
    }> = [];
    const notes: Array<{ kind: 'on' | 'off'; sampleFrame: number | undefined; note: number; channel: number }> = [];

    const grandBouleControls = {
        setSustain: (position: number, sampleFrame?: number) => sustains.push({ position, sampleFrame }),
        setSostenuto: () => {},
        setUnaCorda: () => {},
    };
    const strategy: DeviceNodeEntry['strategy'] = {
        node: { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [] },
        acceptsNotes: true,
        setParam: () => {},
        resolveOfflineAutomation: () => null,
        controlChange: ({ controller, value, sampleFrame }) => {
            const move = resolvePianoPedalMove(controller, value);
            if (move?.pedal === 'sustain') {
                grandBouleControls.setSustain(move.position, sampleFrame);
            }
        },
        noteExpression: ({ sampleFrame, noteOrPad, channel, pressure, bendSemitones }) => {
            expressions.push({ sampleFrame, note: noteOrPad, channel, pressure, bendSemitones });
        },
    };
    const entry: DeviceNodeEntry = {
        deviceId: DEVICE_ID,
        deviceType,
        contributesAudio: true,
        node: strategy.node,
        strategy,
        instrumentControls: {
            noteOn: ({ sampleFrame, noteOrPad, channel }) => {
                notes.push({ kind: 'on', sampleFrame, note: noteOrPad, channel: channel ?? 0 });
            },
            noteOff: ({ sampleFrame, noteOrPad, channel }) => {
                notes.push({ kind: 'off', sampleFrame, note: noteOrPad, channel: channel ?? 0 });
            },
        },
    };
    const track = trackStore.value!.tracks.find(({ id }) => id === TRACK_ID)!;
    const midi = midiStore.value!;
    const events: PendingWorkletEvent[] = [];
    const offlineCtx = { sampleRate: SAMPLE_RATE, currentTime: 0 } as unknown as OfflineAudioContext;

    await scheduleTrackClips({
        offlineCtx,
        track,
        midi,
        trackInputNode: {} as GainNode,
        trackGainNode: {} as GainNode,
        trackPanNode: {} as StereoPannerNode,
        destination: {} as AudioNode,
        durationSeconds: 30,
        regionEndSeconds: 30,
        defaultTempo: 120,
        changes: [],
        projections: {
            projectMidiEvents: createGrooveMidiEventProjector(),
            projectPpqEndpoints,
            processYeastMidi: () => [],
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            selectMidiEventProbability: () => true,
            projectChordPitch: ({ pitch }) => pitch,
            evaluateAutomationValue: () => null,
            projectClipControllers: projectClipControllerEvents,
            projectChannelBend,
        },
        pendingWorkletEvents: events,
        allTracks: [track],
        deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        regionStartBeat: 0,
    });

    schedulePendingSuspends(offlineCtx, events, 30);
    return { sustains, expressions, notes };
}

describe('recorded expression and controllers survive save/reload into offline bounce (#3779)', () => {
    afterEach(async () => {
        vi.unstubAllGlobals();
        transportStore.set({ ...transportStore.value!, isRecording: false, isPlaying: false, overdubEnabled: false });
        destroyWebMidi();
        playheadClockRef.hold = null;
        playheadWrapCountRef.current = 0;
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        readAudioEngine().removeTrackStrip(TRACK_ID);
        inputClock = null;
        if (idbInstallation) {
            await idbInstallation.dispose();
            idbInstallation = null;
        }
    });

    it('preserves 10→90→20 MPE per-note pressure trajectory through record, save/reload, and offline render', async () => {
        setupProject('fermenter');
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        await initWebMidi();
        await executeAppAction({ type: 'enableMpe', payload: undefined });
        setMidiInputTrack(TRACK_ID);
        const [clip] = startRecording(0);
        expect(clip).toBeDefined();
        transportStore.set({ ...transportStore.value!, isRecording: true, isPlaying: true });

        const send = (beat: number, ...bytes: number[]): void => {
            inputClock!.currentTime = beat / 2;
            playheadClockRef.hold = { generation: 1, beat };
            const event = Object.assign(new Event('midimessage'), { data: Uint8Array.from(bytes) });
            Object.defineProperty(event, 'timeStamp', { value: undefined });
            liveMidi.input.dispatchEvent(event);
        };

        // MPE member channel 1: note-on, pressure 10 -> 90 -> 20, note-off.
        send(0.5, 0x91, 60, 100);
        send(1.0, 0xd1, 10);
        send(1.5, 0xd1, 90);
        send(2.0, 0xd1, 20);
        send(2.5, 0x81, 60, 0);
        await vi.waitFor(() => {
            expect(midiStore.value?.notesByClipId[clip!.id]).toHaveLength(1);
        });
        await stopRecording(4);
        transportStore.set({ ...transportStore.value!, isRecording: false, isPlaying: false });

        await saveAndReloadProject();
        const result = await renderOffline('fermenter');
        const pressurePoints = result.expressions
            .filter(({ note, channel }) => note === 60 && channel === 1)
            .map(({ sampleFrame, pressure }) => ({ sampleFrame, pressure }));
        expect(pressurePoints).toEqual([
            { sampleFrame: 1.0 * BEAT_FRAMES, pressure: 10 / 127 },
            { sampleFrame: 1.5 * BEAT_FRAMES, pressure: 90 / 127 },
            { sampleFrame: 2.0 * BEAT_FRAMES, pressure: 20 / 127 },
        ]);
    });

    it('preserves channel pitch bend-out / bend-return and Grand Boule CC64 sustain (ch 9) through record, save/reload, and offline render', async () => {
        setupProject('grand-boule');
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        await initWebMidi();
        await executeAppAction({ type: 'disableMpe', payload: undefined });
        setMidiInputTrack(TRACK_ID);
        const [clip] = startRecording(0);
        expect(clip).toBeDefined();
        transportStore.set({ ...transportStore.value!, isRecording: true, isPlaying: true });

        const send = (beat: number, ...bytes: number[]): void => {
            inputClock!.currentTime = beat / 2;
            playheadClockRef.hold = { generation: 1, beat };
            const event = Object.assign(new Event('midimessage'), { data: Uint8Array.from(bytes) });
            Object.defineProperty(event, 'timeStamp', { value: undefined });
            liveMidi.input.dispatchEvent(event);
        };

        // Note on ch 0; bend out (max +8191) then bend return (center 0); CC64 on ch 9 across note-off and pedal-up.
        send(0.5, 0x90, 60, 100);
        send(0.75, 0xb9, 64, 127);
        send(1.0, 0xe0, 127, 127);
        send(1.5, 0xe0, 0, 64);
        send(2.0, 0x80, 60, 0);
        send(3.0, 0xb9, 64, 0);
        await vi.waitFor(() => {
            expect(midiStore.value?.notesByClipId[clip!.id]).toHaveLength(1);
        });
        await stopRecording(4);
        transportStore.set({ ...transportStore.value!, isRecording: false, isPlaying: false });

        await saveAndReloadProject();
        const result = await renderOffline('grand-boule');

        expect(result.notes).toEqual([
            { kind: 'on', sampleFrame: 0.5 * BEAT_FRAMES, note: 60, channel: 0 },
            { kind: 'off', sampleFrame: 2.0 * BEAT_FRAMES, note: 60, channel: 0 },
        ]);
        expect(result.sustains).toEqual([
            { position: 1, sampleFrame: 0.75 * BEAT_FRAMES },
            { position: 0, sampleFrame: 3.0 * BEAT_FRAMES },
        ]);
        expect(result.expressions.map(({ sampleFrame, bendSemitones }) => ({ sampleFrame, bendSemitones }))).toEqual([
            { sampleFrame: 1.0 * BEAT_FRAMES, bendSemitones: (8191 / 8192) * 2 },
            { sampleFrame: 1.5 * BEAT_FRAMES, bendSemitones: 0 },
        ]);
    });
});

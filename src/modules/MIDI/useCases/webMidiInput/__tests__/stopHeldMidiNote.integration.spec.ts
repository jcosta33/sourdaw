import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    admitRecordingMidiExpression,
    admitRecordingMidiNoteOff,
    admitRecordingMidiNoteOn,
    discardRecording,
    captureRecordingCommitRetirement,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getRecordingMidiAdmission,
    getArrangementHandlers,
    retireRecordingMidiAdmission,
    startRecording,
    takeOwnsRecordingRoot,
    recordingMidiSourceBeatAt,
    isRecordingMidiInputExcluded,
    stageRecordingTake,
    selectTake,
    resolveClipsWithComping,
} from '#/modules/Arrangement/useCases';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeUserAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    playheadPositionRef,
    playheadClockRef,
    tempoMapStore,
    playheadWrapCountRef,
    setGestureClockSource,
    transportStore,
} from '#/modules/Transport/stores';
import { setPlayback, stopPlayback, waitUntilRecordingClosed } from '#/modules/Transport/useCases';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import { processRealtimeMidiInput } from '../../../repositories/webMidi/processRealtimeMidiInput';
import { recordedControllerTakeState } from '../../../repositories/webMidi/recordedControllerTakeState';
import { setMpeEnabledInternal } from '../../../repositories/webMidi/setMpeEnabledInternal';
import { activeNotes } from '../../../repositories/webMidi/state';
import { defaultMidiStoreState, midiStore } from '../../../stores/midiStore';
import { selectMidiNotesForRecordingPass } from '../../../stores/selectMidiNotesForRecordingPass';
import { getMidiNoteTransformHandlers } from '../../getMidiNoteTransformHandlers';
import { getWebMidiInputHandlers } from '../../getWebMidiInputHandlers';
import { waitForOverdubLanding } from '../../recordedControllerTake/waitForOverdubLanding';
import { handleWebMidiMessage } from '../handleWebMidiMessage';
import { midiMessageHandlerDependencies } from '../midiMessageHandlerDependencies';
import { recordChannelEvent } from '../recordChannelEvent';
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
let restorePunchHardware = (): void => {};

type RecordingTerminal = (result: {
    kind: 'completed';
    buffer: { duration: number };
    sampleZeroContextFrame: number;
    sampleRate: number;
}) => void;

const mocks = vi.hoisted(() => {
    const audioClock = { currentTime: 0, baseLatency: 0, outputLatency: 0 };
    let capturedAudioTerminal: RecordingTerminal | null = null;
    return {
        audioClock,
        getAudioContext: vi.fn(() => audioClock),
        getCompensationDelay: vi.fn(() => 0),
        getMixLatencySeconds: vi.fn(() => 0),
        cacheAudioBuffer: vi.fn(),
        notifyUser: vi.fn<(message: string, level: string) => void>(),
        startPlayback: vi.fn<(onRoll?: (contextSeconds: number, beat: number) => void) => Promise<void>>(
            async (onRoll) => {
                onRoll?.(audioClock.currentTime, 4);
            }
        ),
        startAudioRecording: vi.fn<(trackId: string, terminal: RecordingTerminal) => Promise<boolean>>(
            (_trackId, terminal) => {
                capturedAudioTerminal = terminal;
                return Promise.resolve(true);
            }
        ),
        // The real flush settles the capture and invokes its terminal; this mock
        // does the same, so the tracked commit is registered exactly where it is
        // in production.
        stopAudioRecording: vi.fn<() => Promise<void>>(() => {
            const terminal = capturedAudioTerminal;
            capturedAudioTerminal = null;
            terminal?.({ kind: 'completed', buffer: { duration: 2 }, sampleZeroContextFrame: 0, sampleRate: 48000 });
            return Promise.resolve();
        }),
    };
});

// The Arrangement handler graph imports this barrel too, so the real module is
// spread and only the recording collaborators are replaced.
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
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

/**
 * Holds the next `commitRecording` after its transaction has landed, so a test
 * can prove the stop path waits for the promise it owns rather than resolving
 * when an incidental microtask drain happens to have covered the commit. The
 * gate sits on the owning command entry both recording arms dispatch through,
 * so it needs no deep mock of the Arrangement recording module.
 */
const commitGate = vi.hoisted(() => ({
    beforeClipId: null as string | null,
    beforePending: null as Promise<void> | null,
    pending: null as Promise<void> | null,
    release: null as (() => void) | null,
}));

const liveMidiGate = vi.hoisted(() => ({ pending: null as Promise<void> | null }));
vi.mock('../../../repositories/webMidi/processRealtimeMidiInput', () => ({
    processRealtimeMidiInput: vi.fn(async () => {
        await liveMidiGate.pending;
        return [];
    }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeAppAction: async (...args: Parameters<typeof actual.executeAppAction>) => {
            if (args[0].type === 'commitRecording' && args[0].payload.clip.id === commitGate.beforeClipId) {
                await commitGate.beforePending;
            }
            await actual.executeAppAction(...args);
            if (args[0].type === 'commitRecording' && commitGate.pending) {
                await commitGate.pending;
            }
        },
    };
});

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

/** Field-identical replica of Arrangement's TrackDummy fixture, as other
 *  modules' specs keep their own copy rather than deep-importing a foreign
 *  `__tests__` helper. */
function recordingTrack(kind: 'audio' | 'midi'): Track {
    return {
        id: TRACK_ID,
        name: kind === 'audio' ? 'Audio' : 'MIDI',
        kind,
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

function committedEntryCount(): number {
    return (undoHistoryStore.value?.past ?? []).filter(
        (entry) => entry.kind === 'action' && entry.action.type === 'commitRecording'
    ).length;
}

describe('stopActiveRecording commit ordering (issue #4439)', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('stop active recording commit ordering');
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
        trackStore.set({ tracks: [recordingTrack('midi')], selectedTrackId: TRACK_ID, ghostClips: [] });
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
        activeNotes.clear();
        playheadClockRef.pendingLoopSeam = null;
        setMidiInputTrack(TRACK_ID);
        playheadWrapCountRef.current = 0;
        transportStore.set({
            ...transportStore.value!,
            isPlaying: false,
            isRecording: false,
            overdubEnabled: false,
            isLooping: false,
            playheadPosition: 8,
        });
        subscribeToRecordedControllerTake();
        mocks.startPlayback.mockClear();
        mocks.notifyUser.mockClear();
        mocks.audioClock.currentTime = 0;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getMixLatencySeconds.mockReturnValue(0);
        vi.mocked(processRealtimeMidiInput).mockClear();
    });

    afterEach(() => {
        webMidiSubscriptionState.disposeRecordedControllerTakeSubscription?.();
        webMidiSubscriptionState.disposeRecordedControllerTakeSubscription = null;
        vi.restoreAllMocks();
        Reflect.deleteProperty(audioEngine.context, 'currentTime');
        restorePunchHardware();
        restorePunchHardware = () => {};
        commitGate.beforeClipId = null;
        commitGate.beforePending = null;
        liveMidiGate.pending = null;
        agentProjectRepairStateStore.set(null);
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        recordedControllerTakeState.buffers.clear();
        recordedControllerTakeState.openedClipIds.clear();
        recordedControllerTakeState.committedClipIds.clear();
        recordedControllerTakeState.carriedOverClips.clear();
        recordedControllerTakeState.heldPedalSeeds.clear();
        recordedControllerTakeState.bendRangeSeeds.clear();
        recordedControllerTakeState.heldWheelSeeds.clear();
        recordedControllerTakeState.takeMixLatencySeconds = null;
        activeNotes.clear();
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

    it.each([
        { release: 'held', compensation: 0 },
        { release: 'released', compensation: 0 },
        { release: 'held', compensation: 0.005 },
    ])(
        'keeps a first-seam $release note with $compensation compensation in its selected pass through Stop',
        async ({ release, compensation }) => {
            trackStore.set({
                tracks: [
                    {
                        ...recordingTrack('midi'),
                        devices: [
                            { id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                        ],
                    },
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            tempoMapStore.set({ changes: [] });
            transportStore.set({
                ...transportStore.value!,
                tempo: 120,
                isPlaying: true,
                isRecording: false,
                isLooping: true,
                loopStart: 0,
                loopEnd: 8,
                playheadPosition: 6,
            });
            Object.defineProperty(audioEngine.context, 'currentTime', {
                configurable: true,
                get: () => mocks.audioClock.currentTime,
            });
            mocks.getMixLatencySeconds.mockReturnValue(compensation);
            mocks.audioClock.currentTime = 0.085;
            const [clip] = startRecording(6);
            if (!clip) {
                throw new Error('Missing recording clip');
            }
            transportStore.set({ ...transportStore.value!, isRecording: true });
            // Same planned first-boundary input emitted by stageLoopWrapTakes:
            // clip starts inside [0,8), so pass0 spans source [0,2) and pass1 opens.
            stageRecordingTake({
                trackId: TRACK_ID,
                clipId: clip.id,
                name: 'Take 2',
                startBeat: 0,
                endBeat: 8,
                sourceOffsetBeats: 0,
                recordingPassIndex: 0,
                passEndContextSeconds: 1.085,
                plannedPassEnd: true,
            });
            flushAutomergeStorageWrites();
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
            mocks.audioClock.currentTime = 1.1;
            vi.spyOn(performance, 'now').mockReturnValue(1100);
            playheadClockRef.hold = null;
            playheadClockRef.beat = 7.99;
            playheadClockRef.audioTimeSeconds = 1.08;
            playheadPositionRef.current = 7.99;
            playheadWrapCountRef.current = 0;
            playheadClockRef.pendingLoopSeam = {
                generation: playheadClockRef.generation,
                anchorBeat: playheadClockRef.beat,
                anchorAudioTimeSeconds: playheadClockRef.audioTimeSeconds,
                tempo: transportStore.value!.tempo,
                tempoMapChanges: tempoMapStore.value?.changes ?? null,
                audioTimeSeconds: 1.085,
                loopStart: 0,
                loopEnd: 8,
                passIndex: 1,
            };
            setGestureClockSource({
                getAudioTimeSeconds: () => mocks.audioClock.currentTime,
                readNativeCursorBeats: () => null,
            });
            await handleWebMidiMessage({ data: new Uint8Array([0x91, 60, 100]), timeStamp: 1100 });
            expect(activeNotes.get(createWebMidiNoteKey(1, 60))?.recordingPassIndex).toBe(1);
            expect(activeRecordingRef.midiAdmissions[0]?.onsetSourceBeat).toBeCloseTo(2.03 - compensation * 2, 9);
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    ...midiStore.value!.notesByClipId,
                    unrelated: [{ id: 'peer', pitch: 72, startBeat: 0, duration: 1, velocity: 90 }],
                },
            });
            flushAutomergeStorageWrites();
            await handleWebMidiMessage({ data: new Uint8Array([0x91, 62, 100]), timeStamp: 1095 });
            expect(activeNotes.get(createWebMidiNoteKey(1, 62))?.recordingPassIndex).toBe(1);
            if (release === 'released') {
                mocks.audioClock.currentTime = 1.15;
                await handleWebMidiMessage({
                    data: new Uint8Array([0x81, 60, 0]),
                    timeStamp: 1150,
                });
            }
            // Arrival publishes pass1 before Stop, which now seals on that pass.
            mocks.audioClock.currentTime = 1.2;
            playheadClockRef.beat = 0.23;
            playheadClockRef.audioTimeSeconds = 1.2;
            playheadPositionRef.current = 0.23;
            playheadWrapCountRef.current = 1;
            playheadClockRef.pendingLoopSeam = null;
            await stopPlayback();
            flushAutomergeStorageWrites();
            const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
            const raw = getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.notesByClipId[clip.id] ?? [];
            const incoming = takeLaneStore.value?.lanes[0]?.takes.find((take) => take.recordingPassIndex === 1);
            if (!incoming) {
                throw new Error('Missing incoming take');
            }
            await selectTake(TRACK_ID, incoming.id);
            await executeUserAppAction({
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, startBeat: 6, endBeat: 7, takeId: incoming.id },
            });
            const tracks = trackStore.value?.tracks ?? [];
            const resolved = resolveClipsWithComping(TRACK_ID, tracks[0]?.clips ?? []);
            const selected = resolved.find((entry) => entry.midiTakeRecordingPassIndex === 1);
            if (!selected) {
                throw new Error('Missing selected incoming programme');
            }
            const incomingRows = selectMidiNotesForRecordingPass(notes, selected.midiTakeRecordingPassIndex);
            expect(raw).toEqual(notes);
            expect(notes).toHaveLength(2);
            expect(notes.map((note) => note.recordingPassIndex)).toEqual([1, 1]);
            expect(notes[0]?.startBeat).toBeCloseTo(2.03 - compensation * 2, 9);
            expect(committedEntryCount()).toBe(1);
            expect(incomingRows.map((row) => row.pitch)).toEqual([60, 62]);
        }
    );

    it.each([
        { release: false, latency: 0 },
        { release: true, latency: 0 },
        { release: false, latency: 0.03 },
        { release: true, latency: 0.03 },
    ])(
        'bounds pending and late MIDI contributions with late release=$release latency=$latency',
        async ({ release, latency }) => {
            const descriptors = Object.getOwnPropertyDescriptors(audioEngine.context);
            Object.defineProperties(audioEngine.context, Object.getOwnPropertyDescriptors(createMockAudioContext()));
            restorePunchHardware = () => {
                for (const key of Object.keys(audioEngine.context)) {
                    if (!Object.hasOwn(descriptors, key)) {
                        Reflect.deleteProperty(audioEngine.context, key);
                    }
                }
                Object.defineProperties(audioEngine.context, descriptors);
            };
            trackStore.set({
                tracks: [
                    {
                        ...recordingTrack('midi'),
                        devices: [
                            { id: 'yeast-bound', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                        ],
                    },
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            let published = false;
            const ending = { contextSeconds: 1.515, midiPosition: { beat: 7.03, passIndex: 0 } };
            const [clip] = startRecording(4, undefined, undefined, () =>
                published ? { status: 'bounded', startContextSeconds: 0, ending } : { status: 'pending' }
            );
            if (!clip) {
                throw new Error('Missing bounded recording clip');
            }
            let beat = 4;
            Object.defineProperty(audioEngine.context, 'currentTime', {
                configurable: true,
                get: () => mocks.audioClock.currentTime,
            });
            Object.defineProperties(audioEngine.context, {
                baseLatency: { configurable: true, value: latency },
                outputLatency: { configurable: true, value: 0 },
            });
            setGestureClockSource({
                getAudioTimeSeconds: () => mocks.audioClock.currentTime,
                readNativeCursorBeats: () => beat,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, isRecording: true, playheadPosition: 4 });
            setMpeEnabledInternal(true);
            const event = (bytes: number[]) => ({ data: new Uint8Array(bytes), timeStamp: undefined });
            mocks.audioClock.currentTime = 0.1;
            await handleWebMidiMessage(event([0x91, 61, 100]));
            expect(activeNotes.get(createWebMidiNoteKey(1, 61))?.recordingExcluded).toBe(true);
            await handleWebMidiMessage(event([0x81, 61, 0]));
            published = true;
            mocks.audioClock.currentTime = 0.5;
            beat = 5;
            await handleWebMidiMessage(event([0x91, 60, 100]));
            await handleWebMidiMessage(event([0xd1, 40]));
            expect(activeRecordingRef.midiAdmissions).toHaveLength(1);
            expect(activeRecordingRef.midiAdmissions[0]?.expressionChanges).toHaveLength(1);
            const channelEvent = (value: number) => {
                const timeStamp = {
                    audioTime: mocks.audioClock.currentTime,
                    recordingBeat: beat,
                    recordingPassIndex: 0,
                };
                recordChannelEvent(midiMessageHandlerDependencies, {
                    trackId: TRACK_ID,
                    channel: 1,
                    timeStamp,
                    event: { kind: 'controlChange', controller: 1, value },
                });
                recordChannelEvent(midiMessageHandlerDependencies, {
                    trackId: TRACK_ID,
                    channel: 1,
                    timeStamp,
                    event: { kind: 'pitchBend', value },
                });
            };
            channelEvent(100);
            mocks.audioClock.currentTime = 1.525;
            beat = 7.05;
            await handleWebMidiMessage(event([0x92, 62, 100]));
            expect(activeNotes.get(createWebMidiNoteKey(2, 62))?.recordingExcluded).toBe(true);
            await handleWebMidiMessage(event([0x82, 62, 0]));
            await handleWebMidiMessage(event([0xd1, 100]));
            expect(activeRecordingRef.midiAdmissions).toHaveLength(1);
            expect(activeRecordingRef.midiAdmissions[0]?.expressionChanges).toHaveLength(1);
            channelEvent(101);
            if (release) {
                await handleWebMidiMessage(event([0x81, 60, 0]));
            }
            await stopPlayback();
            const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
            expect(notes).toHaveLength(1);
            expect(notes[0]?.pitch).toBe(60);
            expect(notes[0]?.startBeat).toBeCloseTo(1 - latency * 2, 10);
            expect(notes[0]!.startBeat + notes[0]!.duration).toBeCloseTo(3.03, 10);
            expect(
                midiStore.value?.ccByClipId[clip.id]?.filter((row) => row.controller === 1).map((row) => row.value)
            ).toEqual([100]);
            expect(midiStore.value?.pitchBendByClipId[clip.id]?.map((row) => row.value)).toEqual([100]);
            expect(committedEntryCount()).toBe(1);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
            await handleWebMidiMessage(event([0x81, 60, 0]));
            expect(midiStore.value?.notesByClipId[clip.id]).toEqual(notes);
            await undo();
            expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
            await redo();
            expect(midiStore.value?.notesByClipId[clip.id]).toEqual(notes);
            expect(isRecordingMidiInputExcluded(2)).toBe(false);
        }
    );

    it.each(['discard', 'root'] as const)(
        'retires the punch input bound after its captured %s terminal and clears it at Stop',
        async (route) => {
            const [clip] = startRecording(4, undefined, undefined, () => ({
                status: 'bounded',
                startContextSeconds: 0,
                ending: { contextSeconds: 1, midiPosition: { beat: 6, passIndex: 0 } },
            }));
            if (!clip) {
                throw new Error('Missing owned MIDI clip');
            }
            transportStore.set({ ...transportStore.value!, isRecording: true });
            expect(isRecordingMidiInputExcluded(0.5)).toBe(false);
            if (route === 'discard') {
                const retire = captureRecordingCommitRetirement(clip.id);
                expect(discardRecording(clip.id)).toBe(true);
                retire();
            } else {
                resetCrdtProjectAuthority('replace the owned punch root');
            }
            expect(isRecordingMidiInputExcluded(0.5)).toBe(true);
            await stopPlayback();
            expect(isRecordingMidiInputExcluded(0.5)).toBe(false);
            startRecording(4);
            transportStore.set({ ...transportStore.value!, isRecording: true });
            expect(isRecordingMidiInputExcluded(2)).toBe(false);
            await stopPlayback();
        }
    );

    it('records a note struck under a held pitch wheel with no bend of its own, through undo and redo', async () => {
        const descriptors = Object.getOwnPropertyDescriptors(audioEngine.context);
        Object.defineProperties(audioEngine.context, Object.getOwnPropertyDescriptors(createMockAudioContext()));
        restorePunchHardware = () => {
            for (const key of Object.keys(audioEngine.context)) {
                if (!Object.hasOwn(descriptors, key)) {
                    Reflect.deleteProperty(audioEngine.context, key);
                }
            }
            Object.defineProperties(audioEngine.context, descriptors);
        };
        Object.defineProperty(audioEngine.context, 'currentTime', {
            configurable: true,
            get: () => mocks.audioClock.currentTime,
        });
        const event = (bytes: number[]) => ({ data: new Uint8Array(bytes), timeStamp: undefined });
        const [clip] = startRecording(4);
        if (!clip) {
            throw new Error('expected a provisional MIDI clip');
        }
        transportStore.set({ ...transportStore.value!, isRecording: true });
        await handleWebMidiMessage(event([0xe0, 0x00, 0x60]));
        mocks.audioClock.currentTime = 0.5;
        await handleWebMidiMessage(event([0x90, 60, 100]));
        mocks.audioClock.currentTime = 1;
        await handleWebMidiMessage(event([0x80, 60, 0]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]).not.toHaveProperty('pitchBend');
        expect(notes[0]).not.toHaveProperty('pressure');
        expect(notes[0]).not.toHaveProperty('slide');
        expect(midiStore.value?.pitchBendByClipId[clip.id]?.map((row) => row.value)).toEqual([4096]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.notesByClipId[clip.id]).toEqual(notes);
        await undo();
        await redo();
        expect(midiStore.value?.notesByClipId[clip.id]).toStrictEqual(notes);
        await handleWebMidiMessage(event([0xe0, 0x00, 0x40]));
    });

    it('seals a held MIDI note in the one Stop command before its key-up can arrive', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional MIDI clip');
        }
        transportStore.set({ ...transportStore.value!, isRecording: true });
        flushAutomergeStorageWrites();
        // The live handler registers this note before awaiting Yeast. The
        // worker may still be held when the musician presses Stop.
        activeNotes.set(createWebMidiNoteKey(1, 60), {
            startTime: 0.5,
            startBeat: 5,
            channel: 1,
            note: 60,
            velocity: 100,
            trackId: TRACK_ID,
            recordingClipId: provisional.id,
            instrumentTrackId: TRACK_ID,
        });
        mocks.audioClock.currentTime = 1;

        await stopPlayback();

        const notes = midiStore.value?.notesByClipId[provisional.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ pitch: 60, velocity: 100 });
        expect(committedEntryCount()).toBe(1);
        await undo();
        expect(midiStore.value?.notesByClipId[provisional.id] ?? []).toEqual([]);
        await redo();
        expect(midiStore.value?.notesByClipId[provisional.id]).toEqual(notes);
    });

    it.each([
        { mode: 'MPE member reuse', mpeEnabled: true, channel: 1, secondPitch: 62, firstDuration: 1 },
        { mode: 'non-MPE same-pitch retrigger', mpeEnabled: false, channel: 1, secondPitch: 60, firstDuration: 1 },
        { mode: 'non-MPE polyphony', mpeEnabled: false, channel: 1, secondPitch: 62, firstDuration: 2 },
        { mode: 'MPE master polyphony', mpeEnabled: true, channel: 0, secondPitch: 62, firstDuration: 2 },
    ])(
        'seals queued $mode at the admitted event before Stop',
        async ({ mpeEnabled, channel, secondPitch, firstDuration }) => {
            trackStore.set({
                tracks: [
                    {
                        ...recordingTrack('midi'),
                        devices: [
                            { id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                        ],
                    },
                ],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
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
            const [clip] = startRecording(4);
            if (!clip) {
                throw new Error('Missing recording clip');
            }
            flushAutomergeStorageWrites();
            setMpeEnabledInternal(mpeEnabled);
            let beat = 5;
            Object.defineProperty(audioEngine.context, 'currentTime', {
                configurable: true,
                get: () => mocks.audioClock.currentTime,
            });
            mocks.audioClock.currentTime = 0.5;
            transportStore.set({
                ...transportStore.value!,
                isPlaying: true,
                isRecording: true,
                playheadPosition: beat,
            });
            playheadPositionRef.current = beat;
            setGestureClockSource({
                getAudioTimeSeconds: () => mocks.audioClock.currentTime,
                readNativeCursorBeats: () => beat,
            });
            let release!: () => void;
            liveMidiGate.pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            const event = (bytes: number[]) => ({ data: new Uint8Array(bytes) }) as MIDIMessageEvent;

            const first = handleWebMidiMessage(event([0x90 | channel, 60, 100]));
            expect(processRealtimeMidiInput).toHaveBeenCalledOnce();
            expect(activeNotes.get(createWebMidiNoteKey(channel, 60))?.recordingAdmissionId).toBe(
                activeRecordingRef.midiAdmissions[0]?.id
            );
            beat = 6;
            playheadPositionRef.current = beat;
            mocks.audioClock.currentTime = 1;
            const second = handleWebMidiMessage(event([0x90 | channel, secondPitch, 100]));
            expect(activeRecordingRef.midiAdmissions.map((item) => item.note)).toEqual([60, secondPitch]);
            expect(activeNotes.get(createWebMidiNoteKey(channel, secondPitch))?.recordingAdmissionId).toBe(
                secondPitch === 60 ? activeRecordingRef.midiAdmissions[0]?.id : undefined
            );
            beat = 7;
            playheadPositionRef.current = beat;
            mocks.audioClock.currentTime = 1.5;

            try {
                await stopPlayback();

                const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
                expect(
                    notes.map((note) => ({ pitch: note.pitch, startBeat: note.startBeat, duration: note.duration }))
                ).toEqual([
                    { pitch: 60, startBeat: 1, duration: firstDuration },
                    { pitch: secondPitch, startBeat: 2, duration: 1 },
                ]);
                expect(committedEntryCount()).toBe(1);
                await undo();
                expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
                await redo();
                expect(midiStore.value?.notesByClipId[clip.id]).toEqual(notes);
            } finally {
                release();
                await first;
                await second;
            }
        }
    );

    type OverdubClipSpec = { id: string; startBeat: number; endBeat: number };

    function prepareExistingClipOverdub(
        clipSpecs: readonly OverdubClipSpec[] = [{ id: 'existing-overdub-clip', startBeat: 4, endBeat: 8 }]
    ) {
        registerHandlerMap(getMidiNoteTransformHandlers());
        const clips = clipSpecs.map((spec) => ({
            ...spec,
            trackId: TRACK_ID,
            name: 'Existing',
            type: 'midi' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        }));
        const clip = clips[0]!;
        trackStore.set({
            tracks: [
                {
                    ...recordingTrack('midi'),
                    clips,
                    devices: [{ id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
                },
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        tempoMapStore.set({ changes: [] });
        transportStore.set({
            ...transportStore.value!,
            tempo: 120,
            isPlaying: true,
            isRecording: false,
            isLooping: false,
            overdubEnabled: true,
            playheadPosition: 6,
        });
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
        Object.defineProperty(audioEngine.context, 'currentTime', {
            configurable: true,
            get: () => mocks.audioClock.currentTime,
        });
        const clock = { beat: 6 };
        setGestureClockSource({
            getAudioTimeSeconds: () => mocks.audioClock.currentTime,
            readNativeCursorBeats: () => clock.beat,
        });
        mocks.audioClock.currentTime = 0;
        return { clip, clips, clock };
    }

    const midiEvent = (bytes: number[]) => ({ data: new Uint8Array(bytes), timeStamp: undefined });

    it('seals a note held through Stop into its enabled existing-clip merge overdub', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        expect(activeRecordingRef.current).toEqual([]);
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                ...midiStore.value!.notesByClipId,
                [clip.id]: [{ id: 'peer-note', pitch: 72, startBeat: 0, duration: 1, velocity: 90 }],
            },
        });
        flushAutomergeStorageWrites();

        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        expect(activeNotes.get(createWebMidiNoteKey(1, 60))?.startBeat).toBe(6.5);

        clock.beat = 7;
        mocks.audioClock.currentTime = 0.75;
        playheadPositionRef.current = 7;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        const raw = getCrdtDoc<{ midi?: typeof midiStore.value }>('root')?.midi?.notesByClipId[clip.id] ?? [];
        const sealed = notes.find((note) => note.id !== 'peer-note');
        expect(notes).toHaveLength(2);
        expect(raw).toEqual(notes);
        expect(sealed).toMatchObject({ pitch: 60, velocity: 100 });
        expect(sealed?.startBeat).toBeCloseTo(2.5, 9);
        expect(sealed?.duration).toBeCloseTo(0.5, 9);
        expect(notes[0]).toMatchObject({ id: 'peer-note', pitch: 72 });

        // A key-up after Stop belongs to no take and adds nothing.
        await handleWebMidiMessage(midiEvent([0x81, 60, 0]));
        expect(midiStore.value?.notesByClipId[clip.id]).toEqual(notes);

        await undo();
        expect(midiStore.value?.notesByClipId[clip.id]).toEqual([notes[0]]);
        await redo();
        expect(midiStore.value?.notesByClipId[clip.id]).toEqual(notes);
    });

    it('seals a held overdub note at its tempo-map end rather than the base tempo', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        tempoMapStore.set({ changes: [{ id: 'tempo-60', beat: 6, tempo: 60, curve: 'instant' }] });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));

        clock.beat = 6.75;
        mocks.audioClock.currentTime = 0.75;
        playheadPositionRef.current = 6.75;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ pitch: 60, velocity: 100 });
        expect(notes[0]?.startBeat).toBeCloseTo(2.5, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.25, 9);

        const passEntries = (undoHistoryStore.value?.past ?? []).filter(
            (entry) => entry.kind === 'action' && entry.action.type === 'appendOverdubControllers'
        );
        expect(passEntries).toHaveLength(1);
        await undo();
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
        await redo();
        expect(midiStore.value?.notesByClipId[clip.id]).toEqual(notes);
    });

    it('keeps an existing-clip overdub note released before Stop (control)', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        clock.beat = 6.8;
        mocks.audioClock.currentTime = 0.65;
        playheadPositionRef.current = 6.8;
        await handleWebMidiMessage(midiEvent([0x81, 60, 0]));

        clock.beat = 7;
        mocks.audioClock.currentTime = 0.75;
        playheadPositionRef.current = 7;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ pitch: 60, velocity: 100 });
        expect(notes[0]?.startBeat).toBeCloseTo(2.5, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.3, 9);
    });

    it('opens an ordinary new recording clip when merge overdub is disabled over an existing clip', async () => {
        const { clip } = prepareExistingClipOverdub();
        transportStore.set({ ...transportStore.value!, overdubEnabled: false });

        const started = startRecording(6);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        expect(started).toHaveLength(1);
        expect(started[0]?.id).not.toBe(clip.id);
        expect(started[0]?.trackId).toBe(TRACK_ID);
        expect(activeRecordingRef.current).toEqual([started[0]!.id]);
        await stopPlayback();
    });

    it('lands a held overdub note with the pass controller rows as one undo step', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        clock.beat = 6.6;
        mocks.audioClock.currentTime = 0.55;
        playheadPositionRef.current = 6.6;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 7;
        mocks.audioClock.currentTime = 0.75;
        playheadPositionRef.current = 7;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        const cc = midiStore.value?.ccByClipId[clip.id] ?? [];
        expect(notes.map((note) => note.pitch)).toEqual([60]);
        expect(cc.map((row) => ({ controller: row.controller, value: row.value }))).toEqual([
            { controller: 1, value: 100 },
        ]);
        const passEntries = (undoHistoryStore.value?.past ?? []).filter(
            (entry) => entry.kind === 'action' && entry.action.type === 'appendOverdubControllers'
        );
        expect(passEntries).toHaveLength(1);
        await undo();
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual([]);
        await redo();
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toHaveLength(1);
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toHaveLength(1);
    });

    it('refuses to seal a held overdub note into a clip incarnation replaced before Stop', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        flushAutomergeStorageWrites();
        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));

        await executeAppAction({ type: 'removeClip', payload: { clipId: clip.id } }, { skipUndo: true });
        await executeAppAction(
            {
                type: 'addClip',
                payload: {
                    id: clip.id,
                    trackId: TRACK_ID,
                    startBeat: 4,
                    endBeat: 8,
                    name: 'Replacement',
                    type: 'midi',
                },
            },
            { skipUndo: true }
        );

        clock.beat = 7;
        mocks.audioClock.currentTime = 0.75;
        playheadPositionRef.current = 7;
        await stopPlayback();
        flushAutomergeStorageWrites();

        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
    });

    it('refuses to seal a held overdub note into a replaced project root', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));

        resetCrdtProjectAuthority('replace the held overdub root');
        await stopPlayback();
        flushAutomergeStorageWrites();

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Recording stopped — the project switched branches while recording, so it was not kept.',
            'warning'
        );
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
    });

    it('lands a Pause take’s controller rows and sealed held note as one undo step', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.5;
        playheadPositionRef.current = 6.5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        clock.beat = 6.6;
        mocks.audioClock.currentTime = 0.55;
        playheadPositionRef.current = 6.6;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 7;
        mocks.audioClock.currentTime = 0.75;
        playheadPositionRef.current = 7;
        const observed: Array<{ isPlaying: boolean; isRecording: boolean }> = [];
        const stopObserving = transportStore.subscribe((transport) => {
            if (transport) {
                observed.push({ isPlaying: transport.isPlaying, isRecording: transport.isRecording });
            }
        });
        try {
            setPlayback(false);
            await waitForOverdubLanding();
            await waitUntilRecordingClosed();
            flushAutomergeStorageWrites();
        } finally {
            stopObserving();
        }
        expect(observed.some((state) => state.isPlaying && !state.isRecording)).toBe(false);

        expect(transportStore.value?.isPlaying).toBe(false);
        expect(transportStore.value?.isRecording).toBe(false);

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        const cc = midiStore.value?.ccByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ pitch: 60, velocity: 100 });
        expect(notes[0]?.startBeat).toBeCloseTo(2.5, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.5, 9);
        expect(cc.map((row) => ({ controller: row.controller, value: row.value }))).toEqual([
            { controller: 1, value: 100 },
        ]);
        expect(cc[0]?.beat).toBeCloseTo(2.6, 9);

        const passEntries = (undoHistoryStore.value?.past ?? []).filter(
            (entry) => entry.kind === 'action' && entry.action.type === 'appendOverdubControllers'
        );
        expect(passEntries).toHaveLength(1);
        await undo();
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual([]);
        await redo();
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual(notes);
        expect(midiStore.value?.ccByClipId[clip.id] ?? []).toEqual(cc);
    });

    it('files an admitted overdub note into the clip recording placement selects', async () => {
        const { clips, clock } = prepareExistingClipOverdub([
            { id: 'clip-a', startBeat: 4, endBeat: 6 },
            { id: 'clip-b', startBeat: 7, endBeat: 8 },
        ]);
        const [clipA, clipB] = clips as [(typeof clips)[number], (typeof clips)[number]];
        expect(startRecording(5)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        // Audio time follows the beat at 120 BPM: 0.1 beat = 0.05 s.
        clock.beat = 7.2;
        mocks.audioClock.currentTime = 0.2;
        playheadPositionRef.current = 7.2;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        expect(activeRecordingRef.midiAdmissions[0]?.clipId).toBe(clipB.id);
        expect(activeRecordingRef.midiAdmissions[0]?.onsetSourceBeat).toBeCloseTo(0.2, 9);

        clock.beat = 7.3;
        mocks.audioClock.currentTime = 0.25;
        playheadPositionRef.current = 7.3;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 7.5;
        mocks.audioClock.currentTime = 0.35;
        playheadPositionRef.current = 7.5;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const noteClipIds = Object.keys(midiStore.value?.notesByClipId ?? {}).filter(
            (id) => (midiStore.value?.notesByClipId[id] ?? []).length > 0
        );
        const controllerClipIds = Object.keys(midiStore.value?.ccByClipId ?? {}).filter(
            (id) => (midiStore.value?.ccByClipId[id] ?? []).length > 0
        );
        expect(noteClipIds).toEqual([clipB.id]);
        expect(controllerClipIds).toEqual([clipB.id]);
        expect(midiStore.value?.notesByClipId[clipA.id] ?? []).toEqual([]);
        expect(midiStore.value?.ccByClipId[clipA.id] ?? []).toEqual([]);

        const notes = midiStore.value?.notesByClipId[clipB.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(0.2, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.3, 9);
        const cc = midiStore.value?.ccByClipId[clipB.id] ?? [];
        expect(cc).toHaveLength(1);
        expect(cc[0]).toMatchObject({ controller: 1, value: 100 });
        expect(cc[0]?.beat).toBeCloseTo(0.3, 9);
    });

    it('files a gap overdub note and controller into the nearest clip placement picks', async () => {
        const { clips, clock } = prepareExistingClipOverdub([
            { id: 'clip-a', startBeat: 4, endBeat: 6 },
            { id: 'clip-b', startBeat: 7, endBeat: 8 },
        ]);
        const [clipA, clipB] = clips as [(typeof clips)[number], (typeof clips)[number]];
        // Started inside B, yet 6.2 is nearer A: the admission hint follows the
        // placement rule (nearest clip), not the slot the take opened on.
        expect(startRecording(7)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        // Audio time follows the beat at 120 BPM: 0.1 beat = 0.05 s.
        clock.beat = 6.2;
        mocks.audioClock.currentTime = 0.2;
        playheadPositionRef.current = 6.2;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        expect(activeRecordingRef.midiAdmissions[0]?.clipId).toBe(clipA.id);
        expect(activeRecordingRef.midiAdmissions[0]?.onsetSourceBeat).toBeCloseTo(2.2, 9);

        clock.beat = 6.3;
        mocks.audioClock.currentTime = 0.25;
        playheadPositionRef.current = 6.3;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 6.5;
        mocks.audioClock.currentTime = 0.35;
        playheadPositionRef.current = 6.5;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const noteClipIds = Object.keys(midiStore.value?.notesByClipId ?? {}).filter(
            (id) => (midiStore.value?.notesByClipId[id] ?? []).length > 0
        );
        const controllerClipIds = Object.keys(midiStore.value?.ccByClipId ?? {}).filter(
            (id) => (midiStore.value?.ccByClipId[id] ?? []).length > 0
        );
        expect(noteClipIds).toEqual([clipA.id]);
        expect(controllerClipIds).toEqual([clipA.id]);
        expect(midiStore.value?.notesByClipId[clipB.id] ?? []).toEqual([]);
        expect(midiStore.value?.ccByClipId[clipB.id] ?? []).toEqual([]);

        const notes = midiStore.value?.notesByClipId[clipA.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(2.2, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.3, 9);
        const cc = midiStore.value?.ccByClipId[clipA.id] ?? [];
        expect(cc).toHaveLength(1);
        expect(cc[0]?.beat).toBeCloseTo(2.3, 9);
    });

    it('keeps a latency-rewound onset inside the loop in the clip the loop rescue selects', async () => {
        const { clips, clock } = prepareExistingClipOverdub([
            { id: 'loop-clip', startBeat: 4, endBeat: 6 },
            { id: 'after-loop-clip', startBeat: 9, endBeat: 10 },
        ]);
        const [loopClip, afterLoopClip] = clips as [(typeof clips)[number], (typeof clips)[number]];
        transportStore.set({
            ...transportStore.value!,
            isLooping: true,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 3.5,
        });
        // 0.02 s at 120 BPM is 0.04 beat: the raw 4.02 onset is inside the loop
        // while its compensated 3.98 falls before loopStart, so the rescue picks
        // the loop clip nearest the compensated beat. Recording started on the
        // after-loop clip, the only target the old start-beat capture kept.
        mocks.getMixLatencySeconds.mockReturnValue(0.02);
        expect(startRecording(9)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        // One wrap has been counted: the compensated 3.98 onset is folded to
        // 7.98 by the capture while the placement reads 3.98 and clamps to 0.
        playheadWrapCountRef.current = 1;
        clock.beat = 4.02;
        mocks.audioClock.currentTime = 1;
        playheadPositionRef.current = 4.02;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        expect(activeRecordingRef.midiAdmissions[0]?.clipId).toBe(loopClip.id);
        expect(activeRecordingRef.midiAdmissions[0]?.onsetSourceBeat).toBeCloseTo(0, 9);

        clock.beat = 4.03;
        mocks.audioClock.currentTime = 1.005;
        playheadPositionRef.current = 4.03;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 4.5;
        mocks.audioClock.currentTime = 1.24;
        playheadPositionRef.current = 4.5;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const noteClipIds = Object.keys(midiStore.value?.notesByClipId ?? {}).filter(
            (id) => (midiStore.value?.notesByClipId[id] ?? []).length > 0
        );
        const controllerClipIds = Object.keys(midiStore.value?.ccByClipId ?? {}).filter(
            (id) => (midiStore.value?.ccByClipId[id] ?? []).length > 0
        );
        expect(noteClipIds).toEqual([loopClip.id]);
        expect(controllerClipIds).toEqual([loopClip.id]);
        expect(midiStore.value?.notesByClipId[afterLoopClip.id] ?? []).toEqual([]);
        expect(midiStore.value?.ccByClipId[afterLoopClip.id] ?? []).toEqual([]);
        const notes = midiStore.value?.notesByClipId[loopClip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(0, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.48, 9);
        expect(midiStore.value?.ccByClipId[loopClip.id]?.[0]?.beat).toBeCloseTo(0, 9);
    });

    it('releases a latency-rewound overdub note at the placement coordinate inside the loop clip', async () => {
        const { clips, clock } = prepareExistingClipOverdub([
            { id: 'loop-clip', startBeat: 4, endBeat: 6 },
            { id: 'after-loop-clip', startBeat: 9, endBeat: 10 },
        ]);
        const [loopClip, afterLoopClip] = clips as [(typeof clips)[number], (typeof clips)[number]];
        transportStore.set({
            ...transportStore.value!,
            isLooping: true,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 3.5,
        });
        mocks.getMixLatencySeconds.mockReturnValue(0.02);
        expect(startRecording(9)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
        playheadWrapCountRef.current = 1;

        clock.beat = 4.02;
        mocks.audioClock.currentTime = 1;
        playheadPositionRef.current = 4.02;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const admitted = activeRecordingRef.midiAdmissions[0];
        expect(admitted?.clipId).toBe(loopClip.id);
        expect(admitted?.onsetSourceBeat).toBeCloseTo(0, 9);

        admitRecordingMidiExpression({
            channel: 1,
            dimension: 'pressure',
            value: 0.5,
            audioTime: 1.05,
            position: { beat: 4.08, passIndex: 1 },
        });
        expect(admitted?.expressionChanges?.[0]?.sourceBeat).toBeCloseTo(0.1, 9);

        clock.beat = 4.03;
        mocks.audioClock.currentTime = 1.005;
        playheadPositionRef.current = 4.03;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 4.5;
        mocks.audioClock.currentTime = 1.24;
        playheadPositionRef.current = 4.5;
        await handleWebMidiMessage(midiEvent([0x81, 60, 0]));
        expect(admitted?.releaseSourceBeat).toBeCloseTo(0.48, 9);
        expect(admitted?.releaseAudioTime).toBeCloseTo(1.24, 9);

        clock.beat = 4.8;
        mocks.audioClock.currentTime = 1.39;
        playheadPositionRef.current = 4.8;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const noteClipIds = Object.keys(midiStore.value?.notesByClipId ?? {}).filter(
            (id) => (midiStore.value?.notesByClipId[id] ?? []).length > 0
        );
        const controllerClipIds = Object.keys(midiStore.value?.ccByClipId ?? {}).filter(
            (id) => (midiStore.value?.ccByClipId[id] ?? []).length > 0
        );
        expect(noteClipIds).toEqual([loopClip.id]);
        expect(controllerClipIds).toEqual([loopClip.id]);
        expect(midiStore.value?.notesByClipId[afterLoopClip.id] ?? []).toEqual([]);
        expect(midiStore.value?.ccByClipId[afterLoopClip.id] ?? []).toEqual([]);
        const notes = midiStore.value?.notesByClipId[loopClip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(0, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.48, 9);
        expect(midiStore.value?.ccByClipId[loopClip.id]?.[0]?.beat).toBeCloseTo(0, 9);
    });

    it('ends a held latency-rewound overdub note on the placement coordinate at Stop', async () => {
        const { clip, clock } = prepareExistingClipOverdub([{ id: 'loop-clip', startBeat: 4, endBeat: 8 }]);
        transportStore.set({
            ...transportStore.value!,
            isLooping: true,
            loopStart: 4,
            loopEnd: 8,
            playheadPosition: 3.5,
        });
        mocks.getMixLatencySeconds.mockReturnValue(0.02);
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        playheadWrapCountRef.current = 1;
        clock.beat = 4.02;
        mocks.audioClock.currentTime = 1;
        playheadPositionRef.current = 4.02;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        expect(activeRecordingRef.midiAdmissions[0]?.onsetSourceBeat).toBeCloseTo(0, 9);

        clock.beat = 4.03;
        mocks.audioClock.currentTime = 1.005;
        playheadPositionRef.current = 4.03;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 100]));

        clock.beat = 4.5;
        mocks.audioClock.currentTime = 1.24;
        playheadPositionRef.current = 4.5;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(0, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.48, 9);
        expect(midiStore.value?.ccByClipId[clip.id]?.[0]?.beat).toBeCloseTo(0, 9);
    });

    it('places a held overdub note in a loop’s second pass by its placement coordinate at Stop', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 4, loopEnd: 8 });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        // Audio time follows the beat at 120 BPM: 0.5 beat = 0.25 s.
        // One wrap has been counted: beat 5 now sits on loop pass 1.
        playheadWrapCountRef.current = 1;
        clock.beat = 5;
        mocks.audioClock.currentTime = 1;
        playheadPositionRef.current = 5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        expect(activeRecordingRef.midiAdmissions[0]?.onsetSourceBeat).toBeCloseTo(1, 9);

        clock.beat = 5.5;
        mocks.audioClock.currentTime = 1.25;
        playheadPositionRef.current = 5.5;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({ pitch: 60, velocity: 100 });
        expect(notes[0]?.startBeat).toBeCloseTo(1, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.5, 9);
        expect(notes[0]!.startBeat + notes[0]!.duration).toBeLessThanOrEqual(clip.endBeat - clip.startBeat);
    });

    it('places a released overdub note and its release beat in a loop’s later pass', async () => {
        const { clip, clock } = prepareExistingClipOverdub();
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 4, loopEnd: 8 });
        expect(startRecording(6)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        // Audio time follows the beat at 120 BPM: 0.8 beat = 0.4 s.
        playheadWrapCountRef.current = 1;
        clock.beat = 5;
        mocks.audioClock.currentTime = 1;
        playheadPositionRef.current = 5;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));
        const admitted = activeRecordingRef.midiAdmissions[0];
        expect(admitted?.onsetSourceBeat).toBeCloseTo(1, 9);
        clock.beat = 5.8;
        mocks.audioClock.currentTime = 1.4;
        playheadPositionRef.current = 5.8;
        await handleWebMidiMessage(midiEvent([0x81, 60, 0]));

        expect(admitted?.releaseSourceBeat).toBeCloseTo(1.8, 9);

        clock.beat = 6;
        mocks.audioClock.currentTime = 1.5;
        playheadPositionRef.current = 6;
        await stopPlayback();
        flushAutomergeStorageWrites();

        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(1, 9);
        expect(notes[0]?.duration).toBeCloseTo(0.8, 9);
    });

    it('compensates notes and CCs by mix latency frozen at take start and clears it at take end', async () => {
        const { clip, clock } = prepareExistingClipOverdub([{ id: 'take-clip', startBeat: 0, endBeat: 8 }]);
        // Per-track compensation is 0 on a latent armed track; mix latency is 0.05 s (0.10 beats at 120 BPM).
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getMixLatencySeconds.mockReturnValue(0.05);
        expect(startRecording(0)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });

        expect(recordedControllerTakeState.takeMixLatencySeconds).toBe(0.05);

        // Mid-take change to mix latency must not shift notes or controllers within the take.
        mocks.getMixLatencySeconds.mockReturnValue(0.5);

        clock.beat = 2;
        mocks.audioClock.currentTime = 1;
        playheadPositionRef.current = 2;
        await handleWebMidiMessage(midiEvent([0x91, 60, 100]));

        clock.beat = 2.2;
        mocks.audioClock.currentTime = 1.1;
        playheadPositionRef.current = 2.2;
        await handleWebMidiMessage(midiEvent([0xb1, 1, 64]));

        clock.beat = 3;
        mocks.audioClock.currentTime = 1.5;
        playheadPositionRef.current = 3;
        await handleWebMidiMessage(midiEvent([0x81, 60, 0]));

        await stopPlayback();
        flushAutomergeStorageWrites();

        expect(recordedControllerTakeState.takeMixLatencySeconds).toBeNull();
        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes).toHaveLength(1);
        expect(notes[0]?.startBeat).toBeCloseTo(1.9, 9);
        expect(notes[0]?.duration).toBeCloseTo(1, 9);
        const ccs = midiStore.value?.ccByClipId[clip.id] ?? [];
        expect(ccs).toHaveLength(1);
        expect(ccs[0]?.beat).toBeCloseTo(2.1, 9);
    });
});

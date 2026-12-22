import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const liveInput = vi.hoisted(() => {
    const input = Object.assign(new EventTarget(), { id: 'live-midi-5968', name: 'Live MIDI', manufacturer: 'Test' });
    const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), onstatechange: null };
    Object.defineProperty(navigator, 'requestMIDIAccess', { configurable: true, value: () => Promise.resolve(access) });
    return input;
});

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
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
    stopRecording,
    takeOwnsRecordingRoot,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import {
    captureEventPositionAt,
    destroyWebMidi,
    getWebMidiInputHandlers,
    initWebMidi,
    planRecordedControllers,
    setMidiInputTrack,
    setRecordingMidiAdmissionPort,
    setWebMidiRuntimeEventBus,
} from '#/modules/MIDI/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { schedulerTimingDiagnostics } from '../schedulerTimingDiagnostics';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

const ctxTime = vi.hoisted(() => ({ now: 0 }));

const audioContextStub = vi.hoisted(() => ({
    sampleRate: 48000,
    baseLatency: 0,
    outputLatency: 0,
    get currentTime() {
        return ctxTime.now;
    },
    createGain: () => ({ connect: () => {} }),
}));

const trackStripStub = {
    gainNode: {},
    preFaderTap: { connect: () => {} },
    faderNode: {},
    postFaderGain: {},
    carrierGate: {},
    preFaderSendGate: {},
    panNode: {},
    analyserNode: {},
    meterNode: null,
    muted: false,
    nativeCarried: false,
    soloGated: false,
    soloed: false,
    deviceNodes: [] as unknown[],
    midiFxNodes: [] as unknown[],
    meterBuffer: new Float32Array(),
};

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => audioContextStub,
    getCurrentTime: () => ctxTime.now,
    getCompensationDelay: () => 0,
    scheduleClick: vi.fn(),
    ensureTrackStrip: () => trackStripStub,
    getTrackStrip: () => trackStripStub,
    stopAllScheduled: vi.fn(),
    startAudioRecording: vi.fn(),
    stopAudioRecording: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    refreshSidechainAlignment: vi.fn(),
    scheduleAdjustmentLayers: vi.fn(),
    readNativeEnginePlayheadSeconds: () => null,
    isDeviceCarriedByNativeSession: () => false,
    sendNativeLiveMidiChannel: () => Promise.resolve(true),
    releaseNativeLiveHolds: () => Promise.resolve(),
    discardNativeLiveHoldReleases: () => Promise.resolve(),
    sendNativeLiveMidiControl: () => Promise.resolve(true),
    sendNativeLiveMidiNote: () => Promise.resolve(true),
}));
vi.mock('../../scheduling/scheduleAudioClips', () => ({ scheduleAudioClips: vi.fn() }));
vi.mock('../../scheduling/applyAutomation/applyAutomation', () => ({
    applyAutomation: vi.fn(() => new Set<string>()),
}));
vi.mock('../../scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));
vi.mock('../../transportControls/panicYeastRuntime', () => ({ panicYeastRuntime: vi.fn(() => Promise.resolve()) }));

const TRACK_ID = 'track-midi-5968';
const LOOP_START = 8;
const LOOP_END = 12;
const TEMPO_BPM = 120;
const TICK_SECONDS = 0.07;

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function midiTrack(): Track {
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

function sendMidi(...bytes: number[]): void {
    liveInput.dispatchEvent(Object.assign(new Event('midimessage'), { data: Uint8Array.from(bytes) }));
}

let tickSequence = 0;

async function tick(seconds = TICK_SECONDS): Promise<void> {
    tickSequence++;
    ctxTime.now += seconds;
    const generation = schedulerSession.generation;
    const settled = schedulerTimingDiagnostics.snapshot().ticksSettled;
    const receivedAtMs = performance.timeOrigin + performance.now();
    const worker = schedulerSession.worker as unknown as { onmessage: ((event: { data: unknown }) => void) | null };
    worker.onmessage?.({
        data: {
            type: 'tick',
            generation,
            sequence: tickSequence,
            scheduledAtMs: receivedAtMs - 2,
            sentAtMs: receivedAtMs,
        },
    });
    await vi.waitFor(
        () => {
            expect(schedulerSession.generation).toBe(generation);
            expect(schedulerTimingDiagnostics.snapshot().ticksSettled).toBe(settled + 1);
        },
        { interval: 1 }
    );
}

async function advanceUntil(condition: () => boolean): Promise<void> {
    for (let ticks = 0; !condition(); ticks++) {
        if (ticks > 200) {
            throw new Error('Scheduler never reached the expected state');
        }
        await tick();
    }
}

function takesFor(clipId: string) {
    return (takeLaneStore.value?.lanes[0]?.takes ?? []).filter((take) => take.clipId === clipId);
}

function closedTakesFor(clipId: string) {
    return takesFor(clipId).filter((take) => take.sourceOffsetBeats !== undefined);
}

function openTakeFor(clipId: string) {
    const open = takesFor(clipId).find((take) => take.sourceOffsetBeats === undefined);
    if (!open) {
        throw new Error('Expected an open recording take');
    }
    return open;
}

describe('MIDI loop edits inside the playhead seam look-ahead (#5968)', () => {
    let unregisterNative = (): void => {};

    beforeEach(async () => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        fillTransportRegisteredPorts();
        fillAudioEngineToken();
        registerDeviceEnginePorts();
        registerSupportingServicePorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('midi loop edit seam lookahead');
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
        trackStore.set({ tracks: [midiTrack()], selectedTrackId: TRACK_ID, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        tempoMapStore.set({ changes: [] });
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
        setMidiInputTrack(TRACK_ID);
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        await initWebMidi();
        ctxTime.now = 0;
        tickSequence = 0;
        playheadWrapCountRef.current = 0;
        playheadClockRef.pendingLoopSeam = null;
        setGestureClockSource({
            getAudioTimeSeconds: () => ctxTime.now,
            readNativeCursorBeats: () => null,
        });
        disposePlayheadScheduler();
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
            }
        );
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            isRecording: true,
            isLooping: true,
            loopStart: LOOP_START,
            loopEnd: LOOP_END,
            tempo: TEMPO_BPM,
            playheadPosition: LOOP_START,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        unregisterNative();
        unregisterNative = () => {};
        disposePlayheadScheduler();
        activeRecordingRef.current = [];
        activeRecordingRef.passOrigins = new Map();
        destroyWebMidi();
        setMidiInputTrack(null);
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
    });

    function configureCarrier(carrier: 'browser' | 'native'): void {
        if (carrier === 'native') {
            unregisterNative = recordingLifecycle.registerNativeCaptureClock(() => ({
                carrier: 'native',
                status: 'unavailable',
            }));
        }
    }

    function beginMidiLoopRecording(): { id: string } {
        const [clip] = startRecording(LOOP_START);
        if (!clip) {
            throw new Error('Expected a provisional MIDI recording clip');
        }
        flushAutomergeStorageWrites();
        startPlayheadScheduler();
        return clip;
    }

    describe.each(['browser', 'native'] as const)('%s carrier', (carrier) => {
        it('keeps pass 0 open when loopEnd is extended inside look-ahead and aligns pass 1 after the real wrap at 14', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            expect(ctxTime.now + 0.01).toBeLessThan(schedulerSession.pendingSeam!.seamAudioTime);
            // No speculative MIDI pass-0 take may exist before the seam sounds.
            expect(closedTakesFor(clip.id)).toEqual([]);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(0);
            expect(playheadWrapCountRef.current).toBe(0);

            // Hold a note across the loop extension and into the wrapped pass.
            const held = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 64,
                velocity: 100,
                audioTime: ctxTime.now,
                position: { beat: 11.9, passIndex: 0 },
            });
            expect(held?.onsetSourceBeat).toBeCloseTo(3.9, 9);

            // Extend [8, 12) -> [8, 14) while inside the look-ahead.
            transportStore.set({ ...transportStore.value!, loopEnd: 14 });
            await tick(0.01);

            expect(schedulerSession.pendingSeam).toBeNull();
            expect(closedTakesFor(clip.id)).toEqual([]);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(0);
            expect(playheadWrapCountRef.current).toBe(0);

            // A note at beat 12.5 belongs to pass 0 at source beat 4.5.
            const extendedNote = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 60,
                velocity: 100,
                audioTime: ctxTime.now,
                position: { beat: 12.5, passIndex: 0 },
            });
            expect(extendedNote?.onsetSourceBeat).toBeCloseTo(4.5, 9);
            sendMidi(0xb0, 1, 90);
            await vi.waitFor(() => {
                expect(
                    planRecordedControllers({
                        clip: { id: clip.id, startBeat: LOOP_START, endBeat: 14 },
                    }).cc.some((row) => row.controller === 1 && row.value === 90)
                ).toBe(true);
            });

            // Wait for the real seam at 14 to be detected, then to sound.
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            expect(closedTakesFor(clip.id)).toEqual([]);
            await advanceUntil(() => playheadWrapCountRef.current === 1);

            expect(closedTakesFor(clip.id)).toEqual([
                expect.objectContaining({
                    startBeat: 8,
                    endBeat: 14,
                    sourceOffsetBeats: 0,
                    recordingPassIndex: 0,
                }),
            ]);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(1);

            // Release the held note after the wrap — it keeps its pass-0 placement.
            admitRecordingMidiNoteOff({
                channel: 0,
                note: 64,
                audioTime: ctxTime.now,
                position: { beat: 8.25, passIndex: 1 },
            });
            expect(held?.onsetPassIndex).toBe(0);
            expect(held?.releaseSourceBeat).toBeCloseTo(6.25, 9);

            // A note at beat 8.5 after wrapping at 14 belongs to pass 1 at source beat 6.5.
            const wrappedNote = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 62,
                velocity: 100,
                audioTime: ctxTime.now,
                position: { beat: 8.5, passIndex: 1 },
            });
            expect(wrappedNote?.onsetSourceBeat).toBeCloseTo(6.5, 9);

            await stopRecording(10, {
                contextSeconds: ctxTime.now,
                beatAtContextSeconds: () => 10,
                midiPosition: { beat: 10, passIndex: 1 },
            });
            flushAutomergeStorageWrites();

            expect(
                takesFor(clip.id)
                    .map((take) => ({
                        startBeat: take.startBeat,
                        endBeat: take.endBeat,
                        sourceOffsetBeats: take.sourceOffsetBeats,
                        recordingPassIndex: take.recordingPassIndex,
                    }))
                    .toSorted((left, right) => (left.recordingPassIndex ?? 0) - (right.recordingPassIndex ?? 0))
            ).toEqual([
                { startBeat: 8, endBeat: 14, sourceOffsetBeats: 0, recordingPassIndex: 0 },
                { startBeat: 8, endBeat: 10, sourceOffsetBeats: 6, recordingPassIndex: 1 },
            ]);
            expect(midiStore.value?.ccByClipId[clip.id]?.some((row) => row.controller === 1 && row.value === 90)).toBe(
                true
            );
        });

        it('leaves no phantom pass-0 take when looping is disabled inside the look-ahead', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            transportStore.set({ ...transportStore.value!, isLooping: false });
            await tick(0.01);

            expect(schedulerSession.pendingSeam).toBeNull();
            expect(closedTakesFor(clip.id)).toEqual([]);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(0);
            expect(playheadWrapCountRef.current).toBe(0);
        });

        it('closes pass 0 once and opens pass 1 cleanly when loopEnd shrinks behind the playhead inside look-ahead', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            transportStore.set({ ...transportStore.value!, loopEnd: 11 });
            await tick(0.01);

            expect(closedTakesFor(clip.id)).toHaveLength(1);
            expect(closedTakesFor(clip.id)[0]).toMatchObject({
                startBeat: 8,
                sourceOffsetBeats: 0,
                recordingPassIndex: 0,
            });
            expect(closedTakesFor(clip.id)[0]!.endBeat).toBeGreaterThan(11);
            expect(closedTakesFor(clip.id)[0]!.endBeat).toBeLessThan(12);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(1);
            expect(playheadWrapCountRef.current).toBe(1);
        });

        it('does not cancel a sounded seam when the loop is edited after seamAudioTime before the next tick', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            ctxTime.now = schedulerSession.pendingSeam!.seamAudioTime + 0.02;
            transportStore.set({ ...transportStore.value!, loopEnd: 14 });
            await tick(0);

            expect(playheadWrapCountRef.current).toBe(1);
            expect(closedTakesFor(clip.id)).toEqual([
                expect.objectContaining({
                    startBeat: 8,
                    endBeat: 12,
                    sourceOffsetBeats: 0,
                    recordingPassIndex: 0,
                }),
            ]);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(1);
        });
    });

    it('catches up the sounded MIDI pass when Stop lands after seamAudioTime and before the next tick', async () => {
        const clip = beginMidiLoopRecording();

        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const seamAudioTime = schedulerSession.pendingSeam!.seamAudioTime;
        // Advance past the seam instant without ticking the scheduler.
        ctxTime.now = seamAudioTime + 0.02;
        const stopPos = captureEventPositionAt({ audioTime: ctxTime.now });
        expect(stopPos.passIndex).toBe(1);

        await stopRecording(stopPos.beat, {
            contextSeconds: ctxTime.now,
            beatAtContextSeconds: () => stopPos.beat,
            midiPosition: stopPos,
        });
        flushAutomergeStorageWrites();

        expect(
            takesFor(clip.id)
                .map((take) => ({
                    startBeat: take.startBeat,
                    endBeat: take.endBeat,
                    sourceOffsetBeats: take.sourceOffsetBeats,
                    recordingPassIndex: take.recordingPassIndex,
                }))
                .toSorted((left, right) => (left.recordingPassIndex ?? 0) - (right.recordingPassIndex ?? 0))
        ).toEqual([
            { startBeat: 8, endBeat: 12, sourceOffsetBeats: 0, recordingPassIndex: 0 },
            { startBeat: 8, endBeat: Math.max(9, stopPos.beat), sourceOffsetBeats: 4, recordingPassIndex: 1 },
        ]);
    });

    it('stages no phantom pass when Stop lands before seamAudioTime', async () => {
        const clip = beginMidiLoopRecording();

        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        ctxTime.now = schedulerSession.pendingSeam!.seamAudioTime - 0.01;
        const stopPos = captureEventPositionAt({ audioTime: ctxTime.now });
        expect(stopPos.passIndex).toBe(0);

        await stopRecording(stopPos.beat, {
            contextSeconds: ctxTime.now,
            beatAtContextSeconds: () => stopPos.beat,
            midiPosition: stopPos,
        });
        flushAutomergeStorageWrites();

        expect(closedTakesFor(clip.id)).toEqual([]);
        expect(takesFor(clip.id)).toEqual([
            expect.objectContaining({
                startBeat: 8,
                endBeat: stopPos.beat,
                recordingPassIndex: 0,
            }),
        ]);
    });
});

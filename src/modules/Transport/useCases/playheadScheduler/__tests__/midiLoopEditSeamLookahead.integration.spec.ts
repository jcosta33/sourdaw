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
    resolveClipsWithComping,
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
import { defaultMidiStoreState, midiStore, selectMidiNotesForRecordingPass } from '#/modules/MIDI/stores';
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
import { soundedLoopSeamRef } from '../../../stores/soundedLoopSeamRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { claimSchedulerSession } from '../claimSchedulerSession';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { schedulerTimingDiagnostics } from '../schedulerTimingDiagnostics';
import { startPlayheadScheduler } from '../startPlayheadScheduler';
import { stopPlayheadScheduler } from '../stopPlayheadScheduler';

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
    postFaderSendGate: {},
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
    prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn(() => true),
    releasePreparedAudioRecording: vi.fn(),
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
    let nativeCursorBeat: number | null = null;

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
            readNativeCursorBeats: () => nativeCursorBeat,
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
        nativeCursorBeat = null;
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

    function syncNativeCursor(carrier: 'browser' | 'native', beat: number): void {
        nativeCursorBeat = carrier === 'native' ? beat : null;
    }

    async function tickToBeat(targetBeat: number, carrier: 'browser' | 'native'): Promise<void> {
        const beatRate = TEMPO_BPM / 60;
        for (let step = 0; step < 200; step++) {
            const deltaBeats = targetBeat - playheadClockRef.beat;
            if (Math.abs(deltaBeats) < 1e-6) {
                syncNativeCursor(carrier, targetBeat);
                return;
            }
            const nextDeltaBeats = Math.min(deltaBeats, TICK_SECONDS * beatRate);
            await tick(nextDeltaBeats / beatRate);
            syncNativeCursor(carrier, playheadClockRef.beat);
        }
        throw new Error(`Scheduler never reached beat ${targetBeat} (at ${playheadClockRef.beat})`);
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
            syncNativeCursor(carrier, playheadClockRef.beat);
            const heldPos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(heldPos.passIndex).toBe(0);
            const held = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 64,
                velocity: 100,
                audioTime: ctxTime.now,
                position: heldPos,
            });
            expect(held?.onsetSourceBeat).toBeCloseTo(heldPos.beat - LOOP_START, 9);

            // Extend [8, 12) -> [8, 14) while inside the look-ahead.
            transportStore.set({ ...transportStore.value!, loopEnd: 14 });
            await tick(0.01);
            syncNativeCursor(carrier, playheadClockRef.beat);

            expect(schedulerSession.pendingSeam).toBeNull();
            expect(closedTakesFor(clip.id)).toEqual([]);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(0);
            expect(playheadWrapCountRef.current).toBe(0);

            // Advance the scheduler to beat 12.5 and capture through the real gesture clock.
            await tickToBeat(12.5, carrier);
            const extendedPos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(extendedPos.passIndex).toBe(0);
            expect(extendedPos.beat).toBeCloseTo(12.5, 6);
            const extendedNote = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 60,
                velocity: 100,
                audioTime: ctxTime.now,
                position: extendedPos,
            });
            expect(extendedNote?.onsetSourceBeat).toBeCloseTo(4.5, 6);
            sendMidi(0xb0, 1, 90);
            await vi.waitFor(() => {
                expect(
                    planRecordedControllers({
                        clip: { id: clip.id, startBeat: LOOP_START, endBeat: 14 },
                    }).cc.some((row) => row.controller === 1 && row.value === 90)
                ).toBe(true);
            });
            await tick(0.05);
            syncNativeCursor(carrier, playheadClockRef.beat);
            admitRecordingMidiNoteOff({
                channel: 0,
                note: 60,
                audioTime: ctxTime.now,
                position: captureEventPositionAt({ audioTime: ctxTime.now }),
            });

            // Wait for the real seam at 14 to be detected, then to sound.
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            expect(closedTakesFor(clip.id)).toEqual([]);
            await advanceUntil(() => playheadWrapCountRef.current === 1);
            syncNativeCursor(carrier, playheadClockRef.beat);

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
            await tickToBeat(8.25, carrier);
            const releasePos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(releasePos.passIndex).toBe(1);
            expect(releasePos.beat).toBeCloseTo(8.25, 6);
            admitRecordingMidiNoteOff({
                channel: 0,
                note: 64,
                audioTime: ctxTime.now,
                position: releasePos,
            });
            expect(held?.onsetPassIndex).toBe(0);
            expect(held?.releaseSourceBeat).toBeCloseTo(6.25, 6);

            // A note at beat 8.5 after wrapping at 14 belongs to pass 1 at source beat 6.5.
            await tickToBeat(8.5, carrier);
            const wrappedPos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(wrappedPos.passIndex).toBe(1);
            expect(wrappedPos.beat).toBeCloseTo(8.5, 6);
            const wrappedNote = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 62,
                velocity: 100,
                audioTime: ctxTime.now,
                position: wrappedPos,
            });
            expect(wrappedNote?.onsetSourceBeat).toBeCloseTo(6.5, 6);
            await tick(0.05);
            syncNativeCursor(carrier, playheadClockRef.beat);
            admitRecordingMidiNoteOff({
                channel: 0,
                note: 62,
                audioTime: ctxTime.now,
                position: captureEventPositionAt({ audioTime: ctxTime.now }),
            });

            await tickToBeat(10, carrier);
            const stopPos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(stopPos.passIndex).toBe(1);
            expect(stopPos.beat).toBeCloseTo(10, 6);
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
                { startBeat: 8, endBeat: 14, sourceOffsetBeats: 0, recordingPassIndex: 0 },
                { startBeat: 8, endBeat: 10, sourceOffsetBeats: 6, recordingPassIndex: 1 },
            ]);

            const committedNotes = midiStore.value?.notesByClipId[clip.id] ?? [];
            const note64 = committedNotes.find((note) => note.pitch === 64);
            const note60 = committedNotes.find((note) => note.pitch === 60);
            const note62 = committedNotes.find((note) => note.pitch === 62);
            expect(note64).toMatchObject({ pitch: 64, recordingPassIndex: 0 });
            expect(note64?.startBeat).toBeCloseTo(heldPos.beat - LOOP_START, 6);
            expect(note64!.startBeat + note64!.duration).toBeCloseTo(6.25, 6);
            expect(note60).toMatchObject({ pitch: 60, recordingPassIndex: 0 });
            expect(note60?.startBeat).toBeCloseTo(4.5, 6);
            expect(note60?.duration).toBeCloseTo(0.1, 6);
            expect(note62).toMatchObject({ pitch: 62, recordingPassIndex: 1 });
            expect(note62?.startBeat).toBeCloseTo(6.5, 6);
            expect(note62?.duration).toBeCloseTo(0.1, 6);

            const cc1 = midiStore.value?.ccByClipId[clip.id]?.find((row) => row.controller === 1 && row.value === 90);
            expect(cc1).toBeDefined();
            expect(cc1!.beat).toBeCloseTo(4.5, 6);

            // Comping resolution plays note 60 at 12.5 for pass 0 and note 62 at 8.5 for pass 1.
            const liveClip = trackStore.value?.tracks[0]?.clips.find((candidate) => candidate.id === clip.id);
            expect(liveClip).toBeDefined();
            const takes = takesFor(clip.id);
            const pass0Take = takes.find((take) => take.recordingPassIndex === 0)!;
            const pass1Take = takes.find((take) => take.recordingPassIndex === 1)!;
            takeLaneStore.set({
                lanes: takeLaneStore.value!.lanes.map((lane) => ({
                    ...lane,
                    activeCompRegions: [
                        { id: 'comp-0', startBeat: 12, endBeat: 14, takeId: pass0Take.id },
                        { id: 'comp-1', startBeat: 8, endBeat: 10, takeId: pass1Take.id },
                    ],
                })),
            });
            const resolved = resolveClipsWithComping(TRACK_ID, [liveClip!]);
            const frag0 = resolved.find((frag) => frag.midiTakeRecordingPassIndex === 0 && frag.startBeat === 12);
            const frag1 = resolved.find((frag) => frag.midiTakeRecordingPassIndex === 1 && frag.startBeat === 8);
            expect(frag0).toBeDefined();
            expect(frag1).toBeDefined();
            const pass0Notes = selectMidiNotesForRecordingPass(committedNotes, frag0!.midiTakeRecordingPassIndex);
            const pass1Notes = selectMidiNotesForRecordingPass(committedNotes, frag1!.midiTakeRecordingPassIndex);
            expect(
                pass0Notes
                    .filter((note) => note.pitch === 60)
                    .map((note) => frag0!.startBeat + note.startBeat - (frag0!.midiOffsetBeats ?? 0))
            ).toEqual([expect.closeTo(12.5, 6)]);
            expect(
                pass1Notes
                    .filter((note) => note.pitch === 62)
                    .map((note) => frag1!.startBeat + note.startBeat - (frag1!.midiOffsetBeats ?? 0))
            ).toEqual([expect.closeTo(8.5, 6)]);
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
            syncNativeCursor(carrier, playheadClockRef.beat);

            expect(closedTakesFor(clip.id)).toHaveLength(1);
            const pass0 = closedTakesFor(clip.id)[0]!;
            expect(pass0).toMatchObject({
                startBeat: 8,
                sourceOffsetBeats: 0,
                recordingPassIndex: 0,
            });
            expect(pass0.endBeat).toBeGreaterThan(11);
            expect(pass0.endBeat).toBeLessThan(12);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(1);
            expect(playheadWrapCountRef.current).toBe(1);
            expect(activeRecordingRef.passOrigins.get(1)).toMatchObject({
                beat: playheadClockRef.beat,
                unwrappedBeat: pass0.endBeat,
            });

            const postShrinkPos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(postShrinkPos.passIndex).toBe(1);
            const postShrinkNote = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 67,
                velocity: 100,
                audioTime: ctxTime.now,
                position: postShrinkPos,
            });
            expect(postShrinkNote?.onsetPassIndex).toBe(1);
            expect(postShrinkNote?.onsetSourceBeat).toBeCloseTo(
                pass0.endBeat - LOOP_START + (postShrinkPos.beat - playheadClockRef.beat),
                6
            );
        });

        it('closes pass 0 once before projecting the next seam when shrinking [8, 12) to [8, 9) inside look-ahead', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const oldSeamAudioTime = schedulerSession.pendingSeam!.seamAudioTime;
            transportStore.set({ ...transportStore.value!, loopEnd: 9 });
            await tick(0.01);
            syncNativeCursor(carrier, playheadClockRef.beat);

            expect(ctxTime.now).toBeLessThan(oldSeamAudioTime);
            expect(schedulerSession.pendingSeam).toMatchObject({ endBeat: 9 });
            expect(playheadWrapCountRef.current).toBe(1);
            const closedAtEdit = closedTakesFor(clip.id);
            expect(closedAtEdit).toHaveLength(1);
            expect(closedAtEdit[0]).toMatchObject({
                startBeat: 8,
                sourceOffsetBeats: 0,
                recordingPassIndex: 0,
            });
            expect(closedAtEdit[0]!.endBeat).toBeGreaterThan(11.8);
            expect(closedAtEdit[0]!.endBeat).toBeLessThan(12);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(1);
            expect(activeRecordingRef.passOrigins.get(1)).toBeDefined();

            const wrappedPos = captureEventPositionAt({ audioTime: ctxTime.now });
            expect(wrappedPos.beat).toBeLessThan(9);
            expect(wrappedPos.passIndex).toBe(1);
            const wrappedNote = admitRecordingMidiNoteOn({
                trackId: TRACK_ID,
                channel: 0,
                note: 65,
                velocity: 100,
                audioTime: ctxTime.now,
                position: wrappedPos,
            });
            expect(wrappedNote?.onsetPassIndex).toBe(1);

            await advanceUntil(() => playheadWrapCountRef.current === 2);
            const closedAfterSeam = closedTakesFor(clip.id).toSorted(
                (left, right) => (left.recordingPassIndex ?? 0) - (right.recordingPassIndex ?? 0)
            );
            expect(closedAfterSeam).toHaveLength(2);
            expect(closedAfterSeam[1]).toMatchObject({ recordingPassIndex: 1, endBeat: 9 });
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(2);
        });

        it('counts only the sounded seam and edit wrap when a long tick shrinks to a short loop past seamAudioTime', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const seamAudioTime = schedulerSession.pendingSeam!.seamAudioTime;
            transportStore.set({ ...transportStore.value!, loopEnd: 8.1 });
            await tick(0.15);

            expect(ctxTime.now).toBeGreaterThan(seamAudioTime);
            expect(playheadWrapCountRef.current).toBe(2);
            const closed = closedTakesFor(clip.id).toSorted(
                (left, right) => (left.recordingPassIndex ?? 0) - (right.recordingPassIndex ?? 0)
            );
            expect(closed).toHaveLength(2);
            expect(closed[0]).toMatchObject({ startBeat: 8, endBeat: 12, sourceOffsetBeats: 0, recordingPassIndex: 0 });
            expect(closed[1]).toMatchObject({ startBeat: 8, recordingPassIndex: 1 });
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(2);
        });

        it('counts exactly one wrap when shrinking to a short loop before seamAudioTime', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const seamAudioTime = schedulerSession.pendingSeam!.seamAudioTime;
            const remaining = seamAudioTime - ctxTime.now;
            const beforeSeamDelta = Math.max(0.01, Math.min(0.03, remaining * 0.75));
            transportStore.set({ ...transportStore.value!, loopEnd: 8.02 });
            await tick(beforeSeamDelta);

            expect(ctxTime.now).toBeLessThan(seamAudioTime);
            expect(playheadWrapCountRef.current).toBe(1);
            expect(closedTakesFor(clip.id)).toHaveLength(1);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(1);
        });

        it('fences a sounded-seam loop shrink at the edit instant without fabricating retroactive wraps', async () => {
            configureCarrier(carrier);
            const clip = beginMidiLoopRecording();

            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            ctxTime.now = schedulerSession.pendingSeam!.seamAudioTime + 0.3;
            transportStore.set({ ...transportStore.value!, loopEnd: 8.2 });
            await tick(0);

            expect(playheadWrapCountRef.current).toBe(2);
            const closed = closedTakesFor(clip.id).toSorted(
                (left, right) => (left.recordingPassIndex ?? 0) - (right.recordingPassIndex ?? 0)
            );
            expect(closed).toHaveLength(2);
            expect(closed[0]).toMatchObject({ startBeat: 8, endBeat: 12, sourceOffsetBeats: 0, recordingPassIndex: 0 });
            expect(closed[1]).toMatchObject({ startBeat: 8, recordingPassIndex: 1 });
            expect(closed[1]!.endBeat).toBeCloseTo(8.6, 6);
            expect(openTakeFor(clip.id).recordingPassIndex).toBe(2);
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

    it('honors pendingLoopSeam bounds when the loop is edited after seamAudioTime before Stop', async () => {
        const clip = beginMidiLoopRecording();

        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        ctxTime.now = schedulerSession.pendingSeam!.seamAudioTime + 0.02;
        const stopPos = captureEventPositionAt({ audioTime: ctxTime.now });
        expect(stopPos.passIndex).toBe(1);
        transportStore.set({ ...transportStore.value!, loopEnd: 14 });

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

    it('catches up the sounded MIDI pass even when the loop collapses before Stop', async () => {
        const clip = beginMidiLoopRecording();

        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        ctxTime.now = schedulerSession.pendingSeam!.seamAudioTime + 0.02;
        const stopPos = captureEventPositionAt({ audioTime: ctxTime.now });
        expect(stopPos.passIndex).toBe(1);
        transportStore.set({ ...transportStore.value!, loopStart: 8, loopEnd: 8 });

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

    it('honors soundedLoopSeamRef bounds when pendingLoopSeam is already cleared before Stop and clears it on teardown', async () => {
        const clip = beginMidiLoopRecording();
        soundedLoopSeamRef.current = {
            generation: playheadClockRef.generation,
            passIndex: 1,
            loopStart: 8,
            loopEnd: 12,
        };
        playheadClockRef.pendingLoopSeam = null;
        transportStore.set({ ...transportStore.value!, loopEnd: 14 });

        await stopRecording(8.5, {
            contextSeconds: ctxTime.now,
            beatAtContextSeconds: () => 8.5,
            midiPosition: { beat: 8.5, passIndex: 1 },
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
            { startBeat: 8, endBeat: 9, sourceOffsetBeats: 4, recordingPassIndex: 1 },
        ]);

        stopPlayheadScheduler();
        expect(soundedLoopSeamRef.current).toBeNull();

        soundedLoopSeamRef.current = {
            generation: playheadClockRef.generation,
            passIndex: 1,
            loopStart: 8,
            loopEnd: 12,
        };
        claimSchedulerSession();
        expect(soundedLoopSeamRef.current).toBeNull();
    });

    it('stops Stop catch-up without staging pass 1 when pass 0 cannot stage on a collapsed loop', async () => {
        const clip = beginMidiLoopRecording();
        playheadClockRef.pendingLoopSeam = null;
        soundedLoopSeamRef.current = {
            generation: playheadClockRef.generation,
            passIndex: 2,
            loopStart: 8,
            loopEnd: 12,
        };
        transportStore.set({ ...transportStore.value!, loopStart: 8, loopEnd: 8 });

        await stopRecording(8.5, {
            contextSeconds: ctxTime.now,
            beatAtContextSeconds: () => 8.5,
            midiPosition: { beat: 8.5, passIndex: 2 },
        });
        flushAutomergeStorageWrites();

        expect(closedTakesFor(clip.id)).toEqual([]);
        expect(takesFor(clip.id).some((take) => take.recordingPassIndex === 1)).toBe(false);
    });

    it('refuses Stop catch-up without mutating takeLaneStore when the project root switched', async () => {
        const clip = beginMidiLoopRecording();

        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        ctxTime.now = schedulerSession.pendingSeam!.seamAudioTime + 0.02;
        const stopPos = captureEventPositionAt({ audioTime: ctxTime.now });
        expect(stopPos.passIndex).toBe(1);

        resetCrdtProjectAuthority('root moved before stop catch-up');
        const takesAfterReset = structuredClone(takeLaneStore.value?.lanes);
        const setTakeLaneSpy = vi.spyOn(takeLaneStore, 'set');
        try {
            const outcome = await stopRecording(stopPos.beat, {
                contextSeconds: ctxTime.now,
                beatAtContextSeconds: () => stopPos.beat,
                midiPosition: stopPos,
            });

            expect(outcome).toBe('refused');
            expect(setTakeLaneSpy).not.toHaveBeenCalled();
            expect(takeLaneStore.value?.lanes).toEqual(takesAfterReset);
            expect(closedTakesFor(clip.id)).toEqual([]);
        } finally {
            setTakeLaneSpy.mockRestore();
        }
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

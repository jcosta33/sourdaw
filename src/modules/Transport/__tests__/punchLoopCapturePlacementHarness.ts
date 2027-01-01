import { load as loadAutomergeDoc, save as saveAutomergeDoc } from '@automerge/automerge';
import { expect, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initAudioBufferCacheAccess } from '#/app/initAudioBufferCacheAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { builtinSynthVoice, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { setMonitoredSynthVoicePort } from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { setGestureClockSource } from '../stores/gestureClockSource';
import { playheadWrapCountRef } from '../stores/playheadWrapCountRef';
import { tempoMapStore } from '../stores/tempoMapStore';
import { defaultTransportState, transportStore } from '../stores/transportStore';
import { getTransportHandlers } from '../useCases/getTransportHandlers';
import { disposePlayheadScheduler } from '../useCases/playheadScheduler/disposePlayheadScheduler';
import { schedulerSession } from '../useCases/playheadScheduler/schedulerSession';
import { prepareMonitoredSynthVoice } from '../useCases/scheduling/startMonitoredSynthVoice';
import { recordingLifecycle } from '../useCases/transportControls/recordingLifecycle';

import { hardware, type InputCapture } from './punchLoopCapturePlacementHardware';

export { hardware };
export type { InputCapture };

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

export const TRACK_ID = 'punch-audio';
export const TICK_SECONDS = 0.0625;
let sequence = 0;
export type Project = {
    tracks: NonNullable<typeof trackStore.value>;
    takeLanes: NonNullable<typeof takeLaneStore.value>;
};

export async function tick(seconds = TICK_SECONDS): Promise<void> {
    hardware.now += seconds;
    const received = performance.timeOrigin + performance.now();
    const worker = schedulerSession.worker;
    if (!worker?.onmessage) {
        throw new Error('Scheduler worker did not open');
    }
    worker.onmessage(
        new MessageEvent('message', {
            data: {
                type: 'tick',
                generation: schedulerSession.generation,
                sequence: ++sequence,
                scheduledAtMs: received - 2,
                sentAtMs: received,
            },
        })
    );
    await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false), { interval: 1 });
}

export async function advanceUntil(predicate: () => boolean): Promise<void> {
    for (let count = 0; count < 128 && !predicate(); count++) {
        await tick();
    }
    expect(predicate()).toBe(true);
}

export function lane() {
    const result = takeLaneStore.value?.lanes.find((row) => row.trackId === TRACK_ID);
    if (!result) {
        throw new Error('Real recorder did not stage a take lane');
    }
    return result;
}

export function recordedClips() {
    return trackStore.value!.tracks.find((track) => track.id === TRACK_ID)!.clips;
}

export function expectProjectProjection(): void {
    flushAutomergeStorageWrites();
    const raw = getCrdtDoc<Project>('root')!;
    expect(raw.tracks.tracks).toEqual(trackStore.value!.tracks);
    expect(raw.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
}

/** Reloads Automerge geometry while retaining live Undo objects; this is not a session-mirror hydration oracle. */
export function reloadSavedRecordingGeometryWithLiveHistory(): void {
    flushAutomergeStorageWrites();
    const current = getCrdtDoc<Project>('root');
    if (!current) {
        throw new Error('Expected a recorded project to save');
    }
    const saved = saveAutomergeDoc(current);
    const loaded = loadAutomergeDoc<Project>(saved);
    expect(loaded).toEqual(current);
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    expectProjectProjection();
}

export function fillPunchLoopCapturePorts(): void {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    setMonitoredSynthVoicePort(prepareMonitoredSynthVoice);
}

export async function resetPunchLoopCapturePlacement(): Promise<void> {
    fillAudioEngineToken();
    fillAudioEngineToken(readAudioEngine());
    vi.mocked(notifyUser).mockClear();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('punch audio capture loop placement');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    initAudioBufferCacheAccess();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getTransportHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setArrangementEventBus(createEventBus());
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' as const }),
        clear: () => undefined,
    });
    transportStore.set({
        ...defaultTransportState,
        isPlaying: false,
        tempo: 120,
        playheadPosition: 8,
        isLooping: true,
        loopStart: 8,
        loopEnd: 12,
    });
    tempoMapStore.set({ changes: [] });
    takeLaneStore.set({ lanes: [] });
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    await executeAppAction(
        { type: 'addTrack', payload: { id: TRACK_ID, kind: 'audio', name: 'Punch audio' } },
        { skipUndo: true }
    );
    await executeAppAction({ type: 'armTrack', payload: { trackId: TRACK_ID, armed: true } }, { skipUndo: true });
    flushAutomergeStorageWrites();
    hardware.latencySeconds = 0.1;
    hardware.now = 50;
    setGestureClockSource({ getAudioTimeSeconds: () => hardware.now, readNativeCursorBeats: () => null });
    hardware.terminal = null;
    hardware.inputs.clear();
    hardware.buffer = null;
    hardware.drainSeconds = 0;
    hardware.captureEndSeconds = null;
    hardware.starts = 0;
    hardware.refuseCapture = false;
    hardware.deferFirstFrame = false;
    hardware.tornFirstFrame = false;
    hardware.hideFirstFrame = false;
    hardware.zeroFrame = 0;
    hardware.correlation = null;
    hardware.flushGate = null;
    hardware.flushes = 0;
    hardware.finalizedAtFlush = null;
    hardware.sourceStarts = [];
    hardware.admissionGate = null;
    hardware.midiPreparationGate = null;
    hardware.midiPreparationCalls = 0;
    hardware.rollGate = null;
    hardware.nativeHold = false;
    hardware.nativeCursorBeat = null;
    hardware.captureLag = 0;
    hardware.nativePresentationLead = 0;
    hardware.nativeAudibleNow = null;
    hardware.nativeSampleOffset = 0;
    hardware.nativeTimingUnavailable = false;
    hardware.forwardAuthorized = true;
    hardware.nativeStampUnavailable = false;
    hardware.outputContextOffset = 0;
    hardware.outputTimestampUnavailable = false;
    hardware.outputLatency = 0;
    hardware.trackLatency = 0;
    hardware.nativeWraps = 0;
    hardware.previousNativeBeat = null;
    hardware.previousNativeSampleSeconds = -Infinity;
    hardware.nativeAdmissionSerial = 0;
    hardware.nativeGeometrySignature = '';
    vi.spyOn(performance, 'now').mockImplementation(() => hardware.now * 1000);
    hardware.followJump = null;
    hardware.rollStarts = 0;
    hardware.rollContinuationAdvance = 0;
    sequence = 0;
    playheadWrapCountRef.current = 0;
    disposePlayheadScheduler();
    vi.stubGlobal(
        'Worker',
        class {
            onmessage: ((event: MessageEvent) => void) | null = null;
            postMessage = vi.fn();
            terminate = vi.fn();
            addEventListener = vi.fn();
            removeEventListener = vi.fn();
        }
    );
}

export async function teardownPunchLoopCapturePlacement(): Promise<void> {
    disposePlayheadScheduler();
    hardware.terminal = null;
    hardware.inputs.clear();
    await recordingLifecycle.waitForCommits();
    activeRecordingRef.current = [];
    clearUndoHistory();
    clearHandlerRegistry();
    resetActionReplayAuthority();
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
}

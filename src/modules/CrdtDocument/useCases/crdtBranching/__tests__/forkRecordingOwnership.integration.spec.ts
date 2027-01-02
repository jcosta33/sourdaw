import { clone as cloneAutomergeDoc, toJS } from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { logger } from '#/infra/logger/appLogger';
import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { activeRecordingRef, takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    configureDurableAudioBufferOwnership,
    getCachedAudioBuffer,
    releasePreviewAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore, undoTreeStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    defaultTransportState,
    playheadClockRef,
    playheadPositionRef,
    playheadWrapCountRef,
    setGestureClockSource,
    tempoMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import {
    getSchedulerTimingDiagnostics,
    setPlayback,
    stopPlayback,
    toggleRecording,
} from '#/modules/Transport/useCases';

import { DOC_PREFIX_ROOT } from '../../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../../repositories/automergeRepository';
import { actionHistoryStore } from '../../../stores/actionHistoryStore';
import { branchStore } from '../../../stores/branchStore';
import { captureProjectRootIdentity } from '../../captureProjectRootIdentity';
import { clearActionHistory } from '../../clearActionHistory';
import { initBranchState } from '../../initBranchState';
import { markActionHistoryEntryReverted } from '../../markActionHistoryEntryReverted';
import { setupProjectionBridge } from '../../projection/setupProjectionBridge';
import { recordActionHistoryEntry } from '../../recordActionHistoryEntry';
import { registerCrdtStorageRuntime } from '../../registerCrdtStorageRuntime';
import { replaceCrdtDoc } from '../../replaceCrdtDoc';
import { resetCrdtProjectAuthority } from '../../resetCrdtProjectAuthority';
import { whenBranchStateSettled } from '../../whenBranchStateSettled';
import { forkProjectBranch } from '../forkProjectBranch';

type AudioTerminal = Parameters<typeof import('#/modules/AudioEngine/useCases').startAudioRecording>[1];
type CaptureRegistrar = NonNullable<Parameters<typeof import('#/modules/AudioEngine/useCases').startAudioRecording>[3]>;

const hardware = vi.hoisted(() => ({
    now: 0,
    captureStartSeconds: 0,
    terminal: null as AudioTerminal | null,
    audioStopCalls: 0,
    audioStopHook: null as (() => Promise<void>) | null,
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    scheduleClick: vi.fn<(time: number, accent: boolean, volume: number) => void>(),
}));

const audioContextStub = Object.assign(createMockAudioContext(), {
    sampleRate: 48_000,
    baseLatency: 0,
    outputLatency: 0,
});
Object.defineProperty(audioContextStub, 'currentTime', {
    configurable: true,
    get: () => hardware.now,
});

vi.mock('../../compactProject', () => ({ compactProject: vi.fn(() => Promise.resolve()) }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    AudioEngineToken: {
        beginAudioPreviewIntent: () => ({
            signal: new AbortController().signal,
            isCurrent: () => true,
            release: vi.fn(),
        }),
        setTransportInfo: vi.fn(),
        initializeTrackStripFromSnapshot: () => ({
            acceptance: 'accepted' as const,
            application: 'applied' as const,
            correlation: { appRevision: 0, projectRevision: '' },
            runtimeRevision: 0,
        }),
    },
    initializeTrackStripFromSnapshot: () => ({
        acceptance: 'accepted' as const,
        application: 'applied' as const,
        correlation: { appRevision: 0, projectRevision: '' },
        runtimeRevision: 0,
    }),
    ensureTrackStrip: () => ({
        gainNode: audioContextStub.createGain(),
        panNode: audioContextStub.createStereoPanner(),
        deviceNodes: [],
        instrumentNode: null,
    }),
    getAudioContext: () => audioContextStub,
    getCurrentTime: () => hardware.now,
    getCompensationDelay: () => 0,
    scheduleClick: hardware.scheduleClick,
    resumeEngine: () => Promise.resolve(),
    nativeLiveGraphSessionOffered: () => false,
    readNativeEnginePlayheadSeconds: () => null,
    createNativeRecordingCaptureClock: () => ({
        admission: null,
        last: null,
        read: () => ({ carrier: 'browser' as const }),
    }),
    stopNativeLiveGraphSession: () => Promise.resolve({ outcome: 'declined', reason: 'browser fixture' }),
    prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn(() => true),
    releasePreparedAudioRecording: vi.fn(),
    startAudioRecording: vi.fn(
        (
            _trackId: string,
            callback: AudioTerminal,
            _inputId: string | null | undefined,
            register?: CaptureRegistrar
        ) => {
            hardware.terminal = callback;
            hardware.captureStartSeconds = hardware.now;
            register?.(() => ({
                status: 'captured',
                contextSeconds: hardware.captureStartSeconds,
                capturedThroughContextSeconds: hardware.now,
            }));
            return Promise.resolve(true);
        }
    ),
    stopAudioRecording: vi.fn(async () => {
        hardware.audioStopCalls++;
        if (hardware.audioStopHook) {
            await hardware.audioStopHook();
        }
        // Match the real recorder's async flush boundary (`punchLoopCapturePlacement`).
        await Promise.resolve();
        const callback = hardware.terminal;
        hardware.terminal = null;
        if (callback) {
            const sampleZeroContextFrame = Math.round(hardware.captureStartSeconds * 48_000);
            const length = Math.max(48_000, Math.round((hardware.now - hardware.captureStartSeconds) * 48_000));
            const buffer = MockAudioBuffer.create(2, length, 48_000);
            buffer.getChannelData(0).set([0.25, -0.25]);
            callback({ kind: 'completed', buffer, sampleZeroContextFrame, sampleRate: 48_000 });
        }
    }),
    stopAllScheduled: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    resetMidiState: vi.fn(),
}));
vi.mock('#/modules/Yeast/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/useCases')>()),
    yeastPanic: vi.fn(() => Promise.resolve()),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: hardware.notifyUser }));

type WorkerStart = { type: string; generation?: number };
class SchedulerWorkerHardware {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    generation = 0;
    sequence = 0;
    terminated = false;

    constructor() {
        workers.push(this);
    }

    postMessage(message: WorkerStart): void {
        if (message.type === 'start') {
            this.generation = message.generation ?? 0;
        }
    }

    terminate(): void {
        this.terminated = true;
    }

    tick(): void {
        expect(this.terminated).toBe(false);
        expect(this.onmessage).toBeTypeOf('function');
        const receivedAtMs = performance.timeOrigin + performance.now();
        this.onmessage?.({
            data: {
                type: 'tick',
                generation: this.generation,
                sequence: ++this.sequence,
                scheduledAtMs: receivedAtMs - 2,
                sentAtMs: receivedAtMs,
            },
        });
    }
}

const MIDI_TRACK_ID = 'midi-track-1';
const AUDIO_TRACK_ID = 'audio-track-1';
const SESSION_KEY = 'sourdaw-undo-session';
const workers: SchedulerWorkerHardware[] = [];
let fixtureStartFrame = 0;
let unsubscribeProjection: (() => void) | null = null;
const database = new IDBFactory();

function fixtureSeconds(offsetFrames: number): number {
    return (fixtureStartFrame + offsetFrames) / 48_000;
}

function makeTrack(id: string, kind: 'midi' | 'audio'): Track {
    return {
        id,
        name: kind === 'midi' ? 'MIDI 1' : 'Audio 1',
        kind,
        muted: false,
        soloed: false,
        armed: true,
        gain: 0.8,
        pan: 0,
        color: kind === 'midi' ? '#3b82f6' : '#ef4444',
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

type DocSnapshot = {
    takeLanes?: { lanes?: Array<{ trackId: string; takes?: Array<{ id: string; clipId: string; name: string }> }> };
    tracks?: { tracks?: Array<{ id: string; clips?: Array<{ id: string; audioBufferId?: string }> }> };
};

function docTakes(docId: string): Array<{ id: string; clipId: string; name: string }> {
    const doc = automergeRepository.getDoc<DocSnapshot>(docId);
    if (!doc) {
        throw new Error(`Expected document ${docId}`);
    }
    return toJS(doc).takeLanes?.lanes?.flatMap((lane) => lane.takes ?? []) ?? [];
}

function docClips(docId: string, trackId: string): Array<{ id: string; audioBufferId?: string }> {
    const doc = automergeRepository.getDoc<DocSnapshot>(docId);
    if (!doc) {
        throw new Error(`Expected document ${docId}`);
    }
    return toJS(doc).tracks?.tracks?.find((track) => track.id === trackId)?.clips ?? [];
}

function commitEntryCount(): number {
    return (undoHistoryStore.value?.past ?? []).filter(
        (entry) => entry.kind === 'action' && entry.action.type === 'commitRecording'
    ).length;
}

async function settleStorage(): Promise<void> {
    flushAutomergeStorageWrites();
    await vi.waitFor(() => {
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });
}

async function tickAt(worker: SchedulerWorkerHardware, audioTime: number): Promise<void> {
    hardware.now = audioTime;
    const before = getSchedulerTimingDiagnostics();
    worker.tick();
    await vi.waitFor(
        () => {
            const after = getSchedulerTimingDiagnostics();
            expect(after.messagesReceived).toBe(before.messagesReceived + 1);
            expect(after.ticksSettled).toBe(before.ticksSettled + 1);
            expect(after.ticksSkippedInFlight).toBe(before.ticksSkippedInFlight);
            expect(
                logger.error,
                JSON.stringify(
                    vi
                        .mocked(logger.error)
                        .mock.calls.map(([err]) =>
                            err instanceof Error ? { msg: err.message, cause: String(err.cause) } : String(err)
                        )
                )
            ).not.toHaveBeenCalled();
        },
        { interval: 1 }
    );
}

async function startScheduler(): Promise<SchedulerWorkerHardware> {
    setPlayback(true);
    await vi.waitFor(
        () => {
            expect(workers).toHaveLength(1);
            expect(workers[0]?.generation).toBeGreaterThan(0);
            expect(transportStore.value?.isPlaying).toBe(true);
        },
        { interval: 1 }
    );
    return workers[0]!;
}

async function advanceUntilRecording(worker: SchedulerWorkerHardware, startFrame: number): Promise<number> {
    let frame = startFrame;
    for (let step = 0; step < 40 && !transportStore.value?.isRecording; step++) {
        frame += 2_400; // 0.05s = 0.1 beats at 120 BPM
        await tickAt(worker, fixtureSeconds(frame));
    }
    expect(transportStore.value?.isRecording).toBe(true);
    expect(activeRecordingRef.current).toHaveLength(1);
    return frame;
}

registerDeviceEnginePorts();
registerKernelPorts();

describe('fork recording ownership', () => {
    beforeEach(async () => {
        fillTransportRegisteredPorts();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.clearAllMocks();
        hardware.terminal = null;
        hardware.audioStopCalls = 0;
        hardware.audioStopHook = null;
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        vi.spyOn(audioBufferCache, 'set');
        configureDurableAudioBufferOwnership(() => Promise.resolve([]));
        fixtureStartFrame += 480_000;
        hardware.now = fixtureSeconds(0);
        workers.length = 0;
        playheadWrapCountRef.current = 0;
        setGestureClockSource({ getAudioTimeSeconds: () => hardware.now, readNativeCursorBeats: () => null });
        vi.stubGlobal('Worker', SchedulerWorkerHardware);
        vi.stubGlobal('indexedDB', database);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        configureAutomergeStoragePort(null);
        localStorage.removeItem('sourdaw-branch-state');
        localStorage.removeItem('sourdaw-branches');
        resetCrdtProjectAuthority('fork recording ownership');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        initBranchState();
        await whenBranchStateSettled();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearUndoHistory();
        sessionStorage.removeItem(SESSION_KEY);
        actionHistoryStore.set({ entries: [] });
        const tree = undoTreeStore.value;
        if (!tree) {
            throw new Error('Expected the actual Undo tree');
        }
        undoTreeStore.set({ ...tree, enabled: true });
        activeRecordingRef.current = [];
        activeRecordingRef.overdubTargets = [];
        activeRecordingRef.capturedRootIdentity = null;
        trackStore.set({ tracks: [makeTrack(MIDI_TRACK_ID, 'midi')], selectedTrackId: MIDI_TRACK_ID, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        transportStore.set({
            ...defaultTransportState,
            tempo: 120,
            playheadPosition: 8,
            isLooping: true,
            loopStart: 8,
            loopEnd: 12,
            punchInEnabled: true,
            punchInBeat: 10,
            punchOutBeat: 13,
            metronomeEnabled: true,
        });
        tempoMapStore.set({ changes: [] });
        playheadPositionRef.current = 8;
        playheadClockRef.beat = 8;
        playheadClockRef.audioTimeSeconds = hardware.now;
        flushAutomergeStorageWrites();
        unsubscribeProjection = setupProjectionBridge();
    });

    afterEach(async () => {
        try {
            await stopPlayback();
            expect(workers.every((worker) => worker.terminated)).toBe(true);
            const ids = vi.mocked(audioBufferCache.set).mock.calls.map(([id]) => id);
            if (ids.length > 0) {
                const receipt = await audioBufferCache.ensureDurable(ids);
                if (receipt.status === 'durable') {
                    receipt.release();
                }
                for (const id of ids) {
                    releasePreviewAudioBuffer(id);
                    expect(getCachedAudioBuffer({ bufferId: id })).toBeNull();
                }
            }
            await withProjectAudioStorageLock(() => Promise.resolve());
        } finally {
            unsubscribeProjection?.();
            unsubscribeProjection = null;
            clearUndoHistory();
            clearHandlerRegistry();
            resetActionReplayAuthority();
            activeRecordingRef.current = [];
            activeRecordingRef.overdubTargets = [];
            activeRecordingRef.capturedRootIdentity = null;
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            automergeRepository.reset();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        }
    });

    it('settles an active punch MIDI recording on the outgoing branch before fork replaces root and keeps playback rolling', async () => {
        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        expect(takeLaneStore.value?.lanes.flatMap((lane) => lane.takes)).toHaveLength(1);
        expect(playheadClockRef.beat).toBeLessThan(12);

        const outgoingBranchId = branchStore.value!.activeBranchId;
        const outgoingRootBefore = captureProjectRootIdentity();

        const forkedBranchId = await forkProjectBranch('During punch recording');
        await settleStorage();

        expect(forkedBranchId).not.toBe(outgoingBranchId);

        expect(captureProjectRootIdentity()).not.toBe(outgoingRootBefore);
        expect(transportStore.value?.isPlaying).toBe(true);
        expect(transportStore.value?.isRecording).toBe(false);
        expect(activeRecordingRef.current).toEqual([]);

        // Tick across the first loop wrap (beat 12 = startFrame + 96,000 frames) and flush.
        const wrapTargetFrame = 4_800 + 108_000;
        while (frame < wrapTargetFrame) {
            frame += 2_400;
            await tickAt(worker, fixtureSeconds(frame));
        }
        await settleStorage();

        const outgoingBranch = branchStore.value!.branches.find((branch) => branch.branchId === outgoingBranchId)!;
        const forkedBranch = branchStore.value!.branches.find((branch) => branch.branchId === forkedBranchId)!;
        const outgoingTakes = docTakes(outgoingBranch.rootDocId);
        expect(outgoingTakes.map((take) => take.name)).toEqual(['Take 1']);
        expect(docTakes(DOC_PREFIX_ROOT)).toEqual(outgoingTakes);
        expect(docTakes(forkedBranch.rootDocId)).toEqual(outgoingTakes);
        expect(commitEntryCount()).toBe(1);
        expect(transportStore.value?.isRecording).toBe(false);
        expect(activeRecordingRef.current).toEqual([]);
        expect(transportStore.value?.isPlaying).toBe(true);

        await stopPlayback();
        expect(hardware.notifyUser).not.toHaveBeenCalled();
    });

    it('settles an active audio recording on the outgoing branch before fork and releases capture resources', async () => {
        trackStore.set({
            tracks: [makeTrack(AUDIO_TRACK_ID, 'audio')],
            selectedTrackId: AUDIO_TRACK_ID,
            ghostClips: [],
        });
        await settleStorage();

        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        // Roll forward inside the punch window so the audio recorder captures audible frames.
        frame += 24_000;
        await tickAt(worker, fixtureSeconds(frame));
        expect(hardware.terminal).not.toBeNull();

        const outgoingBranchId = branchStore.value!.activeBranchId;
        const forkedBranchId = await forkProjectBranch('During audio recording');
        await settleStorage();

        expect(forkedBranchId).not.toBe(outgoingBranchId);
        expect(hardware.audioStopCalls).toBe(1);
        expect(hardware.terminal).toBeNull();
        expect(transportStore.value?.isPlaying).toBe(true);
        expect(transportStore.value?.isRecording).toBe(false);
        expect(activeRecordingRef.current).toEqual([]);

        const outgoingBranch = branchStore.value!.branches.find((branch) => branch.branchId === outgoingBranchId)!;
        const forkedBranch = branchStore.value!.branches.find((branch) => branch.branchId === forkedBranchId)!;
        const outgoingClips = docClips(outgoingBranch.rootDocId, AUDIO_TRACK_ID);
        expect(outgoingClips).toHaveLength(1);
        expect(outgoingClips[0]?.audioBufferId).toBeTruthy();
        expect(docClips(DOC_PREFIX_ROOT, AUDIO_TRACK_ID)).toEqual(outgoingClips);
        expect(docClips(forkedBranch.rootDocId, AUDIO_TRACK_ID)).toEqual(outgoingClips);
        const outgoingTakes = docTakes(outgoingBranch.rootDocId);
        expect(outgoingTakes.map((take) => take.name)).toEqual(['Take 1']);
        expect(docTakes(DOC_PREFIX_ROOT)).toEqual(outgoingTakes);
        expect(docTakes(forkedBranch.rootDocId)).toEqual(outgoingTakes);
        expect(commitEntryCount()).toBe(1);
        expect(getCachedAudioBuffer({ bufferId: outgoingClips[0]!.audioBufferId! })).not.toBeNull();
        expect(hardware.notifyUser).not.toHaveBeenCalled();
    });

    it('refuses to stage loop-wrap takes on a successor root replaced directly mid-recording and warns on Stop', async () => {
        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        const takeOneCount = takeLaneStore.value?.lanes.flatMap((lane) => lane.takes).length ?? 0;
        expect(takeOneCount).toBe(1);
        await settleStorage();
        const takesBeforeWrap = docTakes(DOC_PREFIX_ROOT);

        const sourceDoc = automergeRepository.getDoc(DOC_PREFIX_ROOT);
        if (!sourceDoc) {
            throw new Error('Expected live root document');
        }
        replaceCrdtDoc({ id: DOC_PREFIX_ROOT, doc: cloneAutomergeDoc(sourceDoc) });

        // Tick across the loop wrap after the direct root replacement.
        const wrapTargetFrame = 4_800 + 108_000;
        while (frame < wrapTargetFrame) {
            frame += 2_400;
            await tickAt(worker, fixtureSeconds(frame));
        }
        await settleStorage();

        expect(docTakes(DOC_PREFIX_ROOT)).toEqual(takesBeforeWrap);
        await stopPlayback();
        expect(hardware.notifyUser).toHaveBeenCalledWith(
            'Recording stopped — the project switched branches while recording, so it was not kept.',
            'warning'
        );
    });

    it('refuses fork when a new recording starts while settling an earlier recording', async () => {
        trackStore.set({
            tracks: [makeTrack(AUDIO_TRACK_ID, 'audio')],
            selectedTrackId: AUDIO_TRACK_ID,
            ghostClips: [],
        });
        await settleStorage();

        const worker = await startScheduler();
        await advanceUntilRecording(worker, 4_800);
        const outgoingBranchId = branchStore.value!.activeBranchId;
        const rootBefore = captureProjectRootIdentity();
        hardware.audioStopHook = async () => {
            // Yield past closeActiveRecording's synchronous clearRecordingStatus() so
            // this simulates a fresh recording starting while the flush is awaited.
            await Promise.resolve();
            transportStore.set({ ...transportStore.value!, isRecording: true });
        };

        await expect(forkProjectBranch('Raced fork')).rejects.toThrow(/Recording started while creating a branch/);
        expect(branchStore.value?.activeBranchId).toBe(outgoingBranchId);
        expect(captureProjectRootIdentity()).toBe(rootBefore);
    });

    it('keeps playback and metronome advancing smoothly across a fork without recording', async () => {
        transportStore.set({ ...transportStore.value!, punchInEnabled: false });
        await settleStorage();

        const worker = await startScheduler();
        await tickAt(worker, fixtureSeconds(6_000));
        const rootBefore = captureProjectRootIdentity();
        await forkProjectBranch('Playback only');

        expect(captureProjectRootIdentity()).not.toBe(rootBefore);
        expect(transportStore.value?.isPlaying).toBe(true);
        expect(hardware.audioStopCalls).toBe(0);

        await tickAt(worker, fixtureSeconds(28_800));
        expect(playheadClockRef.beat).toBeGreaterThan(8.9);
        expect(hardware.scheduleClick.mock.calls.length).toBeGreaterThan(0);
    });

    it('allows a valid new manual and punch-in recording on the successor branch after fork settles', async () => {
        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        const outgoingBranchId = branchStore.value!.activeBranchId;

        await forkProjectBranch('Successor take');
        await settleStorage();
        const outgoingBranch = branchStore.value!.branches.find((branch) => branch.branchId === outgoingBranchId)!;
        const outgoingTakesBefore = docTakes(outgoingBranch.rootDocId);
        const commitsBefore = commitEntryCount();
        const successorTakesBefore = docTakes(DOC_PREFIX_ROOT);

        // Advance past the loop wrap so the retired punch window exits [10, 13) and resets.
        const wrapTargetFrame = 4_800 + 108_000;
        while (frame < wrapTargetFrame) {
            frame += 2_400;
            await tickAt(worker, fixtureSeconds(frame));
        }
        expect(transportStore.value?.isRecording).toBe(false);

        // Next pass enters [10, 13) again and opens a valid punch recording on the successor.
        await advanceUntilRecording(worker, frame);
        expect(transportStore.value?.isRecording).toBe(true);
        await stopPlayback();
        await settleStorage();

        const successorTakesAfterPunch = docTakes(DOC_PREFIX_ROOT);
        expect(commitEntryCount()).toBe(commitsBefore + 1);
        expect(successorTakesAfterPunch).toHaveLength(successorTakesBefore.length + 1);
        expect(docTakes(outgoingBranch.rootDocId)).toEqual(outgoingTakesBefore);
        expect(hardware.notifyUser).not.toHaveBeenCalled();

        await undo();
        await settleStorage();
        expect(docTakes(DOC_PREFIX_ROOT)).toEqual(successorTakesBefore);
        await redo();
        await settleStorage();
        expect(docTakes(DOC_PREFIX_ROOT)).toEqual(successorTakesAfterPunch);
        expect(docTakes(outgoingBranch.rootDocId)).toEqual(outgoingTakesBefore);

        // Also confirm a fresh manual recording works on the successor.
        transportStore.set({ ...transportStore.value!, punchInEnabled: false, playheadPosition: 8 });
        toggleRecording();
        await vi.waitFor(() => expect(transportStore.value?.isRecording).toBe(true));
        await stopPlayback();
        await settleStorage();
        expect(commitEntryCount()).toBe(commitsBefore + 2);
        expect(docTakes(DOC_PREFIX_ROOT)).toHaveLength(successorTakesAfterPunch.length + 1);
        expect(docTakes(outgoingBranch.rootDocId)).toEqual(outgoingTakesBefore);
        expect(hardware.notifyUser).not.toHaveBeenCalled();
    });

    it('progresses from Take 1 to Take 2 across loop wrap without fork and commits cleanly', async () => {
        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        expect(takeLaneStore.value?.lanes.flatMap((lane) => lane.takes)).toHaveLength(1);

        const wrapTargetFrame = 4_800 + 108_000;
        while (frame < wrapTargetFrame) {
            frame += 2_400;
            await tickAt(worker, fixtureSeconds(frame));
        }
        await settleStorage();

        expect(docTakes(DOC_PREFIX_ROOT).map((take) => take.name)).toEqual(['Take 1', 'Take 2']);
        await stopPlayback();
        await settleStorage();
        const recordedTakes = docTakes(DOC_PREFIX_ROOT);
        expect(recordedTakes.map((take) => take.name)).toEqual(['Take 1', 'Take 2']);
        expect(commitEntryCount()).toBe(1);
        expect(hardware.notifyUser).not.toHaveBeenCalled();

        await undo();
        await settleStorage();
        expect(docTakes(DOC_PREFIX_ROOT)).toEqual([]);
        await redo();
        await settleStorage();
        expect(docTakes(DOC_PREFIX_ROOT)).toEqual(recordedTakes);
    });

    it('resets a full-loop punch latch at the loop wrap so the successor can punch in on the next pass', async () => {
        transportStore.set({
            ...transportStore.value!,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 12,
            loopStart: 8,
            loopEnd: 12,
        });
        await settleStorage();

        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        const outgoingBranchId = branchStore.value!.activeBranchId;

        await forkProjectBranch('Full loop punch');
        await settleStorage();
        const outgoingBranch = branchStore.value!.branches.find((branch) => branch.branchId === outgoingBranchId)!;
        const outgoingTakes = docTakes(outgoingBranch.rootDocId);
        expect(outgoingTakes.map((take) => take.name)).toEqual(['Take 1']);
        expect(transportStore.value?.isRecording).toBe(false);

        // Stay inside the current pass [8, 12): latch stays set and does not immediately re-punch.
        frame += 2_400;
        await tickAt(worker, fixtureSeconds(frame));
        expect(playheadClockRef.beat).toBeLessThan(12);
        expect(transportStore.value?.isRecording).toBe(false);

        // Wrap into the next pass: latch clears on seam/wrap and opens a valid punch on the successor.
        const wrapTargetFrame = 4_800 + 108_000;
        while (frame < wrapTargetFrame && !transportStore.value?.isRecording) {
            frame += 2_400;
            await tickAt(worker, fixtureSeconds(frame));
        }
        expect(transportStore.value?.isRecording).toBe(true);
        await stopPlayback();
        await settleStorage();
        expect(docTakes(DOC_PREFIX_ROOT)).toHaveLength(outgoingTakes.length + 1);
        expect(docTakes(outgoingBranch.rootDocId)).toEqual(outgoingTakes);
        expect(hardware.notifyUser).not.toHaveBeenCalled();
    });

    it('rejects a concurrent forkProjectBranch call while settling an active audio recording', async () => {
        trackStore.set({
            tracks: [makeTrack(AUDIO_TRACK_ID, 'audio')],
            selectedTrackId: AUDIO_TRACK_ID,
            ghostClips: [],
        });
        await settleStorage();

        const worker = await startScheduler();
        let frame = await advanceUntilRecording(worker, 4_800);
        frame += 24_000;
        await tickAt(worker, fixtureSeconds(frame));

        const outgoingBranchId = branchStore.value!.activeBranchId;
        const heldFlush = Promise.withResolvers<void>();
        hardware.audioStopHook = () => heldFlush.promise;

        const firstFork = forkProjectBranch('First concurrent');
        await expect(forkProjectBranch('Second concurrent')).rejects.toThrow(
            /A branch transition is already in progress/
        );

        heldFlush.resolve();
        const forkedBranchId = await firstFork;
        await settleStorage();

        expect(forkedBranchId).not.toBe(outgoingBranchId);
        const outgoingBranch = branchStore.value!.branches.find((branch) => branch.branchId === outgoingBranchId)!;
        expect(docClips(outgoingBranch.rootDocId, AUDIO_TRACK_ID)).toHaveLength(1);
        expect(docClips(outgoingBranch.rootDocId, AUDIO_TRACK_ID)[0]?.audioBufferId).toBeTruthy();
        expect(commitEntryCount()).toBe(1);
        expect(hardware.notifyUser).not.toHaveBeenCalled();
    });
});

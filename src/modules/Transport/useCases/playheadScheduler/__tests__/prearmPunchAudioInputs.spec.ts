import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';

import { defaultTransportState, type TransportState } from '../../../models/TransportState';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { closeAutomaticPunch } from '../closeAutomaticPunch';
import { handlePunchAudioTerminal } from '../handlePunchAudioTerminal';
import { punchAudioPrearm } from '../prearmPunchAudioInputs';
import { schedulerSession } from '../schedulerSession';
import { type SchedulerRuntime, type SchedulerTickContext } from '../schedulerSessionContext';
import { schedulerTickRecording } from '../schedulerTickRecording';
import { stopPlayheadScheduler } from '../stopPlayheadScheduler';

const mocks = vi.hoisted(() => ({
    prepareAudioRecording: vi.fn<(...args: unknown[]) => Promise<boolean>>(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn<(...args: unknown[]) => boolean>(() => true),
    releasePreparedAudioRecording: vi.fn<(...args: unknown[]) => void>(),
    startAudioRecording: vi.fn<(...args: unknown[]) => Promise<boolean>>(() => Promise.resolve(true)),
    stopAudioRecording: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    getMixLatencySeconds: vi.fn<() => number>(() => 0.015),
    startRecording: vi.fn(() => [{ id: 'clip-punch-1', trackId: 'track-audio', startBeat: 4, endBeat: 4 }]),
    discardRecording: vi.fn(),
    commitRecording: vi.fn(() => Promise.resolve()),
    captureRecordingCommitRetirement: vi.fn(() => vi.fn()),
    notifyUser: vi.fn(),
    tracks: [
        {
            id: 'track-audio',
            name: 'Audio 1',
            kind: 'audio' as const,
            armed: true,
            frozen: false,
            inputId: 'mic-1',
            muted: false,
            sends: [],
            clips: [],
            freezeState: { status: 'active' as const, frozenBufferId: null },
        },
    ],
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    activeRecordingRef: { current: [] as string[], capturedRootIdentity: 'root-1' },
    getTrackEligibility: () => ({ acceptsRecording: true }),
    isFrozenTrackRefusingRecording: () => false,
    trackStore: {
        get value() {
            return { tracks: mocks.tracks };
        },
    },
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    startRecording: mocks.startRecording,
    discardRecording: mocks.discardRecording,
    commitRecording: mocks.commitRecording,
    captureRecordingCommitRetirement: mocks.captureRecordingCommitRetirement,
    stopRecording: vi.fn(() => Promise.resolve('closed')),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    prepareAudioRecording: mocks.prepareAudioRecording,
    armPreparedAudioRecordingStart: mocks.armPreparedAudioRecordingStart,
    releasePreparedAudioRecording: mocks.releasePreparedAudioRecording,
    startAudioRecording: mocks.startAudioRecording,
    stopAudioRecording: mocks.stopAudioRecording,
    getMixLatencySeconds: mocks.getMixLatencySeconds,
    getAudioContext: vi.fn(() => ({ currentTime: 2.0, sampleRate: 48_000, baseLatency: 0.01, outputLatency: 0.005 })),
    stopAllScheduled: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
}));
vi.mock('#/modules/Project/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/stores')>()),
    getSettledProjectId: () => 'proj-1',
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: () => 'root-1',
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

function makeTransport(overrides: Partial<TransportState> = {}): TransportState {
    return {
        ...defaultTransportState,
        isPlaying: true,
        isRecording: false,
        punchInEnabled: true,
        punchInBeat: 4,
        punchOutBeat: 8,
        tempo: 120,
        ...overrides,
    };
}

function makeRuntime(now = 1.0): SchedulerRuntime {
    return {
        schedulerGeneration: schedulerSession.generation,
        cancellation: { isCurrent: () => true } as SchedulerRuntime['cancellation'],
        ctx: {
            currentTime: now,
            sampleRate: 48_000,
            baseLatency: 0.01,
            outputLatency: 0.005,
        } as unknown as AudioContext,
        loopAudioSchedule: { reset: vi.fn() } as unknown as SchedulerRuntime['loopAudioSchedule'],
        captureClock: {} as SchedulerRuntime['captureClock'],
        readCapture: () => ({ carrier: 'browser' }),
        initialEmissionPending: false,
        preparedMidi: {} as SchedulerRuntime['preparedMidi'],
        initialSchedulingAnchor: undefined,
        previousTempo: 120,
        previousFrozenMidiOwners: new Map(),
        grainMs: 10,
        lastTickSettledAtMs: 0,
        lastTickOverran: false,
        preparedInitial: undefined,
        onRoll: undefined,
        tick: vi.fn(),
        startWorker: vi.fn(),
    };
}

function makeTick(overrides: Partial<SchedulerTickContext> = {}): SchedulerTickContext {
    const current = overrides.current ?? makeTransport();
    return {
        schedulerGeneration: schedulerSession.generation,
        initial: false,
        current,
        now: 1.0,
        nativeCaptureBeat: null,
        captureRead: { carrier: 'browser' },
        browserCapture: true,
        changes: [],
        liveChanges: null,
        currentTempo: current.tempo,
        newPosition: 2.0,
        tickStartPosition: 1.98,
        dyingTickStartPosition: 1.98,
        lookAheadBeats: 0.2,
        seam: null,
        publishedBeat: 2.0,
        lateWrap: false,
        lateWrapSeamAudioTime: null,
        lateWrapSeams: 1,
        lateWrapPassSeconds: 0,
        editPassEndBeat: undefined,
        capturedEditBoundary: null,
        capturedJumpBoundary: null,
        jumpToPosition: null,
        reemitAfterEdit: false,
        skipsStalledSpan: false,
        unfrozeMidiMedia: false,
        changedMidiMediaTrackIds: new Set(),
        rackDiscontinuity: false,
        supersededSoundedSeams: 0,
        jumpClosedRecordingPasses: 0,
        openedRecording: false,
        soundedMidiSeams: [],
        completedAudioSeamsBeforeJump: [],
        completedSeam: null,
        completedPendingSeam: false,
        completedPendingSeamEntry: null,
        ...overrides,
    };
}

describe('punch-in pre-arming (prearmPunchAudioInputs + scheduler integration)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillTransportRegisteredPorts();
        schedulerSession.punchRecordingActive = false;
        schedulerSession.automaticPunch = null;
        mocks.tracks = [
            {
                id: 'track-audio',
                name: 'Audio 1',
                kind: 'audio',
                armed: true,
                frozen: false,
                inputId: 'mic-1',
                muted: false,
                sends: [],
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            },
        ];
        transportStore.set(makeTransport());
        punchAudioPrearm.clear();
        mocks.releasePreparedAudioRecording.mockClear();
    });

    afterEach(() => {
        punchAudioPrearm.clear();
        schedulerSession.punchRecordingActive = false;
        schedulerSession.automaticPunch?.dispose();
        schedulerSession.automaticPunch = null;
    });

    it('prepares during lead-in, arms latency-compensated startFrame, and passes it at punch-in', async () => {
        const runtime = makeRuntime(1.0);
        // Beat 2 at 120 BPM is 1.0 s away from punch-in at beat 4 (> 150 ms look-ahead).
        await schedulerTickRecording.emitRecordingAndPunch(
            runtime,
            makeTick({ now: 1.0, newPosition: 2.0, publishedBeat: 2.0 })
        );
        expect(mocks.prepareAudioRecording).toHaveBeenCalledExactlyOnceWith('track-audio', 'mic-1');
        expect(mocks.armPreparedAudioRecordingStart).not.toHaveBeenCalled();

        // At beat 3.8 (0.1 s before beat 4 at 120 BPM, inside 150 ms look-ahead):
        // totalLatency = 0.01 (base) + 0.005 (output) + 0.015 (mix) = 0.03 s.
        // Expected startFrame = round((1.9 + 0.1 + 0.03) * 48000) = 97_440.
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.9),
            makeTick({ now: 1.9, newPosition: 3.8, tickStartPosition: 3.78, publishedBeat: 3.8 })
        );
        expect(mocks.armPreparedAudioRecordingStart).toHaveBeenCalledExactlyOnceWith('track-audio', 97_440);
        expect(mocks.startAudioRecording).not.toHaveBeenCalled();

        // Crossing beat 4 opens punch-in and passes the same latency-compensated startFrame.
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(2.01),
            makeTick({ now: 2.01, newPosition: 4.02, tickStartPosition: 3.98, publishedBeat: 4.02 })
        );
        expect(mocks.startAudioRecording).toHaveBeenCalledOnce();
        const observer = mocks.startAudioRecording.mock.calls[0]?.[3] as {
            startFrame?: number;
            allowLateStart?: true;
        };
        expect(observer.startFrame).toBe(97_440);
        expect(observer.allowLateStart).toBe(true);
    });

    it('recomputes startFrame when tempo changes and releases input when punch is disabled or stopped', async () => {
        // Prepare at beat 3.8 (120 BPM -> 0.1 s to beat 4).
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.9),
            makeTick({ now: 1.9, newPosition: 3.8, tickStartPosition: 3.78, publishedBeat: 3.8 })
        );
        expect(mocks.armPreparedAudioRecordingStart).toHaveBeenLastCalledWith('track-audio', 97_440);

        // Tempo drops to 60 BPM (0.2 beats left = 0.2 s > 0.15 s -> waits until 3.9 where 0.1 beats = 0.1 s).
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(2.0),
            makeTick({
                current: makeTransport({ tempo: 60 }),
                now: 2.0,
                newPosition: 3.9,
                tickStartPosition: 3.89,
                publishedBeat: 3.9,
            })
        );
        // Expected startFrame = round((2.0 + 0.1 + 0.03) * 48000) = 102_240.
        expect(mocks.armPreparedAudioRecordingStart).toHaveBeenLastCalledWith('track-audio', 102_240);

        // Disabling punch releases unused prepared input so the mic light turns off.
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(2.01),
            makeTick({
                current: makeTransport({ punchInEnabled: false }),
                now: 2.01,
                newPosition: 3.91,
                publishedBeat: 3.91,
            })
        );
        expect(mocks.releasePreparedAudioRecording).toHaveBeenCalledOnce();

        // Re-prepare, then stopPlayheadScheduler releases it cleanly.
        mocks.releasePreparedAudioRecording.mockClear();
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.0),
            makeTick({ now: 1.0, newPosition: 2.0, publishedBeat: 2.0 })
        );
        stopPlayheadScheduler();
        expect(mocks.releasePreparedAudioRecording).toHaveBeenCalledOnce();
    });

    it('releases and re-prepares when punchInBeat moves further out after arming in look-ahead', async () => {
        // First tick inside 150 ms look-ahead arms startFrame for beat 4.
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.9),
            makeTick({ now: 1.9, newPosition: 3.8, tickStartPosition: 3.78, publishedBeat: 3.8 })
        );
        expect(mocks.prepareAudioRecording).toHaveBeenCalledTimes(1);
        expect(mocks.armPreparedAudioRecordingStart).toHaveBeenCalledExactlyOnceWith('track-audio', 97_440);

        // User moves punchInBeat out to beat 8 (> 150 ms away): armed input must be released and re-prepared.
        mocks.releasePreparedAudioRecording.mockClear();
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.91),
            makeTick({
                current: makeTransport({ punchInBeat: 8, punchOutBeat: 12 }),
                now: 1.91,
                newPosition: 3.82,
                tickStartPosition: 3.8,
                publishedBeat: 3.82,
            })
        );
        expect(mocks.releasePreparedAudioRecording).toHaveBeenCalledExactlyOnceWith('track-audio');
        expect(mocks.prepareAudioRecording).toHaveBeenCalledTimes(2);
    });

    it('releases and re-prepares when punch region moves behind punchScanBeat while looping after arming', async () => {
        const loopingTransport = makeTransport({
            isLooping: true,
            loopStart: 0,
            loopEnd: 16,
            punchInBeat: 4,
            punchOutBeat: 8,
        });
        transportStore.set(loopingTransport);

        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.9),
            makeTick({
                current: loopingTransport,
                now: 1.9,
                newPosition: 3.8,
                tickStartPosition: 3.78,
                publishedBeat: 3.8,
            })
        );
        expect(mocks.armPreparedAudioRecordingStart).toHaveBeenCalledExactlyOnceWith('track-audio', 97_440);

        mocks.releasePreparedAudioRecording.mockClear();
        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.92),
            makeTick({
                current: makeTransport({
                    isLooping: true,
                    loopStart: 0,
                    loopEnd: 16,
                    punchInBeat: 1,
                    punchOutBeat: 3,
                }),
                now: 1.92,
                newPosition: 3.85,
                tickStartPosition: 3.82,
                publishedBeat: 3.85,
            })
        );
        expect(mocks.releasePreparedAudioRecording).toHaveBeenCalledExactlyOnceWith('track-audio');
        expect(mocks.prepareAudioRecording).toHaveBeenCalledTimes(2);
    });

    it('notifies user BEFORE punch-in when input preparation fails during lead-in', async () => {
        mocks.prepareAudioRecording.mockRejectedValueOnce(new Error('permission denied'));

        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(1.0),
            makeTick({ now: 1.0, newPosition: 2.0, publishedBeat: 2.0 })
        );

        await vi.waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Punch-in audio input failed to prepare. Check the selected audio input.',
                'error'
            )
        );
    });

    it('prepares next loop pass BEFORE stopping audio recording on looping punch-out', async () => {
        const callOrder: string[] = [];
        mocks.prepareAudioRecording.mockImplementation(async () => {
            callOrder.push('prepare');
            return true;
        });
        mocks.stopAudioRecording.mockImplementation(async () => {
            callOrder.push('stopAudioRecording');
        });
        transportStore.set(
            makeTransport({ isLooping: true, loopStart: 0, loopEnd: 16, punchInBeat: 4, punchOutBeat: 8 })
        );

        await closeAutomaticPunch(
            {
                outBeat: 8,
                ready: () => true,
                dispose: vi.fn(),
                read: () => ({
                    status: 'bounded',
                    startContextSeconds: 2.0,
                    ending: {
                        contextSeconds: 4.0,
                        beatAtContextSeconds: () => 8,
                        midiPosition: { beat: 8, passIndex: 0 },
                    },
                }),
            },
            () => true
        );

        expect(callOrder).toEqual(['prepare', 'stopAudioRecording']);
    });

    it('shifts clip startBeat to where audio began and notifies user when input opened late for punch-in', () => {
        // Punch-in was at beat 4 (2.0 s at 120 BPM), latency = 0.03 s, context anchor at beat 4 = 2.0 s.
        // Audio started 0.25 s late (sampleZeroContextSeconds = 2.28 s -> mediaOriginSeconds = 2.25 s = beat 4.5).
        handlePunchAudioTerminal({
            changes: [],
            tempo: 120,
            captureClocks: {
                isOwnerCurrent: () => true,
                remove: vi.fn(),
            } as unknown as Parameters<typeof handlePunchAudioTerminal>[0]['captureClocks'],
            admission: {
                trackId: 'track-audio',
                inputId: 'mic-1',
                recClip: {
                    id: 'clip-punch-1',
                    trackId: 'track-audio',
                    startBeat: 4,
                    endBeat: 8,
                } as unknown as Parameters<typeof handlePunchAudioTerminal>[0]['admission']['recClip'],
                retireCommit: vi.fn(),
                latencySeconds: 0.03,
                captureClock: {
                    nativeOwned: false,
                    frozen: false,
                    relocation: null,
                    nativeHistory: { isOwnerCurrent: () => true, isProjectionKnown: () => true },
                    freeze: vi.fn(),
                } as unknown as Parameters<typeof handlePunchAudioTerminal>[0]['admission']['captureClock'],
                captureAnchor: {
                    provisionalStartBeat: 4,
                    songSeconds: 2.0,
                    contextSeconds: 2.0,
                    latencySeconds: 0.03,
                },
                recordingStopsAtAdmission: 0,
            },
            result: {
                kind: 'completed',
                buffer: { duration: 1.75 } as AudioBuffer,
                sampleZeroContextFrame: Math.round(2.28 * 48_000),
                sampleRate: 48_000,
            },
        });

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Audio input opened late — the take starts where audio capture began.',
            'warning'
        );
        expect(mocks.commitRecording).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'clip-punch-1', startBeat: expect.closeTo(4.5, 6), endBeat: 8 }),
            expect.objectContaining({ mediaOriginSeconds: expect.closeTo(2.25, 6) }),
            expect.any(Object)
        );
    });

    it('discards the punch take and notifies user when late audio starts at or after punch-out', () => {
        // Punch-in was beat 4 (2.0 s) to punch-out beat 8 (4.0 s); audio began at 4.03 s - 0.03 s = 4.0 s (beat 8).
        handlePunchAudioTerminal({
            changes: [],
            tempo: 120,
            captureClocks: {
                isOwnerCurrent: () => true,
                remove: vi.fn(),
            } as unknown as Parameters<typeof handlePunchAudioTerminal>[0]['captureClocks'],
            admission: {
                trackId: 'track-audio',
                inputId: 'mic-1',
                recClip: {
                    id: 'clip-punch-1',
                    trackId: 'track-audio',
                    startBeat: 4,
                    endBeat: 8,
                } as unknown as Parameters<typeof handlePunchAudioTerminal>[0]['admission']['recClip'],
                retireCommit: vi.fn(),
                latencySeconds: 0.03,
                captureClock: {
                    nativeOwned: false,
                    frozen: false,
                    relocation: null,
                    nativeHistory: { isOwnerCurrent: () => true, isProjectionKnown: () => true },
                    freeze: vi.fn(),
                } as unknown as Parameters<typeof handlePunchAudioTerminal>[0]['admission']['captureClock'],
                captureAnchor: {
                    provisionalStartBeat: 4,
                    songSeconds: 2.0,
                    contextSeconds: 2.0,
                    latencySeconds: 0.03,
                },
                recordingStopsAtAdmission: 0,
            },
            result: {
                kind: 'completed',
                buffer: { duration: 0.5 } as AudioBuffer,
                sampleZeroContextFrame: Math.round(4.03 * 48_000),
                sampleRate: 48_000,
            },
        });

        expect(mocks.discardRecording).toHaveBeenCalledExactlyOnceWith('clip-punch-1');
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Audio input was not ready in time for the punch-in — no audio was captured.',
            'warning'
        );
        expect(mocks.commitRecording).not.toHaveBeenCalled();
    });

    it('discards provisional clip and warns once when admission settles false without musician stop', async () => {
        const pendingStart = Promise.withResolvers<boolean>();
        mocks.startAudioRecording.mockImplementationOnce(() => pendingStart.promise);

        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(2.0),
            makeTick({ now: 2.0, newPosition: 4.1, tickStartPosition: 3.9, publishedBeat: 4.0 })
        );
        expect(mocks.startAudioRecording).toHaveBeenCalledOnce();

        pendingStart.resolve(false);
        await vi.waitFor(() => expect(mocks.discardRecording).toHaveBeenCalledExactlyOnceWith('clip-punch-1'));
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Audio input was not ready in time for the punch-in — no audio was captured.',
            'warning'
        );
    });

    it('discards provisional clip quietly when admission settles false after a manual stop', async () => {
        const pendingStart = Promise.withResolvers<boolean>();
        mocks.startAudioRecording.mockImplementationOnce(() => pendingStart.promise);

        await schedulerTickRecording.emitRecordingAndPunch(
            makeRuntime(2.0),
            makeTick({ now: 2.0, newPosition: 4.1, tickStartPosition: 3.9, publishedBeat: 4.0 })
        );
        expect(mocks.startAudioRecording).toHaveBeenCalledOnce();

        recordingLifecycle.noteRecordingStop();
        pendingStart.resolve(false);
        await vi.waitFor(() => expect(mocks.discardRecording).toHaveBeenCalledExactlyOnceWith('clip-punch-1'));
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});

import { setImmediate } from 'node:timers/promises';

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { scheduleAdjustmentLayers, stopAllScheduled } from '#/modules/AudioEngine/useCases';
import {
    applyModulationToEngine,
    startAutomationRecording,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';

import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { type TempoMapStoreState } from '../../stores/tempoMapStore';
import { evaluateFollowActions } from '../evaluateFollowActions';
import { disposePlayheadScheduler } from '../playheadScheduler/disposePlayheadScheduler';
import { schedulerSession } from '../playheadScheduler/schedulerSession';
import { startPlayheadScheduler } from '../playheadScheduler/startPlayheadScheduler';
import { stopPlayheadScheduler } from '../playheadScheduler/stopPlayheadScheduler';
import { applyAutomation } from '../scheduling/applyAutomation/applyAutomation';
import { applyVcaGains } from '../scheduling/applyAutomation/applyVcaGains';
import { deviceReadBeatByTrack } from '../scheduling/applyAutomation/deviceReadBeatByTrack';
import { disposeAudioClipScheduling } from '../scheduling/disposeAudioClipScheduling';
import { scheduleAudioClips } from '../scheduling/scheduleAudioClips';
import { scheduleMidiNotes } from '../scheduling/scheduleMidiNotes';
import { panicYeastRuntime } from '../transportControls/panicYeastRuntime';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

type FakeWorker = {
    onmessage: ((e: MessageEvent<unknown>) => void) | null;
    postMessage: (msg: unknown) => void;
    terminate: () => void;
};

type TestRecordingClip = {
    id: string;
    trackId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    type: 'audio';
    audioBufferId?: string;
    fadeInBeats: number;
    fadeOutBeats: number;
    gain: number;
    color: string;
    locked: boolean;
    muted: boolean;
};

type UpdateClipMock = (clipId: string, updater: (clip: TestRecordingClip) => TestRecordingClip) => void;

type StartAudioRecordingMock = typeof import('#/modules/AudioEngine/useCases').startAudioRecording;

type CacheAudioBufferMock = (input: { buffer: AudioBuffer; bufferId?: string }) => string;

// Shared mutable test state, hoisted so the vi.mock factories below can close
// over it (vi.mock factories are hoisted above imports).
const activeRecordingRefState = vi.hoisted((): { current: string[] } => ({ current: [] }));

const harness = vi.hoisted(() => ({
    clock: 0,
    logger: {
        error: vi.fn(),
    },
    cache_audio_buffer: vi.fn<CacheAudioBufferMock>(({ bufferId }) => bufferId ?? 'generated-test-buffer'),
    setTransportInfo: vi.fn(),
    start_audio_recording: vi.fn<StartAudioRecordingMock>(() => Promise.resolve(true)),
    start_recording: vi.fn<() => TestRecordingClip[]>(() => []),
    stop_audio_recording: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    stop_recording: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    panic_yeast_runtime: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    workers: [] as FakeWorker[],
    track_store: {
        value: { tracks: [] as { id: string; kind: 'audio' | 'midi'; armed: boolean; clips: TestRecordingClip[] }[] },
    },
    transport_store: {
        value: null as import('../../stores/transportStore').TransportState | null,
        set: vi.fn(),
    },
    tempo_map_store: {
        value: { changes: [] as TempoMapStoreState['changes'] },
    },
    update_clip: vi.fn<UpdateClipMock>(),
    commit_recording: vi.fn<typeof import('#/modules/Arrangement/useCases').commitRecording>(() => Promise.resolve()),
    stage_recording_take: vi.fn(),
}));

vi.mock('../../stores/transportStore', () => ({
    transportStore: harness.transport_store,
}));
vi.mock('../../stores/playheadPositionRef', () => ({
    playheadPositionRef: { current: 0 },
}));
vi.mock('../../stores/tempoMapStore', () => ({
    tempoMapStore: harness.tempo_map_store,
}));
vi.mock('../../models/TempoMap', () => ({
    getTempoAtBeat: vi.fn(() => 120),
    samplesToBeat: vi.fn(
        (_changes: unknown, samples: number, tempo: number, sampleRate: number) => ((samples / sampleRate) * tempo) / 60
    ),
    // Flat 120 BPM — two beats a second — to match the tempo above. This spec
    // exercises the tick's control flow, not the integration; the integration
    // itself is covered where the tempo map is real.
    secondsBetweenBeats: vi.fn((_changes: unknown, fromBeat: number, toBeat: number) => (toBeat - fromBeat) / 2),
    beatAtSecondsFromAnchor: vi.fn(
        (_changes: unknown, anchorBeat: number, elapsedSeconds: number) => anchorBeat + elapsedSeconds * 2
    ),
}));
vi.mock('#/modules/Arrangement/stores', () => ({
    resolveEligibleClipWriteTarget: vi.fn<typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget>(
        () => ({ status: 'ineligible' })
    ),
    adjustmentLayerStore: { value: null },
    gainEnvelopeStore: { value: null },
    getTrackEligibility: vi.fn(() => ({ acceptsRecording: true })),
    isFrozenTrackRefusingRecording: vi.fn(() => false),
    markerStore: { value: null },
    updateClipInStore: vi.fn(() => false),
    vcaGroupStore: { value: null },
    warpStateStore: { value: null },

    trackStore: harness.track_store,
    takeLaneStore: { value: { lanes: [] } },
    // The loop-wrap take path and the #5517 ownership guard read which clips
    // are actively recording; cases that model a punch take seed it.
    activeRecordingRef: activeRecordingRefState,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getTrackStoreState: vi.fn(),
    captureRecordingCommitRetirement: () => () => {},
    hasAutomaticRecordingMidiCapture: () => false,
    admitRecordingCaptureClock: (clipId: string): string | null =>
        harness.track_store.value.tracks.some((track) => track.clips.some((clip) => clip.id === clipId))
            ? `take-${clipId}`
            : null,
    observeRecordingPassEntry: vi.fn(),
    prepareRecoveredRecording: vi.fn(),
    resolveClipsWithComping: (_trackId: string, clips: { startBeat: number; endBeat: number }[]) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        })),
    discardRecording: vi.fn(),
    addTakeLane: vi.fn(),
    addTake: vi.fn(),
    stageRecordingTake: harness.stage_recording_take,
    commitRecording: harness.commit_recording,
    startRecording: () => {
        const clips = harness.start_recording();
        for (const clip of clips) {
            harness.track_store.value.tracks.find((track) => track.id === clip.trackId)?.clips.push(clip);
        }
        activeRecordingRefState.current = clips.map((clip) => clip.id);
        return clips;
    },
    stopRecording: harness.stop_recording,
    updateClip: harness.update_clip,
    takeOwnsRecordingRoot: vi.fn(() => true),
}));
vi.mock('../evaluateFollowActions', () => ({
    evaluateFollowActions: vi.fn(() => ({ jumpToPosition: null, shouldStop: false })),
}));
vi.mock('../transportControls/panicYeastRuntime', () => ({
    panicYeastRuntime: harness.panic_yeast_runtime,
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    captureEventPositionAt: ({ audioTime }: { audioTime: number }) => ({ beat: audioTime * 2, passIndex: 0 }),
    projectCommittedGroove: <Event>({ events }: { events: readonly Event[] }): readonly Event[] => events,
    shouldPlayMidiEvent: ({ probabilityPercent }: { probabilityPercent: number }) => {
        if (probabilityPercent <= 0) {
            return false;
        }
        if (probabilityPercent >= 100) {
            return true;
        }
        throw new Error('This scheduler fixture requires deterministic note probability');
    },
    adaptGrooveTemplateForConsumer: vi.fn(),
    getGrooveTemplate: vi.fn(),
    getScopedGrooveAssignment: vi.fn(),
    getScopedGrooveConsumerId: vi.fn(),
    getStraightGrooveTemplateId: vi.fn(),
    projectDrumPreviewCandidateNotes: vi.fn(),
    restoreGrooveAssignment: vi.fn(),

    isOverdubLanding: () => false,
    countSettledOverdubPasses: () => 0,
    waitForOverdubLanding: () => Promise.resolve(),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({ captureProjectRootIdentity: () => 'scheduler-fixture-root' }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    // No device in this fixture hosts stored controllers: `scheduleMidiNotes` is
    // mocked, so nothing records stored engagement for the release to ask about.
    hostsStoredControllers: vi.fn(() => false),
    readStoredControllerDefault: vi.fn((): number | undefined => undefined),
    resolveStoredControllerHosting: vi.fn(() => null),
    // No cached/frozen programme in this scheduler-window fixture.
    getCachedAudioBuffer: vi.fn(() => null),
    getCurrentTime: () => harness.clock,
    ensureTrackStrip: vi.fn(() => ({ preFaderTap: { connect: vi.fn() } })),
    createBufferSource: vi.fn(() => ({
        buffer: null,
        playbackRate: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
    })),
    createNativeRecordingCaptureClock: vi.fn(() => ({
        admission: null,
        last: null,
        read: () => ({ carrier: 'browser' as const }),
    })),
    ensureCachedAudioBuffersDurable: vi.fn(),
    openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
    analyzePitchForClip: vi.fn(),
    ensureBusStrip: vi.fn(),
    getEngineState: vi.fn(),
    removeSend: vi.fn(),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    unwireSidechainRoute: vi.fn(),
    wireSidechainRoute: vi.fn(),

    advanceNoteExpression: vi.fn(),
    cacheAudioBuffer: harness.cache_audio_buffer,
    getTrackStrip: vi.fn(),
    stopAllScheduled: vi.fn(),
    cancelTrackAutomationRamps: vi.fn(),
    startAudioRecording: harness.start_audio_recording,
    stopAudioRecording: harness.stop_audio_recording,
    prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
    armPreparedAudioRecordingStart: vi.fn(() => true),
    releasePreparedAudioRecording: vi.fn(),
    getAudioContext: vi.fn(() => ({
        get currentTime() {
            return harness.clock;
        },
        createGain: vi.fn(() => ({
            gain: {
                value: 1,
                cancelScheduledValues: vi.fn(),
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        })),
    })),
    AudioEngineToken: {
        setTransportInfo: (...args: unknown[]): void => {
            harness.setTransportInfo(...args);
        },
    },
    readAudioEngine: () => ({
        setTransportInfo: (...args: unknown[]): void => {
            harness.setTransportInfo(...args);
        },
    }),
    scheduleAdjustmentLayers: vi.fn(),
    // Missing from this mock until MD-5: every tick threw here, so the tail of
    // runTick — including the `lastScheduledBeat` high-water-mark update the
    // MIDI re-emission gate reads — never ran under test. Any assertion about
    // scheduling windows was vacuous while that hole was open.
    refreshSidechainAlignment: vi.fn(),
    getCompensationDelay: vi.fn(() => 0),
    getMixLatencySeconds: vi.fn(() => 0),
    // No native engine in this harness, so the cursor is the scheduler's own
    // integration. Omitting it throws in the same tail `refreshSidechainAlignment`
    // used to, and every assertion past that point goes vacuous again.
    readNativeEnginePlayheadSeconds: vi.fn((): number | null => null),
}));
vi.mock('#/infra/logger/appLogger', () => ({ logger: harness.logger }));
vi.mock('../scheduling/scheduleMetronome', () => ({
    scheduleMetronome: vi.fn(),
}));
vi.mock('../scheduling/resetMetronomeBeat', () => ({
    resetMetronomeBeat: vi.fn(),
}));
vi.mock('../scheduling/scheduleAudioClips', () => ({
    scheduleAudioClips: vi.fn(),
}));
vi.mock('../scheduling/disposeAudioClipScheduling', () => ({
    disposeAudioClipScheduling: vi.fn(),
}));
vi.mock('../scheduling/applyAutomation/applyVcaGains', () => ({
    applyVcaGains: vi.fn(),
}));
vi.mock('../scheduling/applyAutomation/applyAutomation', () => ({
    applyAutomation: vi.fn(),
}));
vi.mock('#/modules/Automation/useCases', () => ({
    startAutomationRecording: vi.fn(),
    stopAutomationRecording: vi.fn(),
    clearAppliedModulationValues: vi.fn(),
    applyModulation: vi.fn(),
    applyModulationToEngine: vi.fn(),
}));
vi.mock('../scheduling/scheduleMidiNotes', () => ({
    scheduleMidiNotes: vi.fn(() => Promise.resolve()),
}));

// Stub the Worker the scheduler creates so we can capture its message handler
// and drive ticks synchronously instead of relying on a real worker thread.
const OriginalWorker = globalThis.Worker;
let schedulerTickSequence = 0;
let performanceNow: MockInstance<Performance['now']>;
beforeEach(() => {
    performanceNow = vi.spyOn(performance, 'now').mockReturnValue(100);
    fillTransportRegisteredPorts();
    harness.clock = 0;
    activeRecordingRefState.current = [];
    harness.workers = [];
    schedulerTickSequence = 0;
    class WorkerStub {
        onmessage: ((e: MessageEvent<unknown>) => void) | null = null;
        postMessage = vi.fn();
        terminate = vi.fn();
        constructor() {
            harness.workers.push(this);
        }
    }
    globalThis.Worker = WorkerStub as unknown as typeof Worker;
});
afterEach(() => {
    performanceNow.mockRestore();
    globalThis.Worker = OriginalWorker;
});

function lastWorker(): FakeWorker {
    const worker = harness.workers.at(-1);
    if (!worker) {
        throw new Error('Scheduler has not created a worker');
    }
    return worker;
}

function schedulerTick(worker: FakeWorker): MessageEvent<unknown> {
    const start = vi
        .mocked(worker.postMessage)
        .mock.calls.map(([message]) => message)
        .findLast(
            (message): message is { type: 'start'; generation: number } =>
                typeof message === 'object' &&
                message !== null &&
                'type' in message &&
                message.type === 'start' &&
                'generation' in message &&
                typeof message.generation === 'number'
        );
    if (!start) {
        throw new Error('Worker has not received a start command');
    }
    schedulerTickSequence++;
    const receivedAtMs = performance.timeOrigin + performance.now();
    return {
        data: {
            type: 'tick',
            generation: start.generation,
            sequence: schedulerTickSequence,
            scheduledAtMs: receivedAtMs - 2,
            sentAtMs: receivedAtMs,
        },
    } as MessageEvent<unknown>;
}

function emitSchedulerTick(worker: FakeWorker): void {
    const handler = worker.onmessage;
    if (!handler) {
        throw new Error('Worker has no message handler');
    }
    handler(schedulerTick(worker));
}

const playingTransport = {
    isPlaying: true,
    isRecording: false,
    isLooping: false,
    overdubEnabled: false,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    tempo: 120,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
    playheadPosition: 0,
    loopStart: 0,
    loopEnd: 0,
    scheduleGrainMs: 10,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    countInEnabled: false,
    countInBars: 1,
    preRollEnabled: false,
    preRollBars: 2,
    masterGain: 80,
};

/** Fire one scheduler tick through the captured worker handler. */
async function fireTick(): Promise<void> {
    const worker = lastWorker();
    emitSchedulerTick(worker);
    await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
}

function create_test_audio_buffer(): AudioBuffer {
    return {
        duration: 1,
        length: 48000,
        numberOfChannels: 1,
        sampleRate: 48000,
        copyFromChannel: () => {},
        copyToChannel: () => {},
        getChannelData: () => new Float32Array(48000),
    } satisfies AudioBuffer;
}

describe('startPlayheadScheduler', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        harness.transport_store.value = null;
        harness.start_audio_recording.mockResolvedValue(true);
        harness.stop_audio_recording.mockResolvedValue();
    });

    it('does not start automation recording when transport state is missing', () => {
        startPlayheadScheduler();

        expect(startAutomationRecording).not.toHaveBeenCalled();
    });

    it('clears stale dedup Sets and stops orphaned sources from a skipped teardown', () => {
        // Pause's recording-flush continuation deliberately skips scheduler
        // teardown when a play landed during the flush. The fresh session must
        // not inherit the old one's dedup Sets (a stale frozen entry would
        // suppress rescheduling for the whole session) or its still-playing
        // sources (they would play out of sync with the restarted playhead).
        harness.transport_store.value = { ...playingTransport };
        const orphanSource = { stop: vi.fn() } as unknown as AudioBufferSourceNode;
        schedulerSession.activeAudioSources.push(orphanSource);
        schedulerSession.scheduledAudioClips.add('stale-clip');
        schedulerSession.scheduledFrozenTracks.add('stale-track');

        startPlayheadScheduler();

        expect(schedulerSession.scheduledAudioClips.size).toBe(0);
        expect(schedulerSession.scheduledFrozenTracks.size).toBe(0);
        expect(orphanSource.stop).toHaveBeenCalled();
        expect(schedulerSession.activeAudioSources).toHaveLength(0);

        disposePlayheadScheduler();
    });
});

describe('stopPlayheadScheduler', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        harness.start_audio_recording.mockResolvedValue(true);
        harness.stop_audio_recording.mockResolvedValue();
    });

    it('stops automation recording', () => {
        stopPlayheadScheduler();

        expect(stopAutomationRecording).toHaveBeenCalled();
    });

    it('registers the teardown punch-out commit on the recording lifecycle so a following stop awaits it', async () => {
        // Earlier cases can leave a settled commit tracked; drain them so the
        // only commit the wait below observes is this teardown's.
        await recordingLifecycle.waitForCommits();

        let release_commit: (() => void) | undefined;
        const held_commit = new Promise<void>((resolve) => {
            release_commit = resolve;
        });
        harness.stop_recording.mockImplementationOnce(() => held_commit);
        // A teardown punch-out closes a punch the rolling transport opened.
        harness.transport_store.value = { ...playingTransport };
        schedulerSession.punchRecordingActive = true;
        playheadPositionRef.current = 1.5;
        playheadClockRef.beat = 1.5;
        playheadClockRef.audioTimeSeconds = harness.clock;
        // The teardown registers the punch take on the lifecycle only while a
        // take is actually open and owns the root (#5517).
        activeRecordingRefState.current = ['punch-take'];

        stopPlayheadScheduler();

        // The committed audible pair, not the parked store, supplies the manual teardown boundary.
        expect(harness.stop_recording).toHaveBeenCalledWith(1.5, {
            contextSeconds: 0,
            rolling: true,
            punchOutBeat: null,
            beatAtContextSeconds: expect.any(Function),
        });

        // A following user-facing stop waits on the lifecycle. While the
        // teardown's commit is held that wait must stay pending, or the stop
        // resolves early and the next Undo consumes the previous history entry
        // (#4439).
        let settled = false;
        const waiting = recordingLifecycle.waitForCommits().then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);

        release_commit!();
        await waiting;
        expect(settled).toBe(true);
        activeRecordingRefState.current = [];
    });
});

describe('playhead scheduler tick', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        harness.clock = 0;
        playheadPositionRef.current = 0;
        harness.tempo_map_store.value = { changes: [] };
        harness.transport_store.value = { ...playingTransport };
        harness.track_store.value = { tracks: [] };
        disposePlayheadScheduler();
    });

    afterEach(() => {
        disposePlayheadScheduler();
    });

    it('keeps the playhead on the audio clock across a main-thread stall', async () => {
        startPlayheadScheduler();

        // Normal small tick: 0.05 s at 120bpm (2 beats/s) advances 0.1 beats.
        harness.clock = 0.05;
        await fireTick();
        expect(playheadPositionRef.current).toBeCloseTo(0.1, 6);

        // No tick runs for 5 s while the context keeps rendering (a suspended
        // context would not advance `currentTime`): the audio already scheduled
        // played on, so the playhead is the audio clock's 10 beats later.
        harness.clock = 5.05;
        await fireTick();
        expect(playheadPositionRef.current).toBeCloseTo(10.1, 6);
    });

    it('invalidates scheduled clips when the tempo map changes mid-playback (regression: §B fix 4)', async () => {
        startPlayheadScheduler();

        // First steady tick — no change, so no invalidation teardown.
        harness.clock = 0.05;
        await fireTick();
        const stopCallsBefore = vi.mocked(stopAllScheduled).mock.calls.length;

        // A mid-playback tempo edit replaces the changes array reference.
        harness.tempo_map_store.value = { changes: [{ id: 't1', beat: 0, tempo: 90, curve: 'instant' }] };
        harness.clock = 0.1;
        await fireTick();

        // The tempo-map change must trigger the same teardown the loop-wrap uses
        // (stopAllScheduled) so clips re-schedule at the new rate.
        expect(vi.mocked(stopAllScheduled).mock.calls.length).toBeGreaterThan(stopCallsBefore);
    });

    it('invalidates scheduled clips when the loop region changes mid-playback (regression: §B fix 4)', async () => {
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();
        const stopCallsBefore = vi.mocked(stopAllScheduled).mock.calls.length;

        // Move the loop region without wrapping.
        harness.transport_store.value = { ...playingTransport, loopStart: 2, loopEnd: 6 };
        harness.clock = 0.1;
        await fireTick();

        expect(vi.mocked(stopAllScheduled).mock.calls.length).toBeGreaterThan(stopCallsBefore);
    });

    // audit MD-5 — MIDI notes have no dedup Set; they are gated by the
    // monotonic high-water mark, which the invalidation above does not move.
    // Notes already emitted into the look-ahead are silenced by allNotesOff and
    // then blocked from re-emission, so an edit drops a whole window of them.
    it('re-opens the MIDI window a tempo edit just cut so notes in it sound again at the new rate', async () => {
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();
        // At 120bpm the first tick scheduled MIDI up to beat 0.3 and moved the
        // high-water mark there; a note at 0.2 is inside that emitted window.
        const positionAtEdit = playheadPositionRef.current;
        const noteInCutWindow = 0.2;
        expect(noteInCutWindow).toBeGreaterThan(positionAtEdit);

        harness.tempo_map_store.value = { changes: [{ id: 't1', beat: 0, tempo: 90, curve: 'instant' }] };
        harness.clock = 0.1;
        await fireTick();

        const [fromBeat, toBeat] = vi.mocked(scheduleMidiNotes).mock.calls.at(-1) ?? [];
        // The real re-emission gate in scheduleMidiNotes:
        // `startBeat < fromBeat || startBeat >= toBeat`, where `fromBeat` is the
        // high-water mark the transport rewound for this re-emit. Assert the
        // strict inequality, deliberately stronger than the gate: the rewind has
        // to land strictly below the cut note, not merely at it, or an epsilon
        // that shrinks to zero would leave the boundary note on the gate's edge.
        expect(noteInCutWindow).toBeGreaterThan(fromBeat as number);
        expect(noteInCutWindow).toBeLessThan(toBeat as number);
    });

    it('re-opens the MIDI window on a loop-region edit as well', async () => {
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();
        const noteInCutWindow = 0.2;

        harness.transport_store.value = { ...playingTransport, loopStart: 2, loopEnd: 6 };
        harness.clock = 0.1;
        await fireTick();

        const [fromBeat, toBeat] = vi.mocked(scheduleMidiNotes).mock.calls.at(-1) ?? [];
        // Strict, as above: the rewound high-water mark must sit below the note.
        expect(noteInCutWindow).toBeGreaterThan(fromBeat as number);
        expect(noteInCutWindow).toBeLessThan(toBeat as number);
    });

    it('keeps the MIDI high-water mark monotonic across steady ticks so notes are not re-emitted twice', async () => {
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();
        harness.clock = 0.1;
        await fireTick();
        const [afterSecond] = vi.mocked(scheduleMidiNotes).mock.calls.at(-1) ?? [];
        harness.clock = 0.15;
        await fireTick();
        const [afterThird] = vi.mocked(scheduleMidiNotes).mock.calls.at(-1) ?? [];

        expect(afterThird as number).toBeGreaterThan(afterSecond as number);
    });

    it('does not invalidate when neither tempo map nor loop region changes', async () => {
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();
        const stopCallsBefore = vi.mocked(stopAllScheduled).mock.calls.length;

        harness.clock = 0.1;
        await fireTick();
        harness.clock = 0.15;
        await fireTick();

        expect(vi.mocked(stopAllScheduled).mock.calls.length).toBe(stopCallsBefore);
    });

    // #4684: applyModulationToEngine's clip gate and curve read must agree
    // with applyAutomation's own compensated device-family clock, which
    // the scheduler hands over as the real (unmocked) deviceReadBeatByTrack
    // singleton applyAutomation writes into — asserted by identity, since a
    // fresh Map with the same current contents would prove nothing about the
    // hand-off wiring itself.
    it('hands applyModulationToEngine the same deviceReadBeatByTrack map applyAutomation writes into', async () => {
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();

        expect(vi.mocked(applyModulationToEngine).mock.calls.at(-1)?.[3]?.deviceReadBeats).toBe(deviceReadBeatByTrack);
    });

    it('advances a semantic discontinuity epoch on a real scheduler loop wrap', async () => {
        harness.transport_store.value = {
            ...playingTransport,
            isLooping: true,
            loopStart: 0,
            loopEnd: 0.15,
        };
        startPlayheadScheduler();

        harness.clock = 0.05;
        await fireTick();
        const beforeWrap = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];
        const beforeWrapEpoch = beforeWrap?.discontinuityEpoch;

        harness.clock = 0.1;
        await fireTick();
        const afterWrap = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];

        expect(beforeWrapEpoch).toEqual(expect.any(Number));
        expect(afterWrap?.discontinuityEpoch).toBeGreaterThan(beforeWrapEpoch ?? 0);
        expect(afterWrap?.generation).toBe(beforeWrap?.generation);
        expect(panicYeastRuntime).toHaveBeenCalledTimes(1);
        expect(vi.mocked(panicYeastRuntime).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(scheduleMidiNotes).mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY
        );
    });

    it('advances a semantic discontinuity epoch on a real scheduler follow-action jump', async () => {
        startPlayheadScheduler();
        harness.clock = 0.05;
        await fireTick();
        const beforeJump = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];
        const beforeJumpEpoch = beforeJump?.discontinuityEpoch;

        vi.mocked(evaluateFollowActions).mockReturnValueOnce({ jumpToPosition: 8, shouldStop: false });
        harness.clock = 0.1;
        await fireTick();
        const afterJump = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];

        expect(afterJump?.discontinuityEpoch).toBeGreaterThan(beforeJumpEpoch ?? 0);
        expect(afterJump?.generation).toBe(beforeJump?.generation);
        expect(panicYeastRuntime).toHaveBeenCalledTimes(1);
        expect(vi.mocked(panicYeastRuntime).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(scheduleMidiNotes).mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY
        );
    });

    // The scheduled seam hands the pass over one look-ahead early, so the wrap's
    // epoch advance and rack panic land on the seam tick — and the pending
    // window's following ticks must not add a second one. A region shorter than
    // the look-ahead cannot be served by the seam at all (its horizon re-crosses
    // every tick) and is pinned to one discontinuity per wrap by the late-wrap
    // case above; this case pins the seam path itself on a region longer than
    // the look-ahead.
    it('advances the discontinuity epoch exactly once on a scheduled-seam wrap', async () => {
        harness.transport_store.value = {
            ...playingTransport,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        };
        startPlayheadScheduler();

        // 8 beats on the flat 120 BPM map is 4 s, and the look-ahead first
        // reaches the boundary at 3.9 s. Ticks of 0.05 s: the accumulated
        // position drops when the seam tick wraps the scheduling window.
        let beforeEpoch: number | undefined;
        let beforeGeneration: number | undefined;
        let ticks = 0;
        let wraps = 0;
        let previousPosition = schedulerSession.accumulatedPosition;
        while (wraps < 1 && ticks < 200) {
            ticks++;
            harness.clock = 0.05 * ticks;
            await fireTick();
            if (ticks === 70) {
                const beforeSeam = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];
                beforeEpoch = beforeSeam?.discontinuityEpoch;
                // `generation` is a plain property on the cancellation, safe to
                // read after later ticks; the epoch getter is live and is not.
                beforeGeneration = beforeSeam?.generation;
            }
            if (schedulerSession.accumulatedPosition < previousPosition) {
                wraps++;
            }
            previousPosition = schedulerSession.accumulatedPosition;
        }
        expect(wraps).toBe(1);

        // One tick into the pending window — before the seam instant arrives —
        // so the assertions cover the whole handover, not just the seam tick.
        harness.clock = 0.05 * (ticks + 1);
        await fireTick();

        expect(beforeEpoch).toEqual(expect.any(Number));
        expect(schedulerSession.discontinuityEpoch).toBeGreaterThan(beforeEpoch ?? 0);
        expect(schedulerSession.generation).toBe(beforeGeneration);
        expect(panicYeastRuntime).toHaveBeenCalledTimes(1);
        expect(vi.mocked(panicYeastRuntime).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(scheduleMidiNotes).mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY
        );
    });

    it('reuses the worker on restart and rejects a valid tick from the retired generation', async () => {
        startPlayheadScheduler();
        const worker = lastWorker();
        expect(worker.postMessage).toHaveBeenLastCalledWith({
            type: 'start',
            interval: 10,
            generation: schedulerSession.generation,
        });
        harness.clock = 0.05;
        await fireTick();
        const oldTick = schedulerTick(worker);
        expect(playheadPositionRef.current).toBeCloseTo(0.1);
        const beforeRestart = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];
        const beforeRestartEpoch = beforeRestart?.discontinuityEpoch;
        const beforeRestartGeneration = beforeRestart?.generation;

        startPlayheadScheduler();
        expect(harness.workers).toHaveLength(1);
        expect(schedulerSession.worker).toBe(worker);
        expect(worker.postMessage).toHaveBeenLastCalledWith({
            type: 'start',
            interval: 10,
            generation: schedulerSession.generation,
        });
        const calls = vi.mocked(scheduleMidiNotes).mock.calls.length;
        const position = playheadPositionRef.current;
        if (!worker.onmessage) {
            throw new Error('Restarted worker has no message handler');
        }
        harness.clock = 0.1;
        worker.onmessage(oldTick);
        expect(vi.mocked(scheduleMidiNotes)).toHaveBeenCalledTimes(calls);
        expect(playheadPositionRef.current).toBe(position);

        await fireTick();
        const afterRestart = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7];
        expect(vi.mocked(scheduleMidiNotes).mock.calls.length).toBeGreaterThan(calls);
        expect(playheadPositionRef.current).toBeGreaterThan(position);
        expect(afterRestart?.discontinuityEpoch).toBeGreaterThan(beforeRestartEpoch ?? 0);
        expect(afterRestart?.generation).toBeGreaterThan(beforeRestartGeneration ?? 0);
    });

    it('keeps a successor tick latched when a retired in-flight tick settles', async () => {
        const oldTick = Promise.withResolvers<void>();
        const currentTick = Promise.withResolvers<void>();
        vi.mocked(scheduleMidiNotes).mockReturnValueOnce(oldTick.promise).mockReturnValueOnce(currentTick.promise);
        startPlayheadScheduler();
        const worker = lastWorker();
        harness.clock = 0.05;
        emitSchedulerTick(worker);
        expect(scheduleMidiNotes).toHaveBeenCalledTimes(1);
        startPlayheadScheduler();
        harness.clock = 0.1;
        emitSchedulerTick(worker);
        expect(scheduleMidiNotes).toHaveBeenCalledTimes(2);
        expect(schedulerSession.tickInFlight).toBe(true);
        const position = playheadPositionRef.current;
        const audioCalls = vi.mocked(scheduleAudioClips).mock.calls.length;
        oldTick.resolve();
        await setImmediate();
        expect(schedulerSession.tickInFlight).toBe(true);
        expect(scheduleAudioClips).toHaveBeenCalledTimes(audioCalls);
        harness.clock = 0.15;
        emitSchedulerTick(worker);
        expect(scheduleMidiNotes).toHaveBeenCalledTimes(2);
        expect(playheadPositionRef.current).toBe(position);
        currentTick.resolve();
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        await fireTick();
        expect(scheduleMidiNotes).toHaveBeenCalledTimes(3);
        expect(playheadPositionRef.current).toBeGreaterThan(position);
    });

    it('should cache punch-in audio completion through the AudioEngine use case and commit the recording clip', async () => {
        const random_uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
        const recording_clip = {
            id: 'rec-clip-1',
            trackId: 'track-audio-1',
            name: 'Recording 1',
            startBeat: 0,
            endBeat: 0,
            type: 'audio' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        harness.track_store.value = {
            tracks: [{ id: 'track-audio-1', kind: 'audio', armed: true, clips: [] }],
        };
        harness.transport_store.value = {
            ...playingTransport,
            punchInEnabled: true,
            punchInBeat: 0.05,
            punchOutBeat: 4,
        };
        harness.start_recording.mockReturnValue([recording_clip]);

        try {
            startPlayheadScheduler();

            harness.clock = 0.05;
            await fireTick();

            expect(harness.start_audio_recording).toHaveBeenCalledWith(
                'track-audio-1',
                expect.any(Function),
                undefined,
                expect.any(Function)
            );

            const admitCaptureReader = harness.start_audio_recording.mock.calls[0]![3];
            if (!admitCaptureReader) {
                throw new Error('Punch recording did not request its capture reader');
            }
            const buffer = create_test_audio_buffer();
            admitCaptureReader(() => ({
                status: 'captured',
                contextSeconds: 0.05,
                capturedThroughContextSeconds: (2400 + buffer.length) / 48000,
            }));
            const complete_recording = harness.start_audio_recording.mock.calls[0]![1];
            complete_recording({ kind: 'completed', buffer, sampleZeroContextFrame: 2400, sampleRate: 48000 });

            expect(harness.cache_audio_buffer).toHaveBeenCalledWith({
                buffer,
                bufferId: 'rec-00000000-0000-4000-8000-000000000001',
            });
            expect(harness.update_clip).not.toHaveBeenCalled();
            expect(harness.commit_recording).toHaveBeenCalledWith(
                {
                    ...recording_clip,
                    audioBufferId: 'rec-00000000-0000-4000-8000-000000000001',
                },
                {
                    provisionalStartBeat: 0,
                    sourceContextOriginSeconds: 0.05,
                    mediaOriginSeconds: 0.05,
                    sourceDurationSeconds: 1,
                },
                { shouldExecute: expect.any(Function) }
            );
            expect(harness.commit_recording.mock.calls[0]?.[2]?.shouldExecute?.()).toBe(true);
        } finally {
            random_uuid.mockRestore();
        }
    });

    it('logs when punch-in audio recording fails to start', async () => {
        const recordingError = new Error('microphone unavailable');
        harness.track_store.value = {
            tracks: [{ id: 'track-audio-1', kind: 'audio', armed: true, clips: [] }],
        };
        harness.transport_store.value = {
            ...playingTransport,
            punchInEnabled: true,
            punchInBeat: 0.05,
            punchOutBeat: 4,
        };
        harness.start_recording.mockReturnValue([]);
        harness.start_audio_recording.mockRejectedValueOnce(recordingError);

        startPlayheadScheduler();
        harness.clock = 0.05;
        await fireTick();

        expect(harness.start_audio_recording).toHaveBeenCalledWith(
            'track-audio-1',
            expect.any(Function),
            undefined,
            expect.any(Function)
        );

        // The `.catch` on startAudioRecording must surface the rejection as an
        // Error whose message names the punch-in path and whose cause is the
        // original rejection.
        await vi.waitFor(() =>
            expect(harness.logger.error).toHaveBeenCalledWith(expect.objectContaining({ cause: recordingError }))
        );
        const loggedError = harness.logger.error.mock.calls
            .map((call): unknown => call[0])
            .find((arg): arg is Error => arg instanceof Error && arg.cause === recordingError);
        if (!(loggedError instanceof Error)) {
            throw new TypeError('Expected the punch-in failure to be logged as an Error');
        }
        expect(loggedError.message).toBe('Punch-in audio recording failed to start');
        expect(loggedError.cause).toBe(recordingError);
    });

    it.each([
        ['stop', stopPlayheadScheduler, 0],
        ['dispose', disposePlayheadScheduler, 1],
    ] as const)(
        '%s retires the captured worker and a fresh worker advances after restart',
        async (_label, teardown, expectedDisposals) => {
            startPlayheadScheduler();
            const worker = lastWorker();
            const handler = worker.onmessage;
            if (!handler) {
                throw new Error('Worker has no message handler');
            }
            harness.clock = 0.05;
            await fireTick();
            const oldTick = schedulerTick(worker);
            const beforeEpoch = vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7]?.discontinuityEpoch;
            const disposalCalls = vi.mocked(disposeAudioClipScheduling).mock.calls.length;
            teardown();
            expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'stop' });
            expect(worker.terminate).toHaveBeenCalledOnce();
            expect(schedulerSession.worker).toBeNull();
            expect(disposeAudioClipScheduling).toHaveBeenCalledTimes(disposalCalls + expectedDisposals);
            const calls = vi.mocked(scheduleMidiNotes).mock.calls.length;
            const position = playheadPositionRef.current;
            harness.clock = 0.1;
            handler(oldTick);
            expect(scheduleMidiNotes).toHaveBeenCalledTimes(calls);
            expect(playheadPositionRef.current).toBe(position);
            startPlayheadScheduler();
            expect(harness.workers).toHaveLength(2);
            expect(schedulerSession.worker).not.toBe(worker);
            harness.clock = 0.25;
            await fireTick();
            expect(vi.mocked(scheduleMidiNotes).mock.calls.length).toBeGreaterThan(calls);
            expect(playheadPositionRef.current).toBeGreaterThan(position);
            expect(vi.mocked(scheduleMidiNotes).mock.calls.at(-1)?.[7]?.discontinuityEpoch).toBeGreaterThan(
                beforeEpoch ?? 0
            );
        }
    );

    // audit row 1 — `tick` is async and awaits scheduleMidiNotes (the Yeast
    // Worker round-trip). If that await outruns the scheduler interval, the next
    // worker message must NOT start a second tick body while the first is still
    // suspended — both would mutate the shared session mutables (accumulatedPosition,
    // lastScheduledBeat, the dedup Sets, playheadPositionRef) concurrently.
    it('does not start a second overlapping tick while a prior tick is awaiting (audit row 1)', async () => {
        // Hold scheduleMidiNotes suspended on a promise we resolve by hand, so the
        // first tick is in-flight across the second worker message.
        let releaseMidi: (() => void) | null = null;
        const midiPending = new Promise<void>((resolve) => {
            releaseMidi = () => resolve();
        });
        vi.mocked(scheduleMidiNotes).mockReturnValueOnce(midiPending);

        startPlayheadScheduler();
        const worker = harness.workers[harness.workers.length - 1]!;

        // Fire tick #1. It advances to the `await scheduleMidiNotes` and suspends.
        harness.clock = 0.05;
        emitSchedulerTick(worker);
        await vi.waitFor(
            () => {
                expect(schedulerSession.tickInFlight).toBe(true);
                expect(vi.mocked(scheduleMidiNotes)).toHaveBeenCalledTimes(1);
            },
            { interval: 1 }
        );

        const positionAfterFirst = playheadPositionRef.current;
        const midiCallsAfterFirst = vi.mocked(scheduleMidiNotes).mock.calls.length;
        const transportSyncsAfterFirst = harness.setTransportInfo.mock.calls.length;
        expect(midiCallsAfterFirst).toBe(1);

        // Fire tick #2 while #1 is still suspended on its await. The guard must make
        // it a no-op: no second scheduleMidiNotes call, no extra playhead advance,
        // no extra transport sync.
        harness.clock = 0.1;
        emitSchedulerTick(worker);
        expect(schedulerSession.tickInFlight).toBe(true);

        expect(vi.mocked(scheduleMidiNotes).mock.calls.length).toBe(midiCallsAfterFirst);
        expect(playheadPositionRef.current).toBe(positionAfterFirst);
        expect(harness.setTransportInfo.mock.calls.length).toBe(transportSyncsAfterFirst);

        // Release tick #1. A subsequent tick may run normally again.
        releaseMidi!();
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false), { interval: 1 });

        harness.clock = 0.15;
        await fireTick();
        await vi.waitFor(
            () => expect(vi.mocked(scheduleMidiNotes).mock.calls.length).toBeGreaterThan(midiCallsAfterFirst),
            { interval: 1 }
        );
    });

    it('contains a rejected Yeast scheduling tick and allows the next tick to run', async () => {
        const schedulingError = new Error('Yeast scheduling failed');
        vi.mocked(scheduleMidiNotes).mockRejectedValueOnce(schedulingError);

        startPlayheadScheduler();
        harness.clock = 0.05;
        await fireTick();

        await vi.waitFor(() =>
            expect(harness.logger.error).toHaveBeenCalledWith(expect.objectContaining({ cause: schedulingError }))
        );
        expect(scheduleMidiNotes).toHaveBeenCalledOnce();

        harness.clock = 0.1;
        await fireTick();
        expect(scheduleMidiNotes).toHaveBeenCalledTimes(2);
    });

    it('finalizes the recording before awaiting punch-out recorder teardown, so the capture terminal commits the final span', async () => {
        const order: string[] = [];
        let finishRecordingStop: (() => void) | undefined;
        const recordingFlush = new Promise<void>((resolve) => {
            finishRecordingStop = resolve;
        });
        harness.stop_audio_recording.mockReturnValueOnce(recordingFlush);
        let publishedFrames = 0;
        harness.start_audio_recording.mockImplementationOnce(async (_trackId, _terminal, _input, admit) => {
            admit?.(() => ({
                status: 'captured',
                contextSeconds: 0.05,
                capturedThroughContextSeconds: (2400 + publishedFrames) / 48000,
            }));
            return true;
        });
        harness.stop_recording.mockImplementationOnce(() => {
            order.push('stopRecording');
            return Promise.resolve();
        });
        harness.track_store.value = {
            tracks: [{ id: 'track-audio-1', kind: 'audio', armed: true, clips: [] }],
        };
        harness.transport_store.value = {
            ...playingTransport,
            punchInEnabled: true,
            punchInBeat: 0.05,
            punchOutBeat: 0.15,
        };

        startPlayheadScheduler();
        harness.clock = 0.05;
        await fireTick();

        const currentTransport = harness.transport_store.value;
        if (!currentTransport) {
            throw new Error('Expected transport state to be initialized');
        }
        harness.transport_store.value = {
            ...currentTransport,
            isRecording: true,
            punchOutBeat: 4,
        };
        // The recorder has published 2400 frames since sample zero0.05: frontier0.1, beyond original out0.075.
        publishedFrames = 2400;
        harness.clock = 0.1;
        emitSchedulerTick(harness.workers[harness.workers.length - 1]!);
        await vi.waitFor(() => expect(order).toEqual(['stopRecording']));

        // The finalizer runs while the recorder teardown is still pending: the
        // flush invokes the capture terminal that commits the take, and that
        // commit must observe the punch-out span rather than the anchor.
        expect(order).toEqual(['stopRecording']);
        expect(harness.stop_audio_recording).toHaveBeenCalledOnce();
        const finish = finishRecordingStop;
        if (!finish) {
            throw new Error('Expected punch-out recorder teardown to be pending');
        }
        finish();
        await vi.waitFor(() => expect(schedulerSession.punchRecordingActive).toBe(false));
        expect(order).toEqual(['stopRecording']);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
    });

    it('reports a recorder rejection during scheduler teardown without leaving the session active', async () => {
        const recordingError = new Error('scheduler recorder stop failed');
        harness.track_store.value = {
            tracks: [{ id: 'track-audio-1', kind: 'audio', armed: true, clips: [] }],
        };
        harness.transport_store.value = {
            ...playingTransport,
            punchInEnabled: true,
            punchInBeat: 0.05,
            punchOutBeat: 4,
        };

        startPlayheadScheduler();
        harness.clock = 0.05;
        await fireTick();
        harness.stop_audio_recording.mockRejectedValueOnce(recordingError);

        stopPlayheadScheduler();

        await vi.waitFor(() =>
            expect(harness.logger.error).toHaveBeenCalledWith(expect.objectContaining({ cause: recordingError }))
        );
        expect(harness.stop_recording).toHaveBeenCalledOnce();
    });

    it.each(['pause', 'stop', 'seek'])(
        'does not schedule post-await work after the %s teardown invalidates the tick',
        async () => {
            let releaseMidi: (() => void) | null = null;
            const midiPending = new Promise<void>((resolve) => {
                releaseMidi = resolve;
            });
            vi.mocked(scheduleMidiNotes).mockReturnValueOnce(midiPending);

            startPlayheadScheduler();
            const worker = harness.workers[harness.workers.length - 1]!;
            harness.clock = 0.05;
            emitSchedulerTick(worker);
            await Promise.resolve();
            await Promise.resolve();
            expect(schedulerSession.tickInFlight).toBe(true);
            expect(vi.mocked(scheduleMidiNotes)).toHaveBeenCalledOnce();

            stopPlayheadScheduler();
            releaseMidi!();
            // Teardown clears tickInFlight, so drain the macrotask queue: the
            // resolved MIDI continuation and every deeper await run before this returns.
            await setImmediate();

            expect(vi.mocked(scheduleAudioClips)).not.toHaveBeenCalled();
            expect(vi.mocked(applyVcaGains)).not.toHaveBeenCalled();
            expect(vi.mocked(applyAutomation)).not.toHaveBeenCalled();
            expect(vi.mocked(scheduleAdjustmentLayers)).not.toHaveBeenCalled();
        }
    );
});

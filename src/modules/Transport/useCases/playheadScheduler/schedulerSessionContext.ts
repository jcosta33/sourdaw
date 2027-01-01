import type { trackStore } from '#/modules/Arrangement/stores';
import type { createNativeRecordingCaptureClock } from '#/modules/AudioEngine/useCases';
import type { TransportState } from '../../models/TransportState';
import type { TempoChange } from '../../stores/tempoMapStore';
import type { SchedulerCancellation } from '../scheduling/schedulerCancellation';
import type { createLoopAudioSchedule } from './createLoopAudioSchedule';
import type { createNativeRecordingPassClock } from './createNativeRecordingPassClock';
import type { PreparedInitialBrowserPlayback } from './prepareInitialBrowserPlayback';

export type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

export type SchedulerCaptureRead = ReturnType<ReturnType<typeof createNativeRecordingCaptureClock>['read']>;

export type SchedulerPreparedMidi = Awaited<ReturnType<PreparedInitialBrowserPlayback['prepareMidiWindows']>>;

export type SchedulerLoopAudioSchedule = ReturnType<typeof createLoopAudioSchedule>;

export type SchedulerRecordingCaptureClock = ReturnType<typeof createNativeRecordingPassClock>;

export type SchedulerPendingSeam = NonNullable<typeof import('./schedulerSession').schedulerSession.pendingSeam>;

export type SchedulerSoundedMidiSeam = {
    seamAudioTime: number;
    startBeat: number;
    endBeat: number;
    nextPassStartBeat: number;
    passIndex: number;
};

export type SchedulerRecordingBoundary = {
    endBeat: number;
    nextPassStartBeat: number;
};

/**
 * #4656 — one loop seam, detected while the look-ahead horizon crosses loopEnd
 * and scheduled ahead of the audio clock instead of after the playhead has
 * passed it. The tick emits two windows: the dying pass's remainder (clipped
 * at the loop end) and the incoming pass's opening window at audio times
 * continuing from the seam instant, so the loop-start downbeat is requested
 * before it is due and nothing past loopEnd is ever scheduled while looping.
 */
export type LoopSeamEmission = {
    /** The audio-clock instant both passes pivot on. */
    seamAudioTime: number;
    /** The dying pass's position at `now`; emits its remaining window. */
    passPosition: number;
    /** The dying pass's scheduling high-water mark; its window opens there. */
    passHighWater: number;
    /** Half-open end of the dying pass's window, at the loop end. */
    passUpTo: number;
    /** Half-open end of the incoming pass's window, on its own beats. */
    wrappedUpTo: number;
    /**
     * The dying pass is the one a late wrap opened at `loopStart` this tick:
     * its window is a relocation and its punch scan opens at `loopStart`.
     */
    afterLateWrap: boolean;
};

/** Live state held across the ticks of one scheduler generation. */
export type SchedulerRuntime = {
    schedulerGeneration: number;
    cancellation: SchedulerCancellation;
    ctx: AudioContext;
    loopAudioSchedule: SchedulerLoopAudioSchedule;
    captureClock: SchedulerRecordingCaptureClock;
    readCapture: () => SchedulerCaptureRead;
    initialEmissionPending: boolean;
    preparedMidi: SchedulerPreparedMidi;
    initialSchedulingAnchor: number | undefined;
    previousTempo: number;
    previousFrozenMidiOwners: Map<string, string>;
    grainMs: number;
    lastTickSettledAtMs: number;
    lastTickOverran: boolean;
    preparedInitial: PreparedInitialBrowserPlayback | undefined;
    onRoll: ((contextSeconds: number, beat: number) => void) | undefined;
    tick: (initial?: boolean) => Promise<void>;
    startWorker: () => void;
};

/**
 * One tick's planned decisions, carried from the tick planner to the emission
 * owners. The planner writes it; emission reads it and may advance `now` when
 * the initial emission anchors after microphone admission.
 */
export type SchedulerTickContext = {
    schedulerGeneration: number;
    initial: boolean;
    current: TransportState;
    now: number;
    nativeCaptureBeat: number | null;
    captureRead: SchedulerCaptureRead;
    browserCapture: boolean;
    changes: readonly TempoChange[];
    liveChanges: TempoChange[] | null;
    currentTempo: number;
    newPosition: number;
    tickStartPosition: number;
    dyingTickStartPosition: number;
    lookAheadBeats: number;
    seam: LoopSeamEmission | null;
    publishedBeat: number;
    lateWrap: boolean;
    lateWrapSeamAudioTime: number | null;
    lateWrapSeams: number;
    lateWrapPassSeconds: number;
    editPassEndBeat: number | undefined;
    capturedEditBoundary: SchedulerRecordingBoundary | null;
    capturedJumpBoundary: SchedulerRecordingBoundary | null;
    jumpToPosition: number | null;
    reemitAfterEdit: boolean;
    skipsStalledSpan: boolean;
    unfrozeMidiMedia: boolean;
    changedMidiMediaTrackIds: Set<string>;
    rackDiscontinuity: boolean;
    supersededSoundedSeams: number;
    jumpClosedRecordingPasses: number;
    openedRecording: boolean;
    soundedMidiSeams: SchedulerSoundedMidiSeam[];
    completedAudioSeamsBeforeJump: SchedulerPendingSeam[];
    completedSeam: SchedulerPendingSeam | null;
    completedPendingSeam: boolean;
    completedPendingSeamEntry: SchedulerPendingSeam | null;
};

export type SchedulerTickPlanningState = SchedulerTickContext & {
    priorTempo: number;
    priorChanges: readonly TempoChange[];
    previousTickTime: number;
    deltaSec: number;
    soundedSeam: SchedulerPendingSeam | null;
    tempoMapChanged: boolean;
    loopChanged: boolean;
    baseTempoChanged: boolean;
    loopSignature: string;
    lateWrapReenteredRegion: boolean;
    soundedSeamBeat: number | null;
    loopEditRetiredSeam: boolean;
    priorPendingSeam: SchedulerPendingSeam | null;
    tracks: SchedulerTrack[];
};

export type SchedulerRecordingOutcome = {
    recordingAdmissions: Promise<unknown>[];
    initialRecordingAnchors: Array<{ contextSeconds: number; songSeconds: number }>;
    openedRecording: boolean;
};

export type SchedulerMidiEmissionWatch = {
    observe(emission: Promise<void>): void;
    settle(): Promise<void>;
};

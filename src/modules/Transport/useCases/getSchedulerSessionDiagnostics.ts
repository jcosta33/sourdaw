import { schedulerSession } from './playheadScheduler/schedulerSession';

export type SchedulerSessionPendingSeamSnapshot = {
    readonly seamAudioTime: number;
    readonly destinationBeat: number;
    readonly endBeat: number;
    readonly destinationSongSeconds?: number;
    readonly anchorAudioTime: number;
    readonly anchorPosition: number;
};

export type SchedulerSessionDiagnostics = {
    readonly generation: number;
    readonly discontinuityEpoch: number;
    readonly workerPresent: boolean;
    readonly tickInFlight: boolean;
    readonly lastTickTime: number;
    readonly accumulatedPosition: number;
    readonly lastScheduledBeat: number;
    readonly punchRecordingActive: boolean;
    readonly pendingSeam: SchedulerSessionPendingSeamSnapshot | null;
    readonly lastLoopSignature: string;
    readonly activeAudioSources: number;
};

function snapshotPendingSeam(
    pendingSeam: typeof schedulerSession.pendingSeam
): SchedulerSessionPendingSeamSnapshot | null {
    if (pendingSeam === null) {
        return null;
    }
    const snapshot: {
        seamAudioTime: number;
        destinationBeat: number;
        endBeat: number;
        destinationSongSeconds?: number;
        anchorAudioTime: number;
        anchorPosition: number;
    } = {
        seamAudioTime: pendingSeam.seamAudioTime,
        destinationBeat: pendingSeam.destinationBeat,
        endBeat: pendingSeam.endBeat,
        anchorAudioTime: pendingSeam.anchorAudioTime,
        anchorPosition: pendingSeam.anchorPosition,
    };
    if (pendingSeam.destinationSongSeconds !== undefined) {
        snapshot.destinationSongSeconds = pendingSeam.destinationSongSeconds;
    }
    return snapshot;
}

export function getSchedulerSessionDiagnostics(): SchedulerSessionDiagnostics {
    return {
        generation: schedulerSession.generation,
        discontinuityEpoch: schedulerSession.discontinuityEpoch,
        workerPresent: schedulerSession.worker !== null,
        tickInFlight: schedulerSession.tickInFlight,
        lastTickTime: schedulerSession.lastTickTime,
        accumulatedPosition: schedulerSession.accumulatedPosition,
        lastScheduledBeat: schedulerSession.lastScheduledBeat,
        punchRecordingActive: schedulerSession.punchRecordingActive,
        pendingSeam: snapshotPendingSeam(schedulerSession.pendingSeam),
        lastLoopSignature: schedulerSession.lastLoopSignature,
        activeAudioSources: schedulerSession.activeAudioSources.length,
    };
}

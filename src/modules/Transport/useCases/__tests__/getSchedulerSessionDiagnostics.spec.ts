import { afterEach, describe, expect, it } from 'vitest';

import { getSchedulerSessionDiagnostics } from '../getSchedulerSessionDiagnostics';
import { schedulerSession } from '../playheadScheduler/schedulerSession';

function snapshotSessionFields() {
    return {
        generation: schedulerSession.generation,
        discontinuityEpoch: schedulerSession.discontinuityEpoch,
        worker: schedulerSession.worker,
        tickInFlight: schedulerSession.tickInFlight,
        lastTickTime: schedulerSession.lastTickTime,
        accumulatedPosition: schedulerSession.accumulatedPosition,
        lastScheduledBeat: schedulerSession.lastScheduledBeat,
        punchRecordingActive: schedulerSession.punchRecordingActive,
        pendingSeam: schedulerSession.pendingSeam,
        lastLoopSignature: schedulerSession.lastLoopSignature,
        activeAudioSources: [...schedulerSession.activeAudioSources],
    };
}

describe('getSchedulerSessionDiagnostics', () => {
    const initial = snapshotSessionFields();

    afterEach(() => {
        schedulerSession.generation = initial.generation;
        schedulerSession.discontinuityEpoch = initial.discontinuityEpoch;
        schedulerSession.worker = initial.worker;
        schedulerSession.tickInFlight = initial.tickInFlight;
        schedulerSession.lastTickTime = initial.lastTickTime;
        schedulerSession.accumulatedPosition = initial.accumulatedPosition;
        schedulerSession.lastScheduledBeat = initial.lastScheduledBeat;
        schedulerSession.punchRecordingActive = initial.punchRecordingActive;
        schedulerSession.pendingSeam = initial.pendingSeam;
        schedulerSession.lastLoopSignature = initial.lastLoopSignature;
        schedulerSession.activeAudioSources.length = 0;
        schedulerSession.activeAudioSources.push(...initial.activeAudioSources);
    });

    it('returns the idle/default plain-data snapshot', () => {
        schedulerSession.generation = 0;
        schedulerSession.discontinuityEpoch = 0;
        schedulerSession.worker = null;
        schedulerSession.tickInFlight = false;
        schedulerSession.lastTickTime = 0;
        schedulerSession.accumulatedPosition = 0;
        schedulerSession.lastScheduledBeat = -1;
        schedulerSession.punchRecordingActive = false;
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSignature = '';
        schedulerSession.activeAudioSources.length = 0;

        expect(getSchedulerSessionDiagnostics()).toEqual({
            generation: 0,
            discontinuityEpoch: 0,
            workerPresent: false,
            tickInFlight: false,
            lastTickTime: 0,
            accumulatedPosition: 0,
            lastScheduledBeat: -1,
            punchRecordingActive: false,
            pendingSeam: null,
            lastLoopSignature: '',
            activeAudioSources: 0,
        });
    });

    it('returns discriminating values for all 11 fields and excludes live runtime handles', () => {
        const fakeWorker = { postMessage() {} } as unknown as Worker;
        const fakeSourceA = { stop() {} } as unknown as AudioBufferSourceNode;
        const fakeSourceB = { stop() {} } as unknown as AudioBufferSourceNode;
        const seam = {
            seamAudioTime: 12.5,
            destinationBeat: 4,
            endBeat: 8,
            destinationSongSeconds: 2.25,
            anchorAudioTime: 11.75,
            anchorPosition: 7.5,
        };

        schedulerSession.generation = 7;
        schedulerSession.discontinuityEpoch = 3;
        schedulerSession.worker = fakeWorker;
        schedulerSession.tickInFlight = true;
        schedulerSession.lastTickTime = 123.45;
        schedulerSession.accumulatedPosition = 6.75;
        schedulerSession.lastScheduledBeat = 8.25;
        schedulerSession.punchRecordingActive = true;
        schedulerSession.pendingSeam = seam;
        schedulerSession.lastLoopSignature = 'loop:4-8:120';
        schedulerSession.activeAudioSources.length = 0;
        schedulerSession.activeAudioSources.push(fakeSourceA, fakeSourceB);

        const snapshot = getSchedulerSessionDiagnostics();

        expect(snapshot).toEqual({
            generation: 7,
            discontinuityEpoch: 3,
            workerPresent: true,
            tickInFlight: true,
            lastTickTime: 123.45,
            accumulatedPosition: 6.75,
            lastScheduledBeat: 8.25,
            punchRecordingActive: true,
            pendingSeam: seam,
            lastLoopSignature: 'loop:4-8:120',
            activeAudioSources: 2,
        });
        expect(Object.keys(snapshot).sort()).toEqual([
            'accumulatedPosition',
            'activeAudioSources',
            'discontinuityEpoch',
            'generation',
            'lastLoopSignature',
            'lastScheduledBeat',
            'lastTickTime',
            'pendingSeam',
            'punchRecordingActive',
            'tickInFlight',
            'workerPresent',
        ]);
        expect('worker' in snapshot).toBe(false);
        expect(typeof snapshot.activeAudioSources).toBe('number');
    });

    it('copies pendingSeam so mutating the snapshot does not mutate schedulerSession', () => {
        schedulerSession.pendingSeam = {
            seamAudioTime: 5,
            destinationBeat: 0,
            endBeat: 4,
            destinationSongSeconds: 1.5,
            anchorAudioTime: 4.9,
            anchorPosition: 3.9,
        };

        const snapshot = getSchedulerSessionDiagnostics();
        expect(snapshot.pendingSeam).not.toBeNull();
        expect(snapshot.pendingSeam).not.toBe(schedulerSession.pendingSeam);

        (snapshot.pendingSeam as { destinationBeat: number }).destinationBeat = 999;

        expect(schedulerSession.pendingSeam.destinationBeat).toBe(0);
    });

    it('preserves destinationSongSeconds absence and zero value on pendingSeam snapshots', () => {
        schedulerSession.pendingSeam = {
            seamAudioTime: 6,
            destinationBeat: 0,
            endBeat: 4,
            anchorAudioTime: 5.9,
            anchorPosition: 3.9,
        };
        const omittedSnapshot = getSchedulerSessionDiagnostics();
        expect(omittedSnapshot.pendingSeam).not.toBeNull();
        expect('destinationSongSeconds' in omittedSnapshot.pendingSeam!).toBe(false);

        schedulerSession.pendingSeam = {
            seamAudioTime: 6,
            destinationBeat: 0,
            endBeat: 4,
            destinationSongSeconds: 0,
            anchorAudioTime: 5.9,
            anchorPosition: 3.9,
        };
        const zeroSnapshot = getSchedulerSessionDiagnostics();
        expect(zeroSnapshot.pendingSeam?.destinationSongSeconds).toBe(0);
    });
});

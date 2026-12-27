import { describe, it, expect } from 'vitest';

import { type TempoChange } from '../../../stores/tempoMapStore';
import { evaluateTickFollowActions } from '../evaluateTickFollowActions';

function makeTrack(
    clips: Array<{
        id: string;
        startBeat: number;
        endBeat: number;
        followAction?: 'stop' | 'play_next' | 'play_previous' | 'play_random' | 'play_first' | 'play_last';
        loopEnabled?: boolean;
    }>
) {
    return { clips };
}

describe('evaluateTickFollowActions', () => {
    it('evaluates [previousPosition, nextPosition] directly when no seam is pending', () => {
        const tracks = [makeTrack([{ id: 'c1', startBeat: 0, endBeat: 1, followAction: 'stop' }])];
        const result = evaluateTickFollowActions({
            tracks,
            changes: [],
            baseTempo: 120,
            previousTickTime: 10,
            now: 10.25,
            previousPosition: 0.5,
            nextPosition: 1.0,
            priorPendingSeam: null,
            lateWrap: false,
            loopEnd: 4,
        });
        expect(result).toEqual({ shouldStop: true, jumpToPosition: null });
    });

    it('scans the dying pass advance while now is still before seamAudioTime', () => {
        const tracks = [
            makeTrack([
                { id: 'c1', startBeat: 0, endBeat: 0.09, followAction: 'play_next' },
                { id: 'c2', startBeat: 0.15, endBeat: 0.2 },
            ]),
        ];
        const result = evaluateTickFollowActions({
            tracks,
            changes: [],
            baseTempo: 120,
            previousTickTime: 10.025,
            now: 10.05,
            previousPosition: -0.2,
            nextPosition: -0.15,
            priorPendingSeam: {
                seamAudioTime: 10.125,
                destinationBeat: 0,
                endBeat: 0.25,
                anchorAudioTime: 10,
                anchorPosition: 0,
            },
            lateWrap: false,
            loopEnd: 0.25,
        });
        expect(result).toEqual({ shouldStop: false, jumpToPosition: 0.15 });
    });

    it('prefers a dying-pass tail trigger when crossing seamAudioTime', () => {
        const tracks = [
            makeTrack([
                { id: 'c1', startBeat: 0, endBeat: 0.005, followAction: 'play_next' },
                { id: 'c2', startBeat: 0.15, endBeat: 0.22, followAction: 'stop' },
            ]),
        ];
        const result = evaluateTickFollowActions({
            tracks,
            changes: [],
            baseTempo: 120,
            previousTickTime: 10.1,
            now: 10.13,
            previousPosition: -0.05,
            nextPosition: 0.01,
            priorPendingSeam: {
                seamAudioTime: 10.125,
                destinationBeat: 0,
                endBeat: 0.25,
                anchorAudioTime: 10,
                anchorPosition: 0,
            },
            lateWrap: false,
            loopEnd: 0.25,
        });
        expect(result).toEqual({ shouldStop: true, jumpToPosition: null });
    });

    it('scans the incoming pass from destinationBeat when the dying pass does not trigger', () => {
        const tracks = [makeTrack([{ id: 'c1', startBeat: 0, endBeat: 0.005, followAction: 'stop' }])];
        const result = evaluateTickFollowActions({
            tracks,
            changes: [],
            baseTempo: 120,
            previousTickTime: 10.1,
            now: 10.13,
            previousPosition: -0.05,
            nextPosition: 0.01,
            priorPendingSeam: {
                seamAudioTime: 10.125,
                destinationBeat: 0,
                endBeat: 0.25,
                anchorAudioTime: 10,
                anchorPosition: 0,
            },
            lateWrap: false,
            loopEnd: 0.25,
        });
        expect(result).toEqual({ shouldStop: true, jumpToPosition: null });
    });

    it('ignores clips ending at non-zero loopStart when crossing seamAudioTime', () => {
        const tracks = [
            makeTrack([
                { id: 'before', startBeat: 0, endBeat: 4, followAction: 'stop' },
                { id: 'inside', startBeat: 4, endBeat: 4.25 },
            ]),
        ];
        const result = evaluateTickFollowActions({
            tracks,
            changes: [],
            baseTempo: 120,
            previousTickTime: 10.1,
            now: 10.13,
            previousPosition: 3.95,
            nextPosition: 4.01,
            priorPendingSeam: {
                seamAudioTime: 10.125,
                destinationBeat: 4,
                endBeat: 4.25,
                anchorAudioTime: 10,
                anchorPosition: 4,
            },
            lateWrap: false,
            loopEnd: 4.25,
        });
        expect(result).toEqual({ shouldStop: false, jumpToPosition: null });
    });

    it('scans up to loopEnd on the incoming pass when lateWrap is true', () => {
        const tracks = [makeTrack([{ id: 'c1', startBeat: 0, endBeat: 0.2, followAction: 'stop' }])];
        const result = evaluateTickFollowActions({
            tracks,
            changes: [],
            baseTempo: 120,
            previousTickTime: 10.1,
            now: 10.3,
            previousPosition: -0.05,
            nextPosition: 0.1,
            priorPendingSeam: {
                seamAudioTime: 10.125,
                destinationBeat: 0,
                endBeat: 0.25,
                anchorAudioTime: 10,
                anchorPosition: 0,
            },
            lateWrap: true,
            loopEnd: 0.25,
        });
        expect(result).toEqual({ shouldStop: true, jumpToPosition: null });
    });

    it('uses the tempo map when advancing the dying pass beat', () => {
        const changes: TempoChange[] = [{ id: 'tc1', beat: 0, tempo: 240, curve: 'instant' }];
        const tracks = [makeTrack([{ id: 'c1', startBeat: 0, endBeat: 0.15, followAction: 'stop' }])];
        // At 240 BPM (4 beats/s), 0.025 s advances 0.10 beats: 0.10 -> 0.20 crosses 0.15.
        const result = evaluateTickFollowActions({
            tracks,
            changes,
            baseTempo: 120,
            previousTickTime: 10.025,
            now: 10.05,
            previousPosition: -0.15,
            nextPosition: -0.05,
            priorPendingSeam: {
                seamAudioTime: 10.0625,
                destinationBeat: 0,
                endBeat: 0.25,
                anchorAudioTime: 10,
                anchorPosition: 0,
            },
            lateWrap: false,
            loopEnd: 0.25,
        });
        expect(result).toEqual({ shouldStop: true, jumpToPosition: null });
    });
});

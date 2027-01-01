import { describe, expect, it } from 'vitest';

import { type CommittedLoopSlot, type CommittedLoopStation } from '#/utils/loopStationProjectData';

import { hasCommittedLoopOnNonAudioTrack } from '../hasCommittedLoopOnNonAudioTrack';

function slot(trackId: string): CommittedLoopSlot {
    return {
        id: `loop-${trackId}`,
        trackId,
        row: 0,
        column: 1,
        lengthBeats: 4,
        audioBufferId: `pcm-${trackId}`,
        layers: [
            {
                id: `pcm-${trackId}`,
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
                muted: false,
                volume: 1,
            },
        ],
        volume: 1,
        quantize: false,
        fadeBeats: 0.25,
    };
}

function station(...trackIds: string[]): CommittedLoopStation {
    return { slots: trackIds.map((trackId) => slot(trackId)) };
}

describe('hasCommittedLoopOnNonAudioTrack', () => {
    it('returns false when there are no committed loops', () => {
        const midiTracks = [{ id: 'track-a', kind: 'midi' }];

        expect(hasCommittedLoopOnNonAudioTrack(undefined, [], [])).toBe(false);
        expect(hasCommittedLoopOnNonAudioTrack({ slots: [] }, midiTracks, [])).toBe(false);
    });

    it('allows audio owners and owners absent after a concurrent remote deletion', () => {
        const audioTracks = [{ id: 'track-a', kind: 'audio' }];

        expect(hasCommittedLoopOnNonAudioTrack(station('track-a'), audioTracks, [])).toBe(false);
        expect(hasCommittedLoopOnNonAudioTrack(station('missing-track'), audioTracks, [])).toBe(false);
    });

    it('rejects a present non-audio owner in the active tracks', () => {
        const midiTracks = [{ id: 'track-a', kind: 'midi' }];

        expect(hasCommittedLoopOnNonAudioTrack(station('track-a'), midiTracks, [])).toBe(true);
    });

    it('rejects a present non-audio owner in an inactive arrangement while allowing an inactive audio owner', () => {
        const arrangements = [
            { tracks: { tracks: [{ id: 'inactive-audio', kind: 'audio' }] } },
            { tracks: { tracks: [{ id: 'inactive-midi', kind: 'midi' }] } },
        ];

        expect(hasCommittedLoopOnNonAudioTrack(station('inactive-midi'), [], arrangements)).toBe(true);
        expect(hasCommittedLoopOnNonAudioTrack(station('inactive-audio'), [], arrangements)).toBe(false);
    });
});

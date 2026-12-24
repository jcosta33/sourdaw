import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

function isVcaMidiOutputRefused(trackId: string, destinationTrackId: string | null): boolean {
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return false;
    }
    const source = tracks.find((candidate) => candidate.id === trackId);
    if (source?.kind === 'vca') {
        return true;
    }
    if (destinationTrackId === null) {
        return false;
    }
    return tracks.find((candidate) => candidate.id === destinationTrackId)?.kind === 'vca';
}

export const handleSetMidiOutput = createHandler<'setMidiOutput'>({
    execute: (alpha) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        if (!track || isVcaMidiOutputRefused(alpha.payload.trackId, alpha.payload.destinationTrackId)) {
            return { status: 'no-write' };
        }
        updateTrack(alpha.payload.trackId, (candidate) => ({
            ...candidate,
            midiOutputTrackId: alpha.payload.destinationTrackId,
        }));
        return { status: 'written' };
    },
    describe: (alpha) => {
        const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        if (!track || isVcaMidiOutputRefused(alpha.payload.trackId, alpha.payload.destinationTrackId)) {
            return {
                label: 'Set MIDI Output',
                inverseAction: null,
                redoAction: alpha,
            };
        }
        return {
            label: 'Set MIDI Output',
            inverseAction: {
                type: 'restoreMidiOutput',
                payload: {
                    trackId: track.id,
                    expected: alpha.payload.destinationTrackId,
                    replacement: track.midiOutputTrackId,
                },
            },
            redoAction: {
                type: 'restoreMidiOutput',
                payload: {
                    trackId: track.id,
                    expected: track.midiOutputTrackId,
                    replacement: alpha.payload.destinationTrackId,
                },
            },
        };
    },
    isNoop: (action) =>
        isVcaMidiOutputRefused(action.payload.trackId, action.payload.destinationTrackId) ||
        getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.midiOutputTrackId ===
            action.payload.destinationTrackId,
    undoable: true,
});

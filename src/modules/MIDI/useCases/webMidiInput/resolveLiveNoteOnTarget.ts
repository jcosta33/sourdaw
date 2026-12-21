import { resolveDisabledMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { resolveInstrumentTrack } from './resolveInstrumentTrack';

import type { Track, TrackStoreState } from '#/modules/Arrangement/stores';

export type LiveNoteOnTarget = {
    readonly targetTrack: Track | undefined;
    readonly instrumentTrack: Track | undefined;
    readonly instrumentTrackId: string;
    readonly toasterChildPad: number | null;
};

export function resolveLiveNoteOnTarget(
    trackState: TrackStoreState | null,
    targetTrackId: string
): LiveNoteOnTarget | null {
    const targetTrack = trackState?.tracks.find((track) => track.id === targetTrackId);
    const resolvedInstrument = resolveInstrumentTrack(trackState, targetTrackId);
    if (targetTrack && resolvedInstrument === null) {
        if (!trackState) {
            return null;
        }
        const disabledDestination = resolveDisabledMidiOutputDestinationTrack(trackState.tracks, targetTrack);
        if (!disabledDestination) {
            return null;
        }
        // Keep the route's identity for recording and key-up, but do not name
        // an instrument: the withholding gate keeps this session silent until
        // the destination is enabled again.
        return {
            targetTrack,
            instrumentTrack: undefined,
            instrumentTrackId: disabledDestination.id,
            toasterChildPad: null,
        };
    }
    const instrumentTrack = resolvedInstrument?.instrumentTrack;
    return {
        targetTrack,
        instrumentTrack,
        instrumentTrackId: instrumentTrack?.id ?? targetTrackId,
        toasterChildPad: resolvedInstrument?.toasterChildPad ?? null,
    };
}

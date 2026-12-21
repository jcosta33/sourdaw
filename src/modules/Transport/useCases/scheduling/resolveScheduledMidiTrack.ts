import { findMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { noteStoredControllersTrackMuteWithheld } from '../../services/storedControllerEngagement';

import { frozenBufferIdOf } from './frozenBufferIdOf';
import { keepHeldNoteExpressionOnReceiver } from './keepHeldNoteExpressionOnReceiver';
import { resolvePlaybackReceiverId } from './resolvePlaybackReceiverId';
import { shouldWithholdTrackMidi } from './shouldWithholdTrackMidi';

import type { Device, trackStore } from '#/modules/Arrangement/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

type ScheduledMidiTrack = {
    readonly instrumentTrack: SchedulerTrack;
    readonly yeastDevice: Device | undefined;
    readonly playbackReceiverId: string | undefined;
};

/**
 * Resolve the instrument a track's window schedules on, settle the held-expression and withheld
 * controller state, and report when the window has nothing to schedule. A hook always finishes the
 * track's own lifecycle.
 */
export function resolveScheduledMidiTrack(input: {
    track: SchedulerTrack;
    tracks: readonly SchedulerTrack[];
    busTrackIds: ReadonlySet<string>;
    completeTrack: () => void;
}): ScheduledMidiTrack | null {
    const { track, tracks, busTrackIds, completeTrack } = input;
    const destinationTrack = resolveMidiOutputDestinationTrack(tracks, track);
    if (
        !destinationTrack ||
        destinationTrack.disabled ||
        (track.id !== destinationTrack.id && frozenBufferIdOf(destinationTrack))
    ) {
        keepHeldNoteExpressionOnReceiver(track.id, undefined);
        completeTrack();
        return null;
    }
    const playbackReceiverId = resolvePlaybackReceiverId(destinationTrack.devices);
    keepHeldNoteExpressionOnReceiver(track.id, playbackReceiverId);
    const destinationWithheld = shouldWithholdTrackMidi(destinationTrack, busTrackIds);
    let trackWithheld = destinationWithheld;
    if (track.id !== destinationTrack.id) {
        trackWithheld = track.disabled || track.muted || destinationWithheld;
    }
    if (trackWithheld) {
        noteStoredControllersTrackMuteWithheld(track.id);
        if (track.id !== destinationTrack.id && destinationWithheld) {
            noteStoredControllersTrackMuteWithheld(destinationTrack.id);
        }
        completeTrack();
        return null;
    }
    return {
        instrumentTrack: destinationTrack,
        yeastDevice: findMidiTransformDevice(track.devices) ?? findMidiTransformDevice(destinationTrack.devices),
        playbackReceiverId,
    };
}

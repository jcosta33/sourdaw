import type { Track } from '#/modules/Arrangement/stores';

export function shouldWithholdTrackMidi(track: Track, busTrackIds: ReadonlySet<string>): boolean {
    if (track.disabled) {
        return true;
    }
    return track.muted && !track.sends.some((send) => send.preFader && busTrackIds.has(send.busId));
}

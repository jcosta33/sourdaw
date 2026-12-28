import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { captureGestureClock, transportStore } from '#/modules/Transport/stores';

import { projectEventPosition } from './projectEventPosition';

type CaptureEventBeatInput = { audioTime: number };

/**
 * The beat a live event happened at, projected from its own arrival instant
 * instead of from the moment the handler runs (#4875).
 *
 * `captureGestureBeat` answers where the transport stands *now*; a message the
 * event loop delivered late would record the note — and every note-relative
 * expression offset with it — later than it was played. This capture pairs the
 * sanctioned now-beat with the audio instant it was taken at and integrates
 * backwards through the same tempo map the scheduler advances on, so the beat
 * follows the MIDI EVENT time. There is deliberately no blanket delay
 * subtraction: the travel is the map's own integrated distance over this
 * event's own wait, and a loop seam between the event and now places the event
 * on the dying pass it belonged to.
 *
 * A parked transport answers from the store, the same defined fallback
 * `captureGestureBeat` has; an event stamped at or after the capture instant
 * keeps the now-beat. The now-beat is already folded around the loop on the
 * pass the audio clock is in, with the seams it crossed since the scheduler's
 * last tick reported beside it, so a seam between that tick and the capture,
 * or a main-thread stall that crossed several, names the right pass and
 * dates an event on the incoming pass at its own offset from `loopStart`.
 * Backwards travel is bounded by the roll's ACTUAL
 * traversal — the integrated distance the transport has covered since the
 * rolling epoch (the store position the playing transition wrote) to the
 * cursor, taken around the loop whenever the roll has been wrapping, a loop
 * disabled mid-roll included: the scheduler publishes the
 * wrap count beside the cursor, so a roll that has not wrapped bounds at the
 * direct epoch-to-cursor distance (no seam re-entry exists to charge), and a
 * wrapped roll bounds at the epoch-to-seam span plus every completed pass
 * plus the current line's distance from its loopStart re-entry — a line a
 * loop disabled mid-roll keeps running straight past `loopEnd`, the map
 * continuous across the seam (#4935 review). A stamp older than that traversal
 * predates playback and answers the epoch start instead of beats the
 * transport never traversed (#4668); the same bound holds on earlier passes
 * past any number of wraps, so a looping transport cannot answer a beat the
 * roll never reached (#4875). The same physical event answers the same beat
 * on both sides of the tick that counts a seam, because the folded cursor and
 * its pass are the ones that tick publishes.
 */
export function captureEventPositionAt({ audioTime }: CaptureEventBeatInput): { beat: number; passIndex: number } {
    const transport = transportStore.value;
    if (!transport) {
        return { beat: 0, passIndex: 0 };
    }
    if (!transport.isPlaying) {
        return { beat: transport.playheadPosition, passIndex: 0 };
    }

    const clock = captureGestureClock();
    const now = clock.audioTimeSeconds ?? readAudioEngine().context.currentTime;
    return projectEventPosition(audioTime, clock, now, transport);
}

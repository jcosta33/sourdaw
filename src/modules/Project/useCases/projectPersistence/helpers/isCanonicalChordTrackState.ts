import { isChordTrackState } from '#/modules/MIDI/stores';

export function isCanonicalChordTrackState(value: unknown): boolean {
    if (!isChordTrackState(value)) {
        return false;
    }

    let previousBeat = Number.NEGATIVE_INFINITY;
    for (const event of value.events) {
        if (event.beat < previousBeat) {
            return false;
        }
        previousBeat = event.beat;
    }
    return true;
}

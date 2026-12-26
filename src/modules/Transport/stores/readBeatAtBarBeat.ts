import {
    getBarBeatAtPosition,
    getBarStartBeat,
    getTimeSignatureSegmentAtBeat,
    TICKS_PER_BEAT,
} from '../models/TimeSignatureMap';

import { timeSignatureMapStore } from './timeSignatureMapStore';
import { transportStore } from './transportStore';

type ReadBeatAtBarBeatInput = {
    bar: number;
    beat: number;
    tick?: number;
};

function readProjectMeter() {
    return {
        changes: timeSignatureMapStore.value?.changes ?? [],
        numerator: transportStore.value?.timeSignatureNumerator ?? 4,
        denominator: transportStore.value?.timeSignatureDenominator ?? 4,
    };
}

/**
 * The timeline position of a 1-based `bar.beat` plus `tick` through the project's meter map, or
 * `null` where the map has no such position, so a beat past its bar or a tick past its beat never
 * lands in the next one.
 */
export function readBeatAtBarBeat({ bar, beat, tick = 0 }: ReadBeatAtBarBeatInput): number | null {
    const { changes, numerator, denominator } = readProjectMeter();

    const barStart = getBarStartBeat(changes, bar, numerator, denominator);
    if (barStart === null || !Number.isInteger(beat) || beat < 1) {
        return null;
    }

    const { beatUnit } = getTimeSignatureSegmentAtBeat(changes, barStart, numerator, denominator);
    const position = barStart + (beat - 1 + tick / TICKS_PER_BEAT) * beatUnit;
    const readBack = getBarBeatAtPosition(changes, position, numerator, denominator);
    return readBack.bar === bar && readBack.beat === beat ? position : null;
}

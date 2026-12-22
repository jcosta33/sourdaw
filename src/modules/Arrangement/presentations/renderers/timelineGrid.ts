/** The vertical grid lines both timeline renderers draw. */

import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { getTimelineRulerGrid } from '#/modules/Transport/useCases';

/** `strong` lines are bar lines, or every fourth bar once the bars are too narrow for beats. */
export type TimelineGridLine = { beat: number; strong: boolean };

type TimeSignatureChanges = Parameters<typeof getTimelineRulerGrid>[0]['changes'];

const NARROW_BAR_CSS_PX = 40;
const STRONG_BAR_INTERVAL = 4;
const NO_CHANGES: TimeSignatureChanges = [];

let lastChanges: TimeSignatureChanges = NO_CHANGES;
let lastFromBeat = Number.NaN;
let lastToBeat = Number.NaN;
let lastNumerator = 0;
let lastDenominator = 0;
let lastPixelsPerBeat = 0;
let lastLines: readonly TimelineGridLine[] = [];

/** Whether a bar line, `barIndex` counted from zero, keeps the bar ink at this bar width. */
export function isStrongBarLine(barIndex: number, barPixels: number): boolean {
    return barPixels >= NARROW_BAR_CSS_PX || barIndex % STRONG_BAR_INTERVAL === 0;
}

/** Grid lines between the two beats. A repeat of the last call returns the same array. */
export function getTimelineGridLines(
    fromBeat: number,
    toBeat: number,
    pixelsPerBeat: number
): readonly TimelineGridLine[] {
    // The project's meter, not the render model's: the model carries the meter under the playhead.
    const transport = transportStore.value;
    const numerator = transport?.timeSignatureNumerator ?? 4;
    const denominator = transport?.timeSignatureDenominator ?? 4;
    const changes = timeSignatureMapStore.value?.changes ?? NO_CHANGES;
    if (
        changes === lastChanges &&
        fromBeat === lastFromBeat &&
        toBeat === lastToBeat &&
        numerator === lastNumerator &&
        denominator === lastDenominator &&
        pixelsPerBeat === lastPixelsPerBeat
    ) {
        return lastLines;
    }

    const bars = getTimelineRulerGrid({
        changes,
        fromBeat,
        toBeat,
        defaultNumerator: numerator,
        defaultDenominator: denominator,
    });
    const lines: TimelineGridLine[] = [];
    for (const bar of bars) {
        const barPixels = bar.nominalBeats * pixelsPerBeat;
        lines.push({ beat: bar.startBeat, strong: isStrongBarLine(bar.bar - 1, barPixels) });
        if (barPixels < NARROW_BAR_CSS_PX) {
            continue;
        }
        for (const tick of bar.ticks) {
            lines.push({ beat: tick.beat, strong: false });
        }
    }

    lastChanges = changes;
    lastFromBeat = fromBeat;
    lastToBeat = toBeat;
    lastNumerator = numerator;
    lastDenominator = denominator;
    lastPixelsPerBeat = pixelsPerBeat;
    lastLines = lines;
    return lines;
}

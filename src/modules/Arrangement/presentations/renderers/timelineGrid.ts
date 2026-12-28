/** The vertical grid lines both timeline renderers draw. */

import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { getTimelineRulerGrid } from '#/modules/Transport/useCases';

/** `strong` lines are the bar lines on the bar step; beats and the bars between are quiet. */
export type TimelineGridLine = { beat: number; strong: boolean };

type TimeSignatureChanges = Parameters<typeof getTimelineRulerGrid>[0]['changes'];

/** The least room between two strong lines. */
const MIN_STEP_CSS_PX = 56;
/** The narrowest bar whose beat lines still read. */
const MIN_BEAT_LINE_BAR_CSS_PX = 40;
const NO_CHANGES: TimeSignatureChanges = [];

let lastChanges: TimeSignatureChanges = NO_CHANGES;
let lastFromBeat = Number.NaN;
let lastToBeat = Number.NaN;
let lastNumerator = 0;
let lastDenominator = 0;
let lastPixelsPerBeat = 0;
let lastLines: readonly TimelineGridLine[] = [];

/** How thick a grid line is, in device px. */
export function gridLinePixels(dpr: number): number {
    return Math.max(1, Math.round(dpr));
}

/** The device px a grid line at `beat` starts on. */
export function gridLineLeft(
    beat: number,
    { viewportStartBeat, pixelsPerBeat }: { viewportStartBeat: number; pixelsPerBeat: number },
    dpr: number
): number {
    return Math.round((beat - viewportStartBeat) * pixelsPerBeat * dpr);
}

/** The smallest of 1, 2, 4, 8… bars that is at least 56 CSS px wide at this bar width. */
export function getBarStep(barPixels: number): number {
    return 2 ** Math.max(0, Math.ceil(Math.log2(MIN_STEP_CSS_PX / barPixels)));
}

/** Whether a bar line, `barIndex` counted from zero at bar 1, is on the step at this bar width. */
export function isStrongBarLine(barIndex: number, barPixels: number): boolean {
    return barIndex % getBarStep(barPixels) === 0;
}

/** One object, so reading the meter every frame allocates nothing. */
const projectMeter = { changes: NO_CHANGES, numerator: 4, denominator: 4 };

/** The project's meter, not the render model's: the model carries the meter under the playhead. */
function readProjectMeter(): Readonly<typeof projectMeter> {
    const transport = transportStore.value;
    projectMeter.numerator = transport?.timeSignatureNumerator ?? 4;
    projectMeter.denominator = transport?.timeSignatureDenominator ?? 4;
    projectMeter.changes = timeSignatureMapStore.value?.changes ?? NO_CHANGES;
    return projectMeter;
}

/** Grid lines between the two beats. A repeat of the last call returns the same array. */
export function getTimelineGridLines(
    fromBeat: number,
    toBeat: number,
    pixelsPerBeat: number
): readonly TimelineGridLine[] {
    const { changes, numerator, denominator } = readProjectMeter();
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
        if (barPixels < MIN_BEAT_LINE_BAR_CSS_PX) {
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

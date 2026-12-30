const MAX_SEGMENTS = 64;
const TOLERANCE_PX = 0.5;

export type CurveSample = { fraction: number; x: number; y: number };

type Span = { start: CurveSample; middle: CurveSample; end: CurveSample; error: number };

const distanceToChord = (sample: CurveSample, start: CurveSample, end: CurveSample): number => {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;

    let along = 0;
    if (lengthSquared > 0) {
        along = Math.max(0, Math.min(1, ((sample.x - start.x) * dx + (sample.y - start.y) * dy) / lengthSquared));
    }
    return Math.hypot(sample.x - start.x - along * dx, sample.y - start.y - along * dy);
};

const buildSpan = (sampleAt: (fraction: number) => CurveSample, start: CurveSample, end: CurveSample): Span => {
    const width = end.fraction - start.fraction;
    const middle = sampleAt(start.fraction + width / 2);
    // Three probes, because an S shape crosses its own chord at the middle.
    const error = Math.max(
        distanceToChord(sampleAt(start.fraction + width / 4), start, end),
        distanceToChord(middle, start, end),
        distanceToChord(sampleAt(start.fraction + (width * 3) / 4), start, end)
    );
    return { start, middle, end, error };
};

const findWorstSpan = (spans: readonly Span[]): number => {
    let worst = 0;
    let worstError = 0;
    for (const [index, span] of spans.entries()) {
        if (span.error > worstError) {
            worst = index;
            worstError = span.error;
        }
    }
    return worst;
};

/**
 * Line segments that follow `sampleAt` from `start` to `end`, halving whichever
 * stretch strays furthest so samples gather where the curve bends.
 */
export const buildSampledCurvePath = (
    start: CurveSample,
    end: CurveSample,
    sampleAt: (fraction: number) => CurveSample
): string => {
    const spans = [buildSpan(sampleAt, start, end)];
    while (spans.length < MAX_SEGMENTS) {
        const index = findWorstSpan(spans);
        const worst = spans[index];
        if (worst === undefined || worst.error <= TOLERANCE_PX) {
            break;
        }
        const firstHalf = buildSpan(sampleAt, worst.start, worst.middle);
        const secondHalf = buildSpan(sampleAt, worst.middle, worst.end);
        spans.splice(index, 1, firstHalf, secondHalf);
    }
    return spans.map((span) => `L ${span.end.x} ${span.end.y}`).join(' ');
};

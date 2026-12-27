/**
 * Whether an automation curve normalizes to a single point — the zero-material shape the export compile
 * produces (sort by beat, collapse same-beat points, emit the held seed, add no segment). Such a curve
 * compiles to a lone zero-length terminator covering no span, wherever its point sits. A curve with no
 * points is empty, which is not this.
 */
export function automationCurveCoversNoSpan(points: readonly { beat: number }[]): boolean {
    const first = points[0];
    return first !== undefined && points.every((point) => point.beat === first.beat);
}

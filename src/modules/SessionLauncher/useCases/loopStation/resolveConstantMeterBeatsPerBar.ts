import { getConstantMeterInRange } from '#/modules/Transport/useCases';

export function resolveConstantMeterBeatsPerBar({
    spans,
    changes,
    defaultNumerator,
    defaultDenominator,
}: {
    spans: ReadonlyArray<readonly [number, number]>;
    changes: Parameters<typeof getConstantMeterInRange>[0]['changes'];
    defaultNumerator: number;
    defaultDenominator: number;
}): number | null {
    const firstSpan = spans[0];
    if (!firstSpan) {
        return null;
    }
    const firstMeter = getConstantMeterInRange({
        changes,
        fromBeat: firstSpan[0],
        toBeat: firstSpan[1],
        defaultNumerator,
        defaultDenominator,
    });
    if (!firstMeter) {
        return null;
    }
    for (const [fromBeat, toBeat] of spans.slice(1)) {
        const meter = getConstantMeterInRange({
            changes,
            fromBeat,
            toBeat,
            defaultNumerator,
            defaultDenominator,
        });
        if (!meter || meter.numerator !== firstMeter.numerator || meter.denominator !== firstMeter.denominator) {
            return null;
        }
    }
    const beatsPerBar = firstMeter.numerator * (4 / firstMeter.denominator);
    if (!Number.isFinite(beatsPerBar) || beatsPerBar <= 0) {
        return null;
    }
    return beatsPerBar;
}

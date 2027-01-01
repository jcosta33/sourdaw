import { type AutomationPoint } from '../models/Automation';

import { buildParameterRangePoints } from './buildParameterRangePoints';
import { sampleStoredLaneCurve } from './sampleStoredLaneCurve';

type Input = {
    points: readonly AutomationPoint[];
    source: readonly AutomationPoint[];
    startBeat: number;
    endBeat: number;
    baseValue: number;
    pointId: (index: number) => string;
};

function sourceInterior(source: readonly AutomationPoint[], startBeat: number, endBeat: number) {
    const startSource = source.findLast((point) => point.beat <= startBeat);
    const middle = source.filter((point) => point.beat > startBeat && point.beat < endBeat);
    if (startSource?.curve === 'smooth' || middle.some((point) => point.curve === 'smooth')) {
        return null;
    }
    return { startSource, middle };
}

export function spliceAutomationWritePassPoints({
    points,
    source,
    startBeat,
    endBeat,
    baseValue,
    pointId,
}: Input): AutomationPoint[] | null {
    const startValue = sampleStoredLaneCurve(source, 0, startBeat);
    function boundary(curve: readonly AutomationPoint[], fallback: number) {
        return buildParameterRangePoints({
            points: curve,
            baseValue: fallback,
            startBeat,
            endBeat,
            targetValue: startValue,
            rampIn: 0,
            rampOut: 0,
            pointId,
        });
    }
    const outside = boundary(points, baseValue);
    const inside = boundary(source, startValue);
    if (!outside.ok || !inside.ok) {
        return null;
    }
    const interior = sourceInterior(source, startBeat, endBeat);
    if (interior === null) {
        return null;
    }
    const { startSource, middle } = interior;
    const opening = outside.points.find((point) => point.beat === startBeat);
    const closing = outside.points.findLast((point) => point.beat === endBeat);
    if (!opening || !closing) {
        return null;
    }
    const endSource = source.find((point) => point.beat === endBeat);
    const written: AutomationPoint[] = [
        opening,
        {
            ...startSource,
            beat: startBeat,
            value: startValue,
            curve: startSource?.curve ?? 'linear',
            tension: startSource?.tension ?? 0,
        },
        ...middle,
        {
            beat: endBeat,
            value: endSource?.value ?? sampleStoredLaneCurve(source, 0, endBeat),
            curve: 'linear',
            tension: 0,
        },
        closing,
    ];
    return [
        ...points.filter((point) => point.beat < startBeat),
        ...written.map((point, index) => ({ ...point, id: pointId(index) })),
        ...points.filter((point) => point.beat > endBeat),
    ];
}

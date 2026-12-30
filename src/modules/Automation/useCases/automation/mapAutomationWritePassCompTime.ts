import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

import { type prepareAutomationTimeOperation } from './prepareAutomationTimeOperation';

type Operation = Parameters<typeof prepareAutomationTimeOperation>[0]['operation'];

export function mapAutomationWritePassCompTime(
    comp: AutomationWritePassComp,
    operation: Operation
): AutomationWritePassComp | null {
    let invalid = false;
    function mapBeat(beat: number, closing = false): number {
        if (operation.type === 'insert') {
            if (closing && beat === operation.atBeat) {
                return beat;
            }
            const shifted = beat < operation.atBeat ? beat : beat + operation.durationBeats;
            if (!Number.isFinite(shifted)) {
                invalid = true;
            }
            return shifted;
        }
        if (beat < operation.startBeat) {
            return beat;
        }
        return Math.max(operation.startBeat, beat - (operation.endBeat - operation.startBeat));
    }
    function mapPoints(points: AutomationPoint[]): AutomationPoint[] {
        const surviving = points.filter(
            (point) =>
                operation.type === 'insert' || point.beat < operation.startBeat || point.beat >= operation.endBeat
        );
        return surviving.map((point) => ({ ...point, beat: mapBeat(point.beat) }));
    }
    const passes = comp.passes.flatMap((pass) => {
        const startBeat = mapBeat(pass.startBeat);
        const endBeat = mapBeat(pass.endBeat, true);
        const points = mapPoints(pass.points);
        if (endBeat <= startBeat || points.length === 0) {
            return [];
        }
        return [{ ...pass, startBeat, endBeat, points }];
    });
    const retained = new Set(passes.map((pass) => pass.id));
    const selection = comp.selection.flatMap((region) => {
        const startBeat = mapBeat(region.startBeat);
        const endBeat = mapBeat(region.endBeat, true);
        return retained.has(region.passId) && startBeat < endBeat ? [{ ...region, startBeat, endBeat }] : [];
    });
    const editPoints = comp.editPoints
        .filter(
            (point) =>
                operation.type === 'insert' || point.beat < operation.startBeat || point.beat >= operation.endBeat
        )
        .map((point) => ({ ...point, beat: mapBeat(point.beat) }));
    if (
        invalid ||
        passes.some(
            (pass) =>
                !Number.isFinite(pass.startBeat) ||
                !Number.isFinite(pass.endBeat) ||
                pass.points.some((point) => !Number.isFinite(point.beat))
        ) ||
        selection.some((region) => !Number.isFinite(region.startBeat) || !Number.isFinite(region.endBeat)) ||
        editPoints.some((point) => !Number.isFinite(point.beat))
    ) {
        return null;
    }
    return { editId: comp.editId, editPoints, passes, selection };
}

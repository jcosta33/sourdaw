import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

import { type prepareAutomationTimeOperation } from './prepareAutomationTimeOperation';

type Operation = Parameters<typeof prepareAutomationTimeOperation>[0]['operation'];

export function mapAutomationWritePassCompTime(comp: AutomationWritePassComp, operation: Operation): AutomationWritePassComp {
    const mapBeat = (beat: number): number => {
        if (operation.type === 'insert') {
            return beat < operation.atBeat ? beat : beat + operation.durationBeats;
        }
        if (beat < operation.startBeat) {
            return beat;
        }
        return Math.max(operation.startBeat, beat - (operation.endBeat - operation.startBeat));
    };
    const mapPoints = (points: AutomationPoint[], fallbackBeat: number): AutomationPoint[] => {
        const surviving = points.filter((point) => operation.type === 'insert' ||
            point.beat < operation.startBeat || point.beat >= operation.endBeat);
        if (surviving.length === 0) {
            return [{ ...points[0]!, beat: fallbackBeat }];
        }
        return surviving.map((point) => ({ ...point, beat: mapBeat(point.beat) }));
    };
    const passes = comp.passes.flatMap((pass) => {
        const startBeat = mapBeat(pass.startBeat);
        const endBeat = mapBeat(pass.endBeat);
        if (endBeat <= startBeat) {
            return [];
        }
        return [{ ...pass, startBeat, endBeat, points: mapPoints(pass.points, startBeat) }];
    });
    const retained = new Set(passes.map((pass) => pass.id));
    const selection = comp.selection.flatMap((region) => {
        const startBeat = mapBeat(region.startBeat);
        const endBeat = mapBeat(region.endBeat);
        return retained.has(region.passId) && startBeat < endBeat ? [{ ...region, startBeat, endBeat }] : [];
    });
    const editPoints = comp.editPoints.filter((point) => operation.type === 'insert' ||
        point.beat < operation.startBeat || point.beat >= operation.endBeat)
        .map((point) => ({ ...point, beat: mapBeat(point.beat) }));
    return { editId: comp.editId, editPoints, passes, selection };
}

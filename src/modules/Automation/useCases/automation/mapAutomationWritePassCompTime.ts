import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

type InsertAutomationTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

type DeleteAutomationTimeOperation = {
    type: 'delete';
    startBeat: number;
    endBeat: number;
};

type Operation = InsertAutomationTimeOperation | DeleteAutomationTimeOperation;

export function mapAutomationWritePassCompTime(
    comp: AutomationWritePassComp,
    operation: Operation
): AutomationWritePassComp | null {
    function mapBeat(beat: number, closing = false): number {
        if (operation.type === 'insert') {
            if (closing && beat === operation.atBeat) {
                return beat;
            }
            return beat < operation.atBeat ? beat : beat + operation.durationBeats;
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
    const mappedPasses = comp.passes.map((pass) => {
        const startBeat = mapBeat(pass.startBeat);
        const endBeat = mapBeat(pass.endBeat, true);
        const points = mapPoints(pass.points);
        return { ...pass, startBeat, endBeat, points };
    });
    const mappedSelection = comp.selection.map((region) => {
        const startBeat = mapBeat(region.startBeat);
        const endBeat = mapBeat(region.endBeat, true);
        return { ...region, startBeat, endBeat };
    });
    const editPoints = comp.editPoints
        .filter(
            (point) =>
                operation.type === 'insert' || point.beat < operation.startBeat || point.beat >= operation.endBeat
        )
        .map((point) => ({ ...point, beat: mapBeat(point.beat) }));
    if (
        mappedPasses.some(
            (pass) =>
                !Number.isFinite(pass.startBeat) ||
                !Number.isFinite(pass.endBeat) ||
                pass.points.some((point) => !Number.isFinite(point.beat))
        ) ||
        mappedSelection.some((region) => !Number.isFinite(region.startBeat) || !Number.isFinite(region.endBeat)) ||
        editPoints.some((point) => !Number.isFinite(point.beat))
    ) {
        return null;
    }
    const passes = mappedPasses.filter((pass) => pass.endBeat > pass.startBeat && pass.points.length > 0);
    const retained = new Set(passes.map((pass) => pass.id));
    const selection = mappedSelection.filter((region) => {
        return retained.has(region.passId) && region.startBeat < region.endBeat;
    });
    return { editId: comp.editId, editPoints, passes, selection };
}

import { isRecord } from '#/utils/structuralEquality';

import { type AutomationPoint, type AutomationWritePassComp } from '../models/Automation';

export function isAutomationWritePassComp(
    value: unknown,
    isPoint: (point: unknown) => point is AutomationPoint
): value is AutomationWritePassComp {
    if (!isRecord(value) || Object.keys(value).length !== 4 || typeof value.editId !== 'string' || value.editId.length === 0 ||
        !Array.isArray(value.editPoints) || !value.editPoints.every(isPoint) ||
        !Array.isArray(value.passes) || !Array.isArray(value.selection)) {
        return false;
    }
    const passes = new Map<string, { startBeat: number; endBeat: number }>();
    for (const pass of value.passes) {
        if (
            !isRecord(pass) || Object.keys(pass).length !== 5 ||
            typeof pass.id !== 'string' || pass.id.length === 0 || passes.has(pass.id) ||
            (pass.kind !== 'original' && pass.kind !== 'recorded') ||
            typeof pass.startBeat !== 'number' || !Number.isFinite(pass.startBeat) || pass.startBeat < 0 ||
            typeof pass.endBeat !== 'number' || !Number.isFinite(pass.endBeat) || pass.endBeat <= pass.startBeat ||
            !Array.isArray(pass.points) || pass.points.length === 0
        ) {
            return false;
        }
        let previousBeat = -1;
        for (const point of pass.points) {
            if (!isPoint(point) || point.beat < previousBeat) {
                return false;
            }
            previousBeat = point.beat;
        }
        passes.set(pass.id, { startBeat: pass.startBeat, endBeat: pass.endBeat });
    }
    let previousEnd = -1;
    for (const region of value.selection) {
        if (!isRecord(region) || Object.keys(region).length !== 3 || typeof region.passId !== 'string') {
            return false;
        }
        const pass = passes.get(region.passId);
        if (
            !pass || typeof region.startBeat !== 'number' || !Number.isFinite(region.startBeat) ||
            typeof region.endBeat !== 'number' || !Number.isFinite(region.endBeat) ||
            region.startBeat < pass.startBeat || region.endBeat > pass.endBeat ||
            region.startBeat >= region.endBeat || region.startBeat < previousEnd
        ) {
            return false;
        }
        previousEnd = region.endBeat;
    }
    return true;
}

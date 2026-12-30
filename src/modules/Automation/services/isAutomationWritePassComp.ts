import { isRecord } from '#/utils/structuralEquality';

import { type AutomationPoint, type AutomationWritePassComp } from '../models/Automation';

type PointParser = (point: unknown) => point is AutomationPoint;
type Pass = AutomationWritePassComp['passes'][number];
type Region = AutomationWritePassComp['selection'][number];
type Extent = { startBeat: number; endBeat: number };
type CompCollections = {
    editId: string;
    editPoints: AutomationPoint[];
    passes: unknown[];
    selection: unknown[];
};

function hasCompCollections(value: unknown, isPoint: PointParser): value is CompCollections {
    return (
        isRecord(value) &&
        Object.keys(value).length === 4 &&
        typeof value.editId === 'string' &&
        value.editId.length > 0 &&
        Array.isArray(value.editPoints) &&
        hasOrderedPoints(value.editPoints, isPoint) &&
        Array.isArray(value.passes) &&
        Array.isArray(value.selection)
    );
}

function hasFiniteExtent(value: Record<string, unknown>): value is Record<string, unknown> & Extent {
    return (
        typeof value.startBeat === 'number' &&
        Number.isFinite(value.startBeat) &&
        value.startBeat >= 0 &&
        typeof value.endBeat === 'number' &&
        Number.isFinite(value.endBeat) &&
        value.endBeat > value.startBeat
    );
}

function hasOrderedPoints(points: unknown[], isPoint: PointParser): boolean {
    let previousBeat = -1;
    const ids = new Set<string>();
    for (const point of points) {
        if (!isPoint(point) || point.beat < previousBeat) {
            return false;
        }
        if (point.id !== undefined) {
            if (ids.has(point.id)) {
                return false;
            }
            ids.add(point.id);
        }
        previousBeat = point.beat;
    }
    return true;
}

function isPass(value: unknown, isPoint: PointParser): value is Pass {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 5 ||
        typeof value.id !== 'string' ||
        value.id.length === 0 ||
        (value.kind !== 'original' && value.kind !== 'recorded') ||
        !hasFiniteExtent(value) ||
        !Array.isArray(value.points) ||
        value.points.length === 0
    ) {
        return false;
    }
    return hasOrderedPoints(value.points, isPoint);
}

function isRegion(value: unknown): value is Region {
    return (
        isRecord(value) && Object.keys(value).length === 3 && typeof value.passId === 'string' && hasFiniteExtent(value)
    );
}

function hasValidSelection(selection: unknown[], passes: ReadonlyMap<string, Pass>): boolean {
    let previousEnd = -1;
    for (const region of selection) {
        if (!isRegion(region)) {
            return false;
        }
        const pass = passes.get(region.passId);
        if (
            !pass ||
            region.startBeat < pass.startBeat ||
            region.endBeat > pass.endBeat ||
            region.startBeat < previousEnd
        ) {
            return false;
        }
        previousEnd = region.endBeat;
    }
    return true;
}

export function isAutomationWritePassComp(value: unknown, isPoint: PointParser): value is AutomationWritePassComp {
    if (!hasCompCollections(value, isPoint)) {
        return false;
    }
    const passes = new Map<string, Pass>();
    for (const pass of value.passes) {
        if (!isPass(pass, isPoint) || passes.has(pass.id)) {
            return false;
        }
        passes.set(pass.id, pass);
    }
    return hasValidSelection(value.selection, passes);
}

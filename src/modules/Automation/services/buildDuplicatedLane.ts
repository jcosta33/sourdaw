import {
    type AutomationLane,
    type AutomationPoint,
    type AutomationWritePassComp,
    createAutomationLane,
} from '../models/Automation';

function copyControlPoints(point: AutomationPoint): Pick<AutomationPoint, 'cp1' | 'cp2'> {
    const controlPoints: Pick<AutomationPoint, 'cp1' | 'cp2'> = {};
    if (point.cp1 !== undefined) {
        controlPoints.cp1 = { ...point.cp1 };
    }
    if (point.cp2 !== undefined) {
        controlPoints.cp2 = { ...point.cp2 };
    }
    return controlPoints;
}

/**
 * Deep-copy a point array so the nested cp1/cp2 control-point objects are never
 * shared by reference between a lane and its duplicate: dragging a control
 * point on the copy must not mutate the source. Absent optionals stay absent —
 * a present `cp1: undefined` key fails the store's exact-shape point check, so
 * a duplicated lane must not mint one.
 */
function copyPoints(points: readonly AutomationPoint[]): AutomationPoint[] {
    return points.map((point) => ({ ...point, ...copyControlPoints(point) }));
}

function remintCompCopy(copy: AutomationLane, comp: AutomationWritePassComp): AutomationLane {
    const identities = new Map<string, string>();

    function remint(id: string): string {
        const existing = identities.get(id);
        if (existing !== undefined) {
            return existing;
        }
        const fresh = crypto.randomUUID();
        identities.set(id, fresh);
        return fresh;
    }

    function remintPoints(points: readonly AutomationPoint[]): AutomationPoint[] {
        return copyPoints(points).map((point) => {
            if (point.id !== undefined) {
                point.id = remint(point.id);
            }
            return point;
        });
    }

    const reminted: AutomationLane = {
        ...copy,
        points: remintPoints(copy.points),
        objects: copy.objects.map((object) => ({
            ...object,
            id: remint(object.id),
            points: remintPoints(object.points),
        })),
        writePassComp: {
            editId: remint(comp.editId),
            editPoints: remintPoints(comp.editPoints),
            passes: comp.passes.map((pass) => ({ ...pass, id: remint(pass.id), points: remintPoints(pass.points) })),
            selection: comp.selection.map((region) => ({ ...region, passId: remint(region.passId) })),
        },
    };

    if (copy.trimPoints !== undefined) {
        reminted.trimPoints = remintPoints(copy.trimPoints);
    }
    if (copy.ghostPoints !== undefined) {
        reminted.ghostPoints = remintPoints(copy.ghostPoints);
    }

    return reminted;
}

/**
 * One lane copied whole onto a fresh id for clip duplication and paste. Optional point arrays
 * stay absent when the source lacks them: presence is meaningful to the store's
 * exact-shape checks. Copied `objects` entries re-pin `laneId` to the fresh
 * lane id — a stale laneId would point into the source lane.
 */
export function buildDuplicatedLane(
    sourceLane: AutomationLane,
    targetTrackId: string,
    targetClipId?: string
): AutomationLane {
    const copy = createAutomationLane(
        targetTrackId,
        sourceLane.parameterId,
        sourceLane.parameterName,
        sourceLane.minValue,
        sourceLane.maxValue,
        targetClipId
    );
    copy.points = copyPoints(sourceLane.points);
    copy.objects = sourceLane.objects.map((object) => {
        const copyObject = {
            ...object,
            laneId: copy.id,
            points: copyPoints(object.points),
        };
        if (object.overrides !== undefined) {
            copyObject.overrides = { ...object.overrides };
        }
        return copyObject;
    });
    copy.visible = sourceLane.visible;
    copy.enabled = sourceLane.enabled;
    copy.collapsed = sourceLane.collapsed;

    if (sourceLane.linkedLaneId !== undefined) {
        copy.linkedLaneId = sourceLane.linkedLaneId;
    }
    if (sourceLane.linkScale !== undefined) {
        copy.linkScale = sourceLane.linkScale;
    }
    if (sourceLane.viewMinValue !== undefined) {
        copy.viewMinValue = sourceLane.viewMinValue;
    }
    if (sourceLane.viewMaxValue !== undefined) {
        copy.viewMaxValue = sourceLane.viewMaxValue;
    }
    if (sourceLane.color !== undefined) {
        copy.color = sourceLane.color;
    }
    if (sourceLane.clipAutomationMode !== undefined) {
        copy.clipAutomationMode = sourceLane.clipAutomationMode;
    }
    if (sourceLane.trimPoints !== undefined) {
        copy.trimPoints = copyPoints(sourceLane.trimPoints);
    }
    if (sourceLane.ghostPoints !== undefined) {
        copy.ghostPoints = copyPoints(sourceLane.ghostPoints);
    }
    if (targetClipId === undefined && sourceLane.parameterId === 'gain' && sourceLane.writePassComp !== undefined) {
        return remintCompCopy(copy, sourceLane.writePassComp);
    }
    return copy;
}

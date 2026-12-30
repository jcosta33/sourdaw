import { getConflicts, getObjectId } from '@automerge/automerge';

import { detachAutomergeJsonValue } from '#/infra/store/storage/automergeStorageJsonValue';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint, type AutomationWritePassComp } from '../models/Automation';
import { isAutomationWritePassComp } from '../services/isAutomationWritePassComp';

export function readAutomationWritePassComp(
    lane: Readonly<Record<string, unknown>>,
    isPoint: (point: unknown) => point is AutomationPoint
): AutomationWritePassComp | undefined {
    const raw = lane.writePassComp;
    if (raw === undefined) {
        return undefined;
    }
    const conflicts = typeof getObjectId(lane) === 'string' ? getConflicts(lane, 'writePassComp') : undefined;
    const candidates = Object.entries(conflicts ?? { current: raw })
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, value]) => value);
    const states: AutomationWritePassComp[] = [];
    for (const candidate of candidates) {
        if (!isAutomationWritePassComp(candidate, isPoint)) {
            throw new Error('A recorded automation pass conflict contains invalid source data.');
        }
        states.push(detachAutomergeJsonValue(candidate));
    }
    const first = states[0];
    if (first === undefined || states.length === 1) {
        return first;
    }
    const points = Array.isArray(lane.points) ? lane.points.filter(isPoint) : [];
    const evidenced = states.filter((state) => {
        const firstPoint = state.editPoints[0];
        const lastPoint = state.editPoints.at(-1);
        if (!firstPoint || !lastPoint) {
            return false;
        }
        const actual = points.filter((point) => point.beat >= firstPoint.beat && point.beat <= lastPoint.beat);
        return valuesEqual(actual, state.editPoints);
    });
    const selected = evidenced.length === 1 ? evidenced[0] : undefined;
    const passes = new Map<string, AutomationWritePassComp['passes'][number]>();
    const ordered = selected === undefined ? states : [selected, ...states.filter((state) => state !== selected)];
    for (const state of ordered) {
        for (const pass of state.passes) {
            if (!passes.has(pass.id)) {
                passes.set(pass.id, pass);
            }
        }
    }
    return {
        editId: selected?.editId ?? first.editId,
        editPoints: selected?.editPoints ?? [],
        passes: [...passes.values()].sort((left, right) => {
            if (left.kind !== right.kind) {
                return left.kind === 'original' ? -1 : 1;
            }
            return left.id.localeCompare(right.id);
        }),
        selection: selected?.selection ?? [],
    };
}

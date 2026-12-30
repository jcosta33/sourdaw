import { getConflicts, getObjectId } from '@automerge/automerge';

import { detachAutomergeJsonValue } from '#/infra/store/storage/automergeStorageJsonValue';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint, type AutomationWritePassComp } from '../models/Automation';
import { isAutomationWritePassComp } from '../services/isAutomationWritePassComp';

function hasMaterializedEvidence(state: AutomationWritePassComp, points: AutomationPoint[]): boolean {
    const firstPoint = state.editPoints[0];
    const lastPoint = state.editPoints.at(-1);
    if (!firstPoint || !lastPoint) {
        return false;
    }
    const actual = points.filter((point) => point.beat >= firstPoint.beat && point.beat <= lastPoint.beat);
    return valuesEqual(actual, state.editPoints);
}

function retainedPasses(states: AutomationWritePassComp[], selected: AutomationWritePassComp | undefined) {
    const passes = new Map<string, AutomationWritePassComp['passes'][number]>();
    let ordered = states;
    if (selected !== undefined) {
        ordered = [selected, ...states.filter((state) => state !== selected)];
    }
    for (const state of ordered) {
        for (const pass of state.passes) {
            if (!passes.has(pass.id)) {
                passes.set(pass.id, pass);
            }
        }
    }
    return [...passes.values()].sort((left, right) => {
        if (left.kind !== right.kind) {
            return left.kind === 'original' ? -1 : 1;
        }
        return left.id.localeCompare(right.id);
    });
}

function parseCandidate(candidate: unknown, isPoint: (point: unknown) => point is AutomationPoint) {
    if (!isAutomationWritePassComp(candidate, isPoint)) {
        throw new Error('A recorded automation pass conflict contains invalid source data.');
    }
    return candidate;
}

export function validateAutomationWritePassCompConflicts(
    lane: Readonly<{ writePassComp?: unknown }>,
    isPoint: (point: unknown) => point is AutomationPoint
): void {
    if (typeof getObjectId(lane) !== 'string') {
        return;
    }
    const conflicts = getConflicts(lane, 'writePassComp');
    for (const candidate of Object.values(conflicts ?? {})) {
        parseCandidate(candidate, isPoint);
    }
}

function readCandidateStates(
    lane: Readonly<Record<string, unknown>>,
    isPoint: (point: unknown) => point is AutomationPoint
): AutomationWritePassComp[] {
    const raw = lane.writePassComp;
    if (raw === undefined) {
        return [];
    }
    const conflicts = typeof getObjectId(lane) === 'string' ? getConflicts(lane, 'writePassComp') : undefined;
    const candidates = Object.entries(conflicts ?? { current: raw })
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, value]) => value);
    const states: AutomationWritePassComp[] = [];
    for (const candidate of candidates) {
        states.push(detachAutomergeJsonValue(parseCandidate(candidate, isPoint)));
    }
    return states;
}

export function readAutomationWritePassComp(
    lane: Readonly<Record<string, unknown>>,
    isPoint: (point: unknown) => point is AutomationPoint
): AutomationWritePassComp | undefined {
    const states = readCandidateStates(lane, isPoint);
    const first = states[0];
    if (first === undefined || states.length === 1) {
        return first;
    }
    const points = Array.isArray(lane.points) ? lane.points.filter(isPoint) : [];
    const evidenced = states.filter((state) => hasMaterializedEvidence(state, points));
    const selected = evidenced.length === 1 ? evidenced[0] : undefined;
    return {
        editId: selected?.editId ?? first.editId,
        editPoints: selected?.editPoints ?? [],
        passes: retainedPasses(states, selected),
        selection: selected?.selection ?? [],
    };
}

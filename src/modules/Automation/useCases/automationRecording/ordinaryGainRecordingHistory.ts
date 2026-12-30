import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { automationStore, is_exact_automation_point } from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { commitRecordingLaneHistory } from './commitRecordingLaneHistory';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { laneBaselines, type RecordingSession } from './recordingSessionState';
import { type writePassCompBaselines } from './writePassCompBaselines';

type Segment = {
    pin: NonNullable<RecordingSession['gainWriteIdentity']>;
    laneId: string;
    trackId: string;
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    comp: NonNullable<AutomationLane['writePassComp']> | null;
};
type CompoundSegment = NonNullable<ReturnType<typeof writePassCompBaselines.get>>;
type HistoryEndpoint = { points: readonly AutomationPoint[]; comp: Segment['comp'] };

export const ordinaryGainHistory = new Map<string, Segment>();
export const pendingOrdinaryGainHistory = new Map<string, readonly Segment[]>();

export function noteOrdinaryGainHistory(
    before: AutomationLane,
    afterPoints: AutomationPoint[],
    compound: CompoundSegment | undefined
): void {
    if (before.parameterId !== 'gain' || before.clipId !== undefined || compound !== undefined) {
        return;
    }
    const pin = captureGainWriteIdentity(before.trackId);
    if (!pin || pin.laneId !== before.id) {
        return;
    }
    const key = gainWriteIdentityKey(pin);
    const previous = ordinaryGainHistory.get(key);
    const comp = before.writePassComp ?? null;
    let beforePoints = before.points;
    if (previous && valuesEqual(previous.afterPoints, before.points) && valuesEqual(previous.comp, comp)) {
        beforePoints = previous.beforePoints;
    }
    ordinaryGainHistory.set(key, {
        pin,
        laneId: before.id,
        trackId: before.trackId,
        beforePoints: structuredClone(beforePoints),
        afterPoints: structuredClone(afterPoints),
        comp: structuredClone(comp),
    });
}

function followsSegment(previous: Segment | undefined, next: Segment): boolean {
    return (
        previous !== undefined &&
        valuesEqual(previous.pin, next.pin) &&
        valuesEqual(previous.afterPoints, next.beforePoints) &&
        valuesEqual(previous.comp, next.comp)
    );
}

export function queueOrdinaryGainHistory(trackId: string): void {
    const pin = captureGainWriteIdentity(trackId);
    if (!pin) {
        return;
    }
    const key = gainWriteIdentityKey(pin);
    const segment = ordinaryGainHistory.get(key);
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === pin.laneId);
    if (
        !segment ||
        !lane ||
        !valuesEqual(segment.afterPoints, lane.points) ||
        !valuesEqual(segment.comp, lane.writePassComp ?? null)
    ) {
        return;
    }
    let prefix = pendingOrdinaryGainHistory.get(lane.id) ?? [];
    if (!followsSegment(prefix.at(-1), segment)) {
        prefix = [];
    }
    pendingOrdinaryGainHistory.set(lane.id, [...prefix, segment]);
    ordinaryGainHistory.delete(key);
    laneBaselines.delete(lane.id);
}

function endsAtHistoryEndpoint(prefix: readonly Segment[], endpoint: HistoryEndpoint): boolean {
    const last = prefix.at(-1);
    return (
        last !== undefined &&
        valuesEqual(captureGainWriteIdentity(last.trackId), last.pin) &&
        valuesEqual(last.afterPoints, endpoint.points) &&
        valuesEqual(last.comp, endpoint.comp)
    );
}

function commitPrefix(laneId: string, prefix: readonly Segment[]): void {
    for (const segment of prefix) {
        if (valuesEqual(segment.beforePoints, segment.afterPoints)) {
            continue;
        }
        commitRecordingLaneHistory([
            { laneId, beforePoints: segment.beforePoints, afterPoints: segment.afterPoints },
        ]);
    }
    pendingOrdinaryGainHistory.delete(laneId);
}

export function captureOrdinaryGainHistoryPrefix(laneId: string, endpoint: HistoryEndpoint): (() => void) | undefined {
    const prefix = pendingOrdinaryGainHistory.get(laneId);
    if (prefix === undefined || !endsAtHistoryEndpoint(prefix, endpoint)) {
        return undefined;
    }
    return () => {
        if (pendingOrdinaryGainHistory.get(laneId) !== prefix || !endsAtHistoryEndpoint(prefix, endpoint)) {
            return;
        }
        commitPrefix(laneId, prefix);
    };
}

function hasPublishedEndpoint(segment: Segment, points: AutomationPoint[], comp: Segment['comp']): boolean {
    const document = getCrdtDoc('root');
    const raw = document && findRawAutomationLane(document, segment.laneId);
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === segment.laneId);
    return Boolean(
        raw &&
        lane &&
        valuesEqual(captureGainWriteIdentity(segment.trackId), segment.pin) &&
        valuesEqual(raw.points, points) &&
        valuesEqual(lane.points, points) &&
        valuesEqual(readAutomationWritePassComp(raw, is_exact_automation_point) ?? null, comp) &&
        valuesEqual(lane.writePassComp ?? null, comp)
    );
}

export function commitOrdinaryGainHistoryPrefixes(compounds: ReadonlyMap<string, CompoundSegment>): void {
    for (const [laneId, prefix] of pendingOrdinaryGainHistory) {
        const last = prefix.at(-1);
        if (!last) {
            continue;
        }
        const compound = compounds.get(laneId);
        let published = hasPublishedEndpoint(last, last.afterPoints, last.comp);
        if (compound && endsAtHistoryEndpoint(prefix, { points: compound.beforePoints, comp: compound.beforeComp })) {
            published = hasPublishedEndpoint(last, compound.afterPoints, compound.afterComp);
        }
        const ordinary = ordinaryGainHistory.get(gainWriteIdentityKey(last.pin));
        if (ordinary && followsSegment(last, ordinary)) {
            published = hasPublishedEndpoint(last, ordinary.afterPoints, ordinary.comp);
        }
        if (published) {
            commitPrefix(laneId, prefix);
        }
    }
}

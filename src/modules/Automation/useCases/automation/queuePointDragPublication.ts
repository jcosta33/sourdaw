import { getObjectId } from '@automerge/automerge';

import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { flushPendingGainRecordingHistory } from '../automationRecording/flushPendingGainRecordingHistory';

type PendingPointDragPublication = {
    laneId: string;
    rootIdentity: string;
    laneObjectId: string | undefined;
    pointId: string | undefined;
    origBeat: number;
    origValue: number;
    finalBeat: number;
    finalValue: number;
    completeOrdinaryPrefix?: (() => void) | undefined;
    onPublished: () => void;
};

const pendingByLane = new Map<string, PendingPointDragPublication[]>();
let unsubscribeCrdt: (() => void) | null = null;

function readLaneObjectId(laneId: string): string | undefined {
    const root = getCrdtDoc(DOC_PREFIX_ROOT);
    const rawLane = root && findRawAutomationLane(root, laneId);
    const objectId = rawLane && getObjectId(rawLane);
    return typeof objectId === 'string' ? objectId : undefined;
}

function entryMatchesCurrentLane(entry: PendingPointDragPublication): boolean {
    return (
        typeof entry.laneObjectId === 'string' &&
        captureProjectRootIdentity() === entry.rootIdentity &&
        readLaneObjectId(entry.laneId) === entry.laneObjectId
    );
}

function matchesTargetPoint(point: unknown, entry: PendingPointDragPublication): boolean {
    if (!isRecord(point)) {
        return false;
    }
    if (entry.pointId !== undefined) {
        return point.id === entry.pointId;
    }
    return point.beat === entry.finalBeat;
}

function isEntryPublished(entry: PendingPointDragPublication): boolean {
    if (!entryMatchesCurrentLane(entry)) {
        return false;
    }
    const root = getCrdtDoc(DOC_PREFIX_ROOT);
    const rawLane = root && findRawAutomationLane(root, entry.laneId);
    if (!rawLane || !Array.isArray(rawLane.points)) {
        return false;
    }
    const rawPoints: unknown[] = rawLane.points;
    const candidates = rawPoints.filter((point) => matchesTargetPoint(point, entry));
    if (candidates.length !== 1) {
        return false;
    }
    const target: unknown = candidates[0];
    return isRecord(target) && target.beat === entry.finalBeat && target.value === entry.finalValue;
}

function flushLaneIfPublished(
    laneId: string,
    entries: PendingPointDragPublication[],
    automationChanged: boolean
): void {
    const surviving = entries.filter(entryMatchesCurrentLane);
    if (surviving.length === 0) {
        pendingByLane.delete(laneId);
        return;
    }
    if (surviving.length !== entries.length) {
        pendingByLane.set(laneId, surviving);
    }
    const lastEntry = surviving.at(-1);
    if (!automationChanged || !lastEntry || !isEntryPublished(lastEntry)) {
        return;
    }
    pendingByLane.delete(laneId);
    flushPendingGainRecordingHistory(laneId, surviving[0]?.completeOrdinaryPrefix);
    for (const entry of surviving) {
        entry.onPublished();
    }
}

function detachIfEmpty(): void {
    if (pendingByLane.size === 0 && unsubscribeCrdt !== null) {
        unsubscribeCrdt();
        unsubscribeCrdt = null;
    }
}

function onCrdtChange(docId?: string, hint?: { readonly localSlots: readonly string[] }): void {
    if (docId !== DOC_PREFIX_ROOT) {
        return;
    }
    const automationChanged = hint?.localSlots.includes('automation') === true;
    for (const [laneId, entries] of [...pendingByLane.entries()]) {
        flushLaneIfPublished(laneId, entries, automationChanged);
    }
    detachIfEmpty();
}

function ensureSubscribed(): void {
    if (unsubscribeCrdt === null) {
        unsubscribeCrdt = subscribeToCrdtChanges(onCrdtChange);
    }
}

function chainsFromPrevious(previous: PendingPointDragPublication, next: PendingPointDragPublication): boolean {
    return (
        next.pointId === previous.pointId &&
        next.origBeat === previous.finalBeat &&
        next.origValue === previous.finalValue
    );
}

function resolveLaneQueue(
    existing: PendingPointDragPublication[] | undefined,
    entry: PendingPointDragPublication
): PendingPointDragPublication[] {
    const previous = existing?.at(-1);
    if (existing && previous && chainsFromPrevious(previous, entry)) {
        return existing;
    }
    return [];
}

export function queuePointDragPublication(entry: PendingPointDragPublication): void {
    if (getCrdtDoc(DOC_PREFIX_ROOT) === undefined && entry.laneObjectId === undefined) {
        flushPendingGainRecordingHistory(entry.laneId, entry.completeOrdinaryPrefix);
        entry.onPublished();
        return;
    }
    if (!entryMatchesCurrentLane(entry)) {
        return;
    }
    const queue = resolveLaneQueue(pendingByLane.get(entry.laneId), entry);
    if (queue.length === 0 && isEntryPublished(entry)) {
        pendingByLane.delete(entry.laneId);
        detachIfEmpty();
        flushPendingGainRecordingHistory(entry.laneId, entry.completeOrdinaryPrefix);
        entry.onPublished();
        return;
    }
    queue.push(entry);
    pendingByLane.set(entry.laneId, queue);
    ensureSubscribed();
}

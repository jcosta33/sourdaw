import { getObjectId } from '@automerge/automerge';

import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { captureOrdinaryGainHistoryPrefix } from '../automationRecording/captureOrdinaryGainHistoryPrefix';
import { commitRecordingLaneHistory } from '../automationRecording/commitRecordingLaneHistory';
import { laneBaselines } from '../automationRecording/recordingSessionState';
import { finalizedGainHistoryEpochs, writePassCompBaselines } from '../automationRecording/writePassCompBaselines';

type PendingPointDragPublication = {
    laneId: string;
    rootIdentity: string;
    laneObjectId: string | undefined;
    pointId: string | undefined;
    origBeat: number;
    origValue: number;
    finalBeat: number;
    finalValue: number;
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
    const candidates = rawLane.points.filter((point) => matchesTargetPoint(point, entry));
    if (candidates.length !== 1) {
        return false;
    }
    const target = candidates[0];
    return isRecord(target) && target.beat === entry.finalBeat && target.value === entry.finalValue;
}

function finalizePendingGainHistory(laneId: string): void {
    const segment = writePassCompBaselines.get(laneId);
    if (segment === undefined) {
        return;
    }
    const completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(laneId, {
        points: segment.beforePoints,
        comp: segment.beforeComp,
    });
    writePassCompBaselines.delete(laneId);
    laneBaselines.delete(laneId);
    completeOrdinaryPrefix?.();
    commitRecordingLaneHistory([
        {
            laneId,
            beforePoints: segment.beforePoints,
            afterPoints: segment.afterPoints,
            comp: { before: segment.beforeComp, after: segment.afterComp },
        },
    ]);
    finalizedGainHistoryEpochs.set(laneId, (finalizedGainHistoryEpochs.get(laneId) ?? 0) + 1);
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
    finalizePendingGainHistory(laneId);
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

export function queuePointDragPublication(entry: PendingPointDragPublication): void {
    if (getCrdtDoc(DOC_PREFIX_ROOT) === undefined && entry.laneObjectId === undefined) {
        finalizePendingGainHistory(entry.laneId);
        entry.onPublished();
        return;
    }
    if (!entryMatchesCurrentLane(entry)) {
        return;
    }
    const existing = pendingByLane.get(entry.laneId);
    if ((!existing || existing.length === 0) && isEntryPublished(entry)) {
        finalizePendingGainHistory(entry.laneId);
        entry.onPublished();
        return;
    }
    const queue = existing ?? [];
    queue.push(entry);
    pendingByLane.set(entry.laneId, queue);
    ensureSubscribed();
}

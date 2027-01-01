import { getObjectId } from '@automerge/automerge';

import { captureProjectRootIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import { automationStore } from '../../stores/automationStore';
import { captureOrdinaryGainHistoryPrefix } from '../automationRecording/captureOrdinaryGainHistoryPrefix';

import { type ActiveAutomationPointDrag, activePointDrags } from './activePointDragState';
import { queuePointDragPublication } from './queuePointDragPublication';

type DragPoint = { id?: string; beat: number; value: number };
type DragDestination = { beat: number; value: number };

type AutomationPointDragSession = {
    update: (beat: number, value: number) => void;
    commit: (finalPoint: DragDestination, onPublished: () => void) => void;
    cancel: () => void;
};

function readLaneObjectId(laneId: string): string | undefined {
    const root = getCrdtDoc(DOC_PREFIX_ROOT);
    const rawLane = root && findRawAutomationLane(root, laneId);
    const objectId = rawLane && getObjectId(rawLane);
    return typeof objectId === 'string' ? objectId : undefined;
}

export function startAutomationPointDrag(laneId: string, origPoint: DragPoint): AutomationPointDragSession {
    const rootIdentity = captureProjectRootIdentity();
    const laneObjectId = readLaneObjectId(laneId);
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    let completeOrdinaryPrefix: (() => void) | undefined;
    if (lane) {
        completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(laneId, {
            points: lane.points,
            comp: lane.writePassComp ?? null,
        });
    }
    const drag: ActiveAutomationPointDrag = {
        laneId,
        pointId: origPoint.id,
        origBeat: origPoint.beat,
        origValue: origPoint.value,
        currentBeat: origPoint.beat,
        currentValue: origPoint.value,
    };
    activePointDrags.set(laneId, drag);

    return {
        update(beat: number, value: number): void {
            drag.currentBeat = beat;
            drag.currentValue = value;
        },
        commit(finalPoint: DragDestination, onPublished: () => void): void {
            if (activePointDrags.get(laneId) === drag) {
                activePointDrags.delete(laneId);
            }
            queuePointDragPublication({
                laneId,
                rootIdentity,
                laneObjectId,
                pointId: origPoint.id,
                origBeat: origPoint.beat,
                origValue: origPoint.value,
                finalBeat: finalPoint.beat,
                finalValue: finalPoint.value,
                completeOrdinaryPrefix,
                onPublished,
            });
        },
        cancel(): void {
            if (activePointDrags.get(laneId) === drag) {
                activePointDrags.delete(laneId);
            }
        },
    };
}

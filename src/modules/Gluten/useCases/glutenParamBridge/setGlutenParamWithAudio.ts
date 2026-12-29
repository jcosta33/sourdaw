import { planStoredLinkedParameterWrites } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { createFlushHandlers } from './createFlushHandlers';
import {
    applyLinkedPanelValues,
    closeGesture,
    hasCommitHolder,
    holdCommitMoves,
    movesForCommit,
    noteParameterMove,
    openGesture,
    pendingDirectTargets,
    pruneUnheldMoves,
    reapplyPreview,
    scheduleTransientPreview,
    settleCommit,
    withdrawGestureLinkedMoves,
    type GlutenLinkedParamWrite,
} from './glutenParamPreviewLedger';
import { bridgeDeps, encodeGlutenValue, paramBatcher } from './helpers';
import { isGlutenParamId, type GlutenLinkedParamId } from './isGlutenParamId';
import { savedGlutenValue } from './savedGlutenValue';

const { previewParam } = createFlushHandlers(bridgeDeps);

type LinkedWrites = ReturnType<typeof planStoredLinkedParameterWrites>['writes'];

function glutenLinkedWrites(writes: LinkedWrites): GlutenLinkedParamWrite[] {
    return writes.flatMap(({ paramId, engine }) => {
        if (!isGlutenParamId(paramId)) {
            return [];
        }
        return [{ paramId, engine }];
    });
}

type SourceCommitPayload = Extract<AppAction, { type: 'setDeviceParameter' }>['payload'];

function sourceCommitPayload(
    deviceId: string,
    paramId: keyof GlutenPatch,
    value: number,
    restsAtProjectValue: boolean
): SourceCommitPayload {
    const payload: SourceCommitPayload = { deviceId, paramId, value };
    if (!restsAtProjectValue) {
        return payload;
    }
    const linked = planStoredLinkedParameterWrites(deviceId, paramId, value);
    payload.linkedValues = Object.fromEntries(
        linked.writes.map(({ paramId: linkedId, saved }) => [linkedId, { value: saved, expectedValue: saved }])
    );
    payload.expectedDeviceType = 'gluten';
    return payload;
}

type RestingSourceInput = {
    deviceId: string;
    key: keyof GlutenPatch;
    encodedValue: number;
    linked: ReturnType<typeof planStoredLinkedParameterWrites>;
    linkedWrites: readonly GlutenLinkedParamWrite[];
};

type RestingSourceResult = {
    restsAtProjectValue: boolean;
    pendingDirectTargets: Set<GlutenLinkedParamId>;
};

function classifyRestingSource(input: RestingSourceInput): RestingSourceResult {
    const { deviceId, key, encodedValue, linked, linkedWrites } = input;
    const restingSource =
        linked.writes.length > 0 ? !linked.changesProject : savedGlutenValue(deviceId, key) === encodedValue;
    const heldTargets = pendingDirectTargets(deviceId, linkedWrites);
    return {
        restsAtProjectValue: restingSource && (!hasCommitHolder(deviceId, key) || heldTargets.size > 0),
        pendingDirectTargets: heldTargets,
    };
}

/**
 * Move one Gluten parameter, splitting the gesture from its commit.
 *
 * A drag previews the engine without writing project truth; the release commits
 * one undoable action. A refusal or undo restores the panel and engine from
 * project truth, unless a newer preview still owns that parameter.
 */
export function setGlutenParamWithAudio<Key extends keyof GlutenPatch>(
    deviceId: string,
    key: Key,
    value: GlutenPatch[Key],
    isTransient = false
): void {
    const target = bridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    const compositeKey = `${deviceId}:${key}`;
    const encodedValue = encodeGlutenValue(key, value);
    noteParameterMove({ deviceId, paramId: key, panel: value, engine: encodedValue ?? undefined });
    setGlutenParam(deviceId, key, value);
    if (encodedValue === null) {
        return;
    }
    const gestureId = openGesture(compositeKey);

    // Amount sets Threshold and Ratio along with it, and VCA type sets Color,
    // so the panel moves them too. Back at the saved source they show, and
    // play, the saved ones.
    const linked = planStoredLinkedParameterWrites(deviceId, key, encodedValue);
    const linkedWrites = glutenLinkedWrites(linked.writes);

    const entry = { deviceId, key, value: encodedValue, linked: linked.writes };
    if (isTransient) {
        applyLinkedPanelValues(deviceId, linkedWrites, gestureId);
        scheduleTransientPreview({ deviceId, key, entry, linkedWrites });
        return;
    }

    paramBatcher.cancel(compositeKey);
    const { restsAtProjectValue, pendingDirectTargets: heldTargets } = classifyRestingSource({
        deviceId,
        key,
        encodedValue,
        linked,
        linkedWrites,
    });
    let linkedWritesForCommit = linkedWrites;
    if (restsAtProjectValue) {
        // A resting source writes no linked target that a pending direct commit owns.
        withdrawGestureLinkedMoves(gestureId);
        linkedWritesForCommit = linkedWrites.filter(({ paramId }) => !heldTargets.has(paramId));
        applyLinkedPanelValues(deviceId, linkedWritesForCommit, gestureId);
        closeGesture(compositeKey);
        for (const paramId of heldTargets) {
            reapplyPreview(deviceId, paramId);
        }
        if (!hasCommitHolder(deviceId, key)) {
            previewParam(compositeKey, { ...entry, linked: linkedWritesForCommit });
            pruneUnheldMoves(deviceId, key);
            for (const write of linkedWrites) {
                pruneUnheldMoves(deviceId, write.paramId);
            }
            return;
        }
    } else {
        applyLinkedPanelValues(deviceId, linkedWrites, gestureId);
        closeGesture(compositeKey);
    }

    const moves = movesForCommit(deviceId, key, linkedWritesForCommit);
    const commit = bridgeDeps.executeUserAppAction({
        type: 'setDeviceParameter',
        payload: sourceCommitPayload(target.deviceId, key, encodedValue, restsAtProjectValue),
    });
    holdCommitMoves(deviceId, key, moves);
    void commit.finally(() => settleCommit(deviceId, key, moves, [...heldTargets]));
}

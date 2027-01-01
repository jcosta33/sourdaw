import { planStoredLinkedParameterWrites } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { createFlushHandlers } from './createFlushHandlers';
import { glutenPreviewLedger, type GlutenLinkedParamWrite } from './glutenParamPreviewLedger';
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
    gestureId: number;
};

type RestingSourceResult = {
    restsAtProjectValue: boolean;
    protectedTargets: Set<GlutenLinkedParamId>;
};

function classifyRestingSource(input: RestingSourceInput): RestingSourceResult {
    const { deviceId, key, encodedValue, linked, linkedWrites, gestureId } = input;
    const restingSource =
        linked.writes.length > 0 ? !linked.changesProject : savedGlutenValue(deviceId, key) === encodedValue;
    const protectedTargets = glutenPreviewLedger.protectedLinkedTargets(deviceId, linkedWrites, gestureId);
    return {
        restsAtProjectValue:
            restingSource && (!glutenPreviewLedger.hasCommitHolder(deviceId, key) || protectedTargets.size > 0),
        protectedTargets,
    };
}

function abandonRefusedRelease(deviceId: string, key: keyof GlutenPatch, isTransient: boolean): void {
    if (!isTransient) {
        glutenPreviewLedger.abandonGesture(deviceId, key);
    }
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
        abandonRefusedRelease(deviceId, key, isTransient);
        return;
    }

    const owner = { trackId: target.trackId, deviceId: target.deviceId };
    const compositeKey = `${deviceId}:${key}`;
    const encodedValue = encodeGlutenValue(key, value);
    const sourceMove = glutenPreviewLedger.noteParameterMove({
        deviceId,
        paramId: key,
        owner,
        panel: value,
        engine: encodedValue ?? undefined,
    });
    setGlutenParam(deviceId, key, value);
    if (encodedValue === null) {
        return;
    }
    const gestureId = glutenPreviewLedger.openGesture(compositeKey, {
        deviceId,
        paramId: key,
        sequence: sourceMove.sequence,
        owner,
    });

    // Amount sets Threshold and Ratio along with it, and VCA type sets Color,
    // so the panel moves them too. Back at the saved source they show, and
    // play, the saved ones.
    const linked = planStoredLinkedParameterWrites(deviceId, key, encodedValue);
    const linkedWrites = glutenLinkedWrites(linked.writes);

    const entry = { deviceId, key, value: encodedValue, linked: linked.writes };
    if (isTransient) {
        glutenPreviewLedger.applyLinkedPanelValues(deviceId, linkedWrites, gestureId);
        glutenPreviewLedger.scheduleTransientPreview({ deviceId, key, entry, linkedWrites });
        return;
    }

    paramBatcher.cancel(compositeKey);
    const { restsAtProjectValue, protectedTargets } = classifyRestingSource({
        deviceId,
        key,
        encodedValue,
        linked,
        linkedWrites,
        gestureId,
    });
    let linkedWritesForCommit = linkedWrites;
    if (restsAtProjectValue) {
        // A resting source writes no linked target another owner protects.
        glutenPreviewLedger.withdrawGestureLinkedMoves(gestureId);
        linkedWritesForCommit = linkedWrites.filter(({ paramId }) => !protectedTargets.has(paramId));
        glutenPreviewLedger.applyLinkedPanelValues(deviceId, linkedWritesForCommit, gestureId);
        glutenPreviewLedger.closeGesture(compositeKey);
        for (const paramId of protectedTargets) {
            glutenPreviewLedger.reapplyPreview(deviceId, paramId);
        }
        if (!glutenPreviewLedger.hasCommitHolder(deviceId, key)) {
            previewParam(compositeKey, { ...entry, linked: linkedWritesForCommit });
            glutenPreviewLedger.pruneUnheldMoves(deviceId, key);
            for (const write of linkedWrites) {
                glutenPreviewLedger.pruneUnheldMoves(deviceId, write.paramId);
            }
            return;
        }
    } else {
        glutenPreviewLedger.applyLinkedPanelValues(deviceId, linkedWrites, gestureId);
        glutenPreviewLedger.closeGesture(compositeKey);
    }

    const moves = glutenPreviewLedger.movesForCommit(deviceId, key, linkedWritesForCommit);
    const commit = bridgeDeps.executeUserAppAction({
        type: 'setDeviceParameter',
        payload: sourceCommitPayload(target.deviceId, key, encodedValue, restsAtProjectValue),
    });
    glutenPreviewLedger.holdCommitMoves(deviceId, key, moves);
    void commit.finally(() => glutenPreviewLedger.settleCommit(deviceId, key, moves, [...protectedTargets]));
}

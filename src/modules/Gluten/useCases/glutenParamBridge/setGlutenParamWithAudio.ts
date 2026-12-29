import { planStoredLinkedParameterWrites } from '#/modules/Arrangement/useCases';
import { undoHistoryStore, type UndoHistoryStoreState } from '#/modules/Command/stores';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { createFlushHandlers } from './createFlushHandlers';
import { bridgeDeps, encodeGlutenValue, paramBatcher } from './helpers';
import { isGlutenParamId, type GlutenLinkedParamId } from './isGlutenParamId';
import { type RestingGlutenValue, restingGlutenValue } from './restingGlutenValue';
import { savedGlutenValue } from './savedGlutenValue';

const { previewParam } = createFlushHandlers(bridgeDeps);

/** The newest call to move each parameter, so an older refusal cannot overwrite a newer gesture. */
const latestParameterMove = new Map<string, number>();

/** The engine value of the newest move of each parameter, so an older settlement can reapply it. */
const latestParameterPreview = new Map<string, number>();

/** Commits still referencing the newest move of each parameter. */
const parameterMoveHolders = new Map<string, number>();

/** The undo-navigation epoch when the newest move of each parameter was made. */
const latestMoveUndoEpoch = new Map<string, number>();

let undoNavigationEpoch = 0;
let previousUndoHistory = undoHistoryStore.value;

/** Undo or redo moves entries between the stacks; a forward edit only appends or clears future. */
function historyNavigated(previous: UndoHistoryStoreState | null, next: UndoHistoryStoreState | null): boolean {
    if (previous === null || next === null) {
        return !Object.is(previous, next);
    }

    const previousPast = new Set(previous.past.map((entry) => entry.id));
    const previousFuture = new Set(previous.future.map((entry) => entry.id));
    const nextPast = new Set(next.past.map((entry) => entry.id));
    const nextFuture = new Set(next.future.map((entry) => entry.id));
    const undone = [...previousPast].some((id) => !nextPast.has(id) && nextFuture.has(id));
    const redone = [...previousFuture].some((id) => nextPast.has(id) && !nextFuture.has(id));
    return undone || redone;
}

undoHistoryStore.subscribe((next) => {
    const previous = previousUndoHistory;
    previousUndoHistory = next;
    if (historyNavigated(previous, next)) {
        undoNavigationEpoch += 1;
    }
});

function parameterKey(deviceId: string, paramId: keyof GlutenPatch): string {
    return `${deviceId}:${paramId}`;
}

type LinkedWrites = ReturnType<typeof planStoredLinkedParameterWrites>['writes'];

type GlutenLinkedWrite = {
    paramId: GlutenLinkedParamId;
    engine: number;
};

function glutenLinkedWrites(writes: LinkedWrites): GlutenLinkedWrite[] {
    return writes.flatMap(({ paramId, engine }) => {
        if (!isGlutenParamId(paramId)) {
            return [];
        }
        return [{ paramId, engine }];
    });
}

function rememberParameterPreview(deviceId: string, paramId: keyof GlutenPatch, preview?: number): void {
    const key = parameterKey(deviceId, paramId);
    if (preview === undefined) {
        latestParameterPreview.delete(key);
        return;
    }
    latestParameterPreview.set(key, preview);
}

function noteParameterMove(deviceId: string, paramId: keyof GlutenPatch, preview?: number): void {
    const key = parameterKey(deviceId, paramId);
    latestParameterMove.set(key, (latestParameterMove.get(key) ?? 0) + 1);
    rememberParameterPreview(deviceId, paramId, preview);
    latestMoveUndoEpoch.set(key, undoNavigationEpoch);
}

function previewParameter(deviceId: string, paramId: keyof GlutenPatch, value: number): void {
    previewParam(parameterKey(deviceId, paramId), { deviceId, key: paramId, value });
}

function applyLinkedPanelValues(deviceId: string, writes: readonly GlutenLinkedWrite[]): void {
    for (const { paramId, engine } of writes) {
        noteParameterMove(deviceId, paramId, engine);
        if (
            paramId === GLUTEN_PARAM_IDS.threshold ||
            paramId === GLUTEN_PARAM_IDS.ratio ||
            paramId === GLUTEN_PARAM_IDS.vcaCharacter
        ) {
            setGlutenParam(deviceId, paramId, engine);
        }
    }
}

function latestMoveOf(deviceId: string, paramId: keyof GlutenPatch): number {
    return latestParameterMove.get(parameterKey(deviceId, paramId)) ?? 0;
}

function holdParameterMove(deviceId: string, paramId: keyof GlutenPatch): void {
    const key = parameterKey(deviceId, paramId);
    parameterMoveHolders.set(key, (parameterMoveHolders.get(key) ?? 0) + 1);
}

function releaseParameterMove(deviceId: string, paramId: keyof GlutenPatch): void {
    const key = parameterKey(deviceId, paramId);
    const remaining = (parameterMoveHolders.get(key) ?? 1) - 1;
    if (remaining > 0) {
        parameterMoveHolders.set(key, remaining);
        return;
    }
    parameterMoveHolders.delete(key);
    latestParameterMove.delete(key);
    latestParameterPreview.delete(key);
    latestMoveUndoEpoch.delete(key);
}

type SettledParameterMove = {
    paramId: keyof GlutenPatch;
    value: number;
    sequence: number;
};

function movesForCommit(
    deviceId: string,
    key: keyof GlutenPatch,
    encodedValue: number,
    linkedWrites: readonly GlutenLinkedWrite[]
): SettledParameterMove[] {
    return [
        {
            paramId: key,
            value: encodedValue,
            sequence: latestMoveOf(deviceId, key),
        },
        ...linkedWrites.map(({ paramId, engine }) => ({
            paramId,
            value: engine,
            sequence: latestMoveOf(deviceId, paramId),
        })),
    ];
}

function settleLatestMove(
    deviceId: string,
    move: SettledParameterMove,
    resting: RestingGlutenValue,
    committed: boolean
): void {
    rememberParameterPreview(deviceId, move.paramId, resting.encoded);
    if (Object.is(resting.encoded, move.value)) {
        if (!committed) {
            previewParameter(deviceId, move.paramId, resting.encoded);
        }
        return;
    }
    setGlutenParam(deviceId, move.paramId, resting.panel);
    previewParameter(deviceId, move.paramId, resting.encoded);
}

function newestMoveSurvivedUndo(deviceId: string, paramId: keyof GlutenPatch): boolean {
    return Object.is(latestMoveUndoEpoch.get(parameterKey(deviceId, paramId)), undoNavigationEpoch);
}

function reapplyNewerPreviews(deviceId: string, moves: readonly SettledParameterMove[]): void {
    for (const move of moves) {
        if (Object.is(latestMoveOf(deviceId, move.paramId), move.sequence)) {
            continue;
        }
        const preview = latestParameterPreview.get(parameterKey(deviceId, move.paramId));
        if (preview === undefined) {
            continue;
        }
        if (!newestMoveSurvivedUndo(deviceId, move.paramId)) {
            continue;
        }
        previewParameter(deviceId, move.paramId, preview);
    }
}

/** Put back what the project still holds where a commit left a parameter on the value it previewed. */
function restoreSettledMove(deviceId: string, moves: readonly SettledParameterMove[], committed: boolean): void {
    const target = bridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    for (const move of moves) {
        if (!Object.is(latestMoveOf(deviceId, move.paramId), move.sequence)) {
            continue;
        }
        const resting = restingGlutenValue(deviceId, move.paramId);
        if (resting === undefined) {
            continue;
        }
        settleLatestMove(deviceId, move, resting, committed);
    }
    reapplyNewerPreviews(deviceId, moves);
}

/**
 * Move one Gluten parameter, splitting the gesture from its commit.
 *
 * **A drag is one edit, not ninety.** `RotaryKnob` calls `onChange(value, true)`
 * on every pointer-move that crosses a step (`RotaryKnob.tsx:305`) and once more
 * with `false` on release (`:189`). Until now every one of those went to
 * `persistDeviceParam`, which writes `trackStore` directly — outside
 * `executeAppAction`, so the whole sweep produced no undo entry at all while
 * still writing project truth once per animation frame.
 *
 * The transient half now drives only the engine, through the same rAF batcher as
 * before, so the compressor still responds under the user's thumb and project
 * truth is untouched. The commit half dispatches `setDeviceParameter` through
 * `executeAppAction`, which is what puts the move inside an Automerge
 * transaction and on the undo stack. `setDeviceParameter` itself clamps to the
 * declared range, calls `updateDeviceParam`, lands the value on
 * `Device.parameterValues` and records automation when the transport is in a
 * write mode — everything the old flush did, plus history.
 *
 * `handleSetDeviceParameter.describe()` runs *before* the write
 * (`executeAppAction.ts:90-92`) and snapshots the current stored value as its
 * `inverseAction`. Because the transient half no longer persists, that snapshot
 * is the value from before the gesture began rather than the second-to-last drag
 * sample — which is what makes one undo restore the whole sweep.
 *
 * Cost per gesture: one action, one Automerge transaction, one undo entry, and
 * strictly fewer project-truth writes during the drag than before.
 *
 * The pending preview is cancelled on commit: a rAF scheduled by the last
 * pointer-move would otherwise fire after the action and push a stale value back
 * into the engine, leaving audio and project truth disagreeing.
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

    const encodedValue = encodeGlutenValue(key, value);
    noteParameterMove(deviceId, key, encodedValue ?? undefined);
    setGlutenParam(deviceId, key, value);
    if (encodedValue === null) {
        return;
    }

    // Amount sets Threshold and Ratio along with it, and VCA type sets Color,
    // so the panel moves them too. Back at the saved source they show, and
    // play, the saved ones.
    const linked = planStoredLinkedParameterWrites(deviceId, key, encodedValue);
    const linkedWrites = glutenLinkedWrites(linked.writes);
    applyLinkedPanelValues(deviceId, linkedWrites);

    const compositeKey = `${deviceId}:${key}`;
    const entry = { deviceId, key, value: encodedValue, linked: linked.writes };
    if (isTransient) {
        // An undo before the frame restores the saved value and the engine; this preview is then stale.
        const savedAtGesture = savedGlutenValue(deviceId, key);
        const undoEpochAtGesture = undoNavigationEpoch;
        paramBatcher.schedule(compositeKey, entry, (scheduledKey, scheduled) => {
            if (
                Object.is(savedGlutenValue(deviceId, key), savedAtGesture) &&
                Object.is(undoEpochAtGesture, undoNavigationEpoch)
            ) {
                previewParam(scheduledKey, scheduled);
            }
        });
        return;
    }

    paramBatcher.cancel(compositeKey);
    // A gesture that ends where the project rests writes nothing, so the engine comes back from
    // the last preview here. Writing an unsaved default would derive over the values that play.
    // While an earlier commit is still saving, where the project rests is about to move.
    const restsAtProjectValue =
        linked.writes.length > 0 ? !linked.changesProject : savedGlutenValue(deviceId, key) === encodedValue;
    if (restsAtProjectValue && !parameterMoveHolders.has(compositeKey)) {
        previewParam(compositeKey, entry);
        return;
    }

    const moves = movesForCommit(deviceId, key, encodedValue, linkedWrites);
    const receipt = { committed: false };
    const commit = bridgeDeps.executeUserAppAction(
        {
            type: 'setDeviceParameter',
            payload: { deviceId: target.deviceId, paramId: key, value: encodedValue },
        },
        {
            onCommitted: () => {
                receipt.committed = true;
            },
        }
    );
    for (const move of moves) {
        holdParameterMove(deviceId, move.paramId);
    }
    function settleMove(): void {
        try {
            restoreSettledMove(deviceId, moves, receipt.committed);
        } finally {
            for (const move of moves) {
                releaseParameterMove(deviceId, move.paramId);
            }
        }
    }
    void commit.finally(settleMove);
}

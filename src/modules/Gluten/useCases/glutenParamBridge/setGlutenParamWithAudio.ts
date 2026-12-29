import { planStoredLinkedParameterWrites } from '#/modules/Arrangement/useCases';
import { undoNavigationStore } from '#/modules/Command/stores';
import { type AppAction } from '#/utils/handlerContract';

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

/** Pending direct commits holding each exact move sequence of a parameter. */
const directMoveHolders = new Map<string, Map<number, number>>();

/** The replay epoch when the newest move of each parameter was made. */
const latestMoveTruthRevision = new Map<string, number>();

/** The replay epoch when a history replay last changed a parameter's project truth. */
const parameterTruthReplayRevision = new Map<string, number>();

type TrackedParameterTruth = {
    deviceId: string;
    paramId: keyof GlutenPatch;
    value: number | undefined;
};

/** The parameter behind each newest move, so a replay can compare its project truth. */
const trackedParameters = new Map<string, { deviceId: string; paramId: keyof GlutenPatch }>();

/** Project truth of tracked parameters during the active history replay. */
const parameterTruthBeforeReplay = new Map<string, TrackedParameterTruth>();

let parameterTruthRevisionCounter = 0;
let replayTruthTracking = false;

type ParameterMoveRecord = {
    sequence: number;
    preview: number | undefined;
    truthRevision: number;
    /** The source gesture that previewed this parameter as a linked value. */
    gestureId: number | null;
};

type ParameterMoveHistory = {
    moves: ParameterMoveRecord[];
};

/** Moves that may still be retracted when the source gesture ends without a commit. */
const parameterMoveHistory = new Map<string, ParameterMoveHistory>();

/** Linked targets each open source gesture has moved. */
const gestureLinkedTargets = new Map<number, Set<string>>();
const openSourceGestures = new Map<string, number>();
let nextGestureId = 0;

/** Commit settlements that finished while a history replay was in flight. */
const pendingSettlements: Array<() => void> = [];

function parameterKey(deviceId: string, paramId: keyof GlutenPatch): string {
    return `${deviceId}:${paramId}`;
}

function navigationIsActive(): boolean {
    return (undoNavigationStore.value?.active ?? 0) > 0;
}

function snapshotTrackedParameterTruth(): void {
    for (const key of latestParameterMove.keys()) {
        const target = trackedParameters.get(key);
        if (target === undefined) {
            continue;
        }
        parameterTruthBeforeReplay.set(key, {
            ...target,
            value: savedGlutenValue(target.deviceId, target.paramId),
        });
    }
}

function recordReplayTruthChanges(): void {
    for (const [key, before] of parameterTruthBeforeReplay) {
        const value = savedGlutenValue(before.deviceId, before.paramId);
        if (Object.is(before.value, value)) {
            continue;
        }
        before.value = value;
        parameterTruthRevisionCounter += 1;
        parameterTruthReplayRevision.set(key, parameterTruthRevisionCounter);
    }
}

function trackReplayTruth(): void {
    if (navigationIsActive()) {
        if (!replayTruthTracking) {
            replayTruthTracking = true;
            parameterTruthBeforeReplay.clear();
            snapshotTrackedParameterTruth();
            return;
        }
        recordReplayTruthChanges();
        return;
    }
    if (!replayTruthTracking) {
        return;
    }
    recordReplayTruthChanges();
    replayTruthTracking = false;
    parameterTruthBeforeReplay.clear();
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

type SourceCommitPayload = Extract<AppAction, { type: 'setDeviceParameter' }>['payload'];

function sourceCommitPayload(
    deviceId: string,
    paramId: keyof GlutenPatch,
    value: number,
    restsAtProjectValue: boolean
): SourceCommitPayload {
    const payload: SourceCommitPayload = { deviceId, paramId, value };
    if (restsAtProjectValue) {
        payload.skipLinkedParameters = true;
    }
    return payload;
}

function rememberParameterPreview(deviceId: string, paramId: keyof GlutenPatch, preview?: number): void {
    const key = parameterKey(deviceId, paramId);
    if (preview === undefined) {
        latestParameterPreview.delete(key);
        return;
    }
    latestParameterPreview.set(key, preview);
}

function noteParameterMove(
    deviceId: string,
    paramId: keyof GlutenPatch,
    preview?: number,
    gestureId: number | null = null
): void {
    const key = parameterKey(deviceId, paramId);
    const sequence = (latestParameterMove.get(key) ?? 0) + 1;
    latestParameterMove.set(key, sequence);
    rememberParameterPreview(deviceId, paramId, preview);
    const truthRevision = parameterTruthRevisionCounter;
    latestMoveTruthRevision.set(key, truthRevision);
    trackedParameters.set(key, { deviceId, paramId });
    if (replayTruthTracking) {
        parameterTruthBeforeReplay.set(key, {
            deviceId,
            paramId,
            value: savedGlutenValue(deviceId, paramId),
        });
    }

    const history = parameterMoveHistory.get(key) ?? { moves: [] };
    history.moves.push({ sequence, preview, truthRevision, gestureId });
    parameterMoveHistory.set(key, history);
    if (gestureId !== null) {
        const targets = gestureLinkedTargets.get(gestureId) ?? new Set<string>();
        targets.add(key);
        gestureLinkedTargets.set(gestureId, targets);
    }
}

function previewParameter(deviceId: string, paramId: keyof GlutenPatch, value: number): void {
    previewParam(parameterKey(deviceId, paramId), { deviceId, key: paramId, value });
}

function applyLinkedPanelValues(deviceId: string, writes: readonly GlutenLinkedWrite[], gestureId: number): void {
    for (const { paramId, engine } of writes) {
        noteParameterMove(deviceId, paramId, engine, gestureId);
        if (
            paramId === GLUTEN_PARAM_IDS.threshold ||
            paramId === GLUTEN_PARAM_IDS.ratio ||
            paramId === GLUTEN_PARAM_IDS.vcaCharacter
        ) {
            setGlutenParam(deviceId, paramId, engine);
        }
    }
}

function openGesture(sourceKey: string): number {
    const existing = openSourceGestures.get(sourceKey);
    if (existing !== undefined) {
        return existing;
    }
    const gestureId = ++nextGestureId;
    openSourceGestures.set(sourceKey, gestureId);
    return gestureId;
}

function closeGesture(sourceKey: string): void {
    const gestureId = openSourceGestures.get(sourceKey);
    if (gestureId === undefined) {
        return;
    }
    openSourceGestures.delete(sourceKey);
    gestureLinkedTargets.delete(gestureId);
}

function setLatestMoveFromHistory(key: string, history: ParameterMoveHistory): void {
    const latest = history.moves[history.moves.length - 1];
    if (latest === undefined) {
        latestParameterMove.delete(key);
        latestParameterPreview.delete(key);
        latestMoveTruthRevision.delete(key);
        return;
    }
    latestParameterMove.set(key, latest.sequence);
    if (latest.preview === undefined) {
        latestParameterPreview.delete(key);
    } else {
        latestParameterPreview.set(key, latest.preview);
    }
    latestMoveTruthRevision.set(key, latest.truthRevision);
}

/** Drop the linked previews this source gesture made before it settles at project truth. */
function withdrawGestureLinkedMoves(gestureId: number): void {
    const targets = gestureLinkedTargets.get(gestureId);
    if (targets === undefined) {
        return;
    }
    for (const key of targets) {
        const history = parameterMoveHistory.get(key);
        if (history === undefined) {
            continue;
        }
        history.moves = history.moves.filter((move) => move.gestureId !== gestureId);
        if (history.moves.length === 0) {
            parameterMoveHistory.delete(key);
            setLatestMoveFromHistory(key, history);
            continue;
        }
        setLatestMoveFromHistory(key, history);
    }
    gestureLinkedTargets.delete(gestureId);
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
    latestMoveTruthRevision.delete(key);
    parameterMoveHistory.delete(key);
}

function holdDirectMove(deviceId: string, paramId: keyof GlutenPatch, sequence: number): void {
    const key = parameterKey(deviceId, paramId);
    const holders = directMoveHolders.get(key) ?? new Map<number, number>();
    holders.set(sequence, (holders.get(sequence) ?? 0) + 1);
    directMoveHolders.set(key, holders);
}

function releaseDirectMove(deviceId: string, paramId: keyof GlutenPatch, sequence: number): void {
    const key = parameterKey(deviceId, paramId);
    const holders = directMoveHolders.get(key);
    if (holders === undefined) {
        return;
    }
    const remaining = (holders.get(sequence) ?? 1) - 1;
    if (remaining > 0) {
        holders.set(sequence, remaining);
        return;
    }
    holders.delete(sequence);
    if (holders.size === 0) {
        directMoveHolders.delete(key);
    }
}

/** Whether a pending direct commit owns the newest move this source gesture has not previewed. */
function pendingDirectMoveOwns(deviceId: string, paramId: keyof GlutenPatch, gestureId: number): boolean {
    const key = parameterKey(deviceId, paramId);
    const move = parameterMoveHistory
        .get(key)
        ?.moves.findLast(({ gestureId: previewGestureId }) => previewGestureId !== gestureId);
    if (move === undefined) {
        return false;
    }
    return (directMoveHolders.get(key)?.get(move.sequence) ?? 0) > 0;
}

type RestingSourceInput = {
    deviceId: string;
    key: keyof GlutenPatch;
    encodedValue: number;
    gestureId: number;
    linked: ReturnType<typeof planStoredLinkedParameterWrites>;
    linkedWrites: readonly GlutenLinkedWrite[];
};

function classifyRestingSource({
    deviceId,
    key,
    encodedValue,
    gestureId,
    linked,
    linkedWrites,
}: RestingSourceInput): { restsAtProjectValue: boolean; pendingDirectTargets: Set<GlutenLinkedParamId> } {
    const restingSource =
        linked.writes.length > 0 ? !linked.changesProject : savedGlutenValue(deviceId, key) === encodedValue;
    const pendingDirectTargets = new Set(
        linkedWrites
            .filter(({ paramId }) => pendingDirectMoveOwns(deviceId, paramId, gestureId))
            .map(({ paramId }) => paramId)
    );
    return {
        restsAtProjectValue:
            restingSource && (!parameterMoveHolders.has(parameterKey(deviceId, key)) || pendingDirectTargets.size > 0),
        pendingDirectTargets,
    };
}

type SettledParameterMove = {
    paramId: keyof GlutenPatch;
    sequence: number;
};

function movesForCommit(
    deviceId: string,
    key: keyof GlutenPatch,
    linkedWrites: readonly GlutenLinkedWrite[]
): SettledParameterMove[] {
    return [
        {
            paramId: key,
            sequence: latestMoveOf(deviceId, key),
        },
        ...linkedWrites.map(({ paramId }) => ({
            paramId,
            sequence: latestMoveOf(deviceId, paramId),
        })),
    ];
}

function holdCommitMoves(deviceId: string, key: keyof GlutenPatch, moves: readonly SettledParameterMove[]): void {
    for (const move of moves) {
        holdParameterMove(deviceId, move.paramId);
        if (move.paramId === key) {
            holdDirectMove(deviceId, key, move.sequence);
        }
    }
}

function releaseCommitMoves(deviceId: string, key: keyof GlutenPatch, moves: readonly SettledParameterMove[]): void {
    for (const move of moves) {
        if (move.paramId === key) {
            releaseDirectMove(deviceId, key, move.sequence);
        }
        releaseParameterMove(deviceId, move.paramId);
    }
}

function settleLatestMove(deviceId: string, move: SettledParameterMove, resting: RestingGlutenValue): void {
    rememberParameterPreview(deviceId, move.paramId, resting.encoded);
    // A newer transient can have changed the panel after this move was recorded.
    // Reading project truth here makes the settled panel and engine agree whether
    // the commit succeeded, was refused, or landed after a navigation.
    setGlutenParam(deviceId, move.paramId, resting.panel);
    previewParameter(deviceId, move.paramId, resting.encoded);
}

function newestMoveSurvivedReplay(deviceId: string, paramId: keyof GlutenPatch): boolean {
    const key = parameterKey(deviceId, paramId);
    const moveRevision = latestMoveTruthRevision.get(key);
    if (moveRevision === undefined) {
        return false;
    }
    const replayRevision = parameterTruthReplayRevision.get(key);
    return replayRevision === undefined || moveRevision >= replayRevision;
}

function restoreParameterFromTruth(deviceId: string, paramId: keyof GlutenPatch): void {
    const resting = restingGlutenValue(deviceId, paramId);
    if (resting === undefined) {
        return;
    }
    rememberParameterPreview(deviceId, paramId, resting.encoded);
    setGlutenParam(deviceId, paramId, resting.panel);
    previewParameter(deviceId, paramId, resting.encoded);
}

function reconcilePreviewDecision(deviceId: string, paramId: keyof GlutenPatch): void {
    if (latestMoveOf(deviceId, paramId) === 0) {
        return;
    }
    const key = parameterKey(deviceId, paramId);
    if (!newestMoveSurvivedReplay(deviceId, paramId)) {
        restoreParameterFromTruth(deviceId, paramId);
        return;
    }
    const preview = latestParameterPreview.get(key);
    if (preview !== undefined) {
        previewParameter(deviceId, paramId, preview);
    }
}

function drainPendingSettlements(): void {
    // Draining runs a settlement's whole restore and release, so a replay's
    // outcome is known before any move is forgotten.
    while (!navigationIsActive() && pendingSettlements.length > 0) {
        const settle = pendingSettlements.shift();
        settle?.();
    }
}

function reapplyNewerPreviews(deviceId: string, moves: readonly SettledParameterMove[]): void {
    for (const move of moves) {
        if (Object.is(latestMoveOf(deviceId, move.paramId), move.sequence)) {
            continue;
        }
        reconcilePreviewDecision(deviceId, move.paramId);
    }
}

/** Put back what the project still holds where a commit left a parameter on the value it previewed. */
function restoreSettledMove(deviceId: string, moves: readonly SettledParameterMove[]): void {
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
        settleLatestMove(deviceId, move, resting);
    }
    reapplyNewerPreviews(deviceId, moves);
}

undoNavigationStore.subscribe(() => {
    trackReplayTruth();
    drainPendingSettlements();
});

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

    const compositeKey = `${deviceId}:${key}`;
    const encodedValue = encodeGlutenValue(key, value);
    noteParameterMove(deviceId, key, encodedValue ?? undefined);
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
        // An undo before the frame restores the saved value and the engine; this preview is then stale.
        const savedAtGesture = savedGlutenValue(deviceId, key);
        paramBatcher.schedule(compositeKey, entry, (scheduledKey, scheduled) => {
            if (Object.is(savedGlutenValue(deviceId, key), savedAtGesture)) {
                previewParam(scheduledKey, scheduled);
            }
        });
        return;
    }

    paramBatcher.cancel(compositeKey);
    // A gesture that ends where the project rests writes nothing, so the engine comes back from
    // the last preview here. Writing an unsaved default would derive over the values that play.
    // While an earlier source commit is still saving, where the project rests is about to move,
    // unless that earlier source would overwrite a newer direct target commit.
    const { restsAtProjectValue, pendingDirectTargets } = classifyRestingSource({
        deviceId,
        key,
        encodedValue,
        gestureId,
        linked,
        linkedWrites,
    });
    let linkedWritesForCommit = linkedWrites;
    if (restsAtProjectValue) {
        // A resting source writes nothing. Its transient linked previews must not outrank a pending
        // direct commit on one of those targets; that commit restores the target from post-commit truth.
        withdrawGestureLinkedMoves(gestureId);
        linkedWritesForCommit = linkedWrites.filter(({ paramId }) => !pendingDirectTargets.has(paramId));
        applyLinkedPanelValues(deviceId, linkedWritesForCommit, gestureId);
        closeGesture(compositeKey);
        if (!parameterMoveHolders.has(compositeKey)) {
            previewParam(compositeKey, { ...entry, linked: linkedWritesForCommit });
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
    function settleMove(): void {
        // Settling now would release this move and any newer preview before the
        // replay says whether project truth moved past them.
        if (navigationIsActive()) {
            pendingSettlements.push(settleMove);
            return;
        }
        try {
            restoreSettledMove(deviceId, moves);
        } finally {
            releaseCommitMoves(deviceId, key, moves);
        }
    }
    void commit.finally(settleMove);
}

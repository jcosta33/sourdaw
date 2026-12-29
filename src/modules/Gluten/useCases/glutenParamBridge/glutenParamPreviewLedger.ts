import { undoNavigationStore } from '#/modules/Command/stores';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { createFlushHandlers } from './createFlushHandlers';
import { bridgeDeps, type GlutenBatchEntry, paramBatcher } from './helpers';
import { type GlutenLinkedParamId } from './isGlutenParamId';
import { restingGlutenValue } from './restingGlutenValue';

const { previewParam } = createFlushHandlers(bridgeDeps);

type GlutenPatchKey = keyof GlutenPatch;
type GlutenPatchValue = GlutenPatch[GlutenPatchKey];

export type GlutenLinkedParamWrite = { paramId: GlutenLinkedParamId; engine: number };

export type GlutenCommitMove = { paramId: GlutenPatchKey; sequence: number };

type ParameterPreview = { panel: GlutenPatchValue; engine: number };

export type ParameterMove = {
    sequence: number;
    preview: ParameterPreview | undefined;
    truthRevision: number;
    truthEncoded: number | undefined;
    gestureId: number | null;
};

type ParameterEntry = {
    deviceId: string;
    paramId: GlutenPatchKey;
    nextSequence: number;
    moves: ParameterMove[];
    commitHolders: number;
    directHolders: Map<number, number>;
    lastReplayRevision: number | undefined;
};

type TrackedTruth = { deviceId: string; paramId: GlutenPatchKey; encoded: number | undefined };

type GestureSource = { deviceId: string; paramId: GlutenPatchKey; sequence: number };

type GestureTarget = { deviceId: string; paramId: GlutenPatchKey };

type ScheduledMove = ParameterMove & { paramId: GlutenPatchKey; engine: number };

type PendingSettlement = { deviceId: string; settle: () => void };

let entries = new Map<string, ParameterEntry>();
let truthBeforeReplay = new Map<string, TrackedTruth>();
const gestureLinkedTargets = new Map<number, Set<string>>();
const gestureSources = new Map<number, GestureSource>();
const openSourceGestures = new Map<string, number>();
let pendingSettlements: PendingSettlement[] = [];

let nextGestureId = 0;
let truthRevisionCounter = 0;
let replayTruthTracking = false;
let replayStartRevision = 0;

function parameterKey(deviceId: string, paramId: GlutenPatchKey): string {
    return `${deviceId}:${paramId}`;
}

function gestureIsOpen(gestureId: number): boolean {
    return [...openSourceGestures.values()].includes(gestureId);
}

function entryFor(deviceId: string, paramId: GlutenPatchKey): ParameterEntry {
    const key = parameterKey(deviceId, paramId);
    const existing = entries.get(key);
    if (existing !== undefined) {
        return existing;
    }
    const entry: ParameterEntry = {
        deviceId,
        paramId,
        nextSequence: 0,
        moves: [],
        commitHolders: 0,
        directHolders: new Map(),
        lastReplayRevision: undefined,
    };
    entries.set(key, entry);
    return entry;
}

function effectiveTruth(deviceId: string, paramId: GlutenPatchKey): number | undefined {
    return restingGlutenValue(deviceId, paramId)?.encoded;
}

function movesSurviveReplay(entry: ParameterEntry, move: ParameterMove): boolean {
    return entry.lastReplayRevision === undefined || move.truthRevision >= entry.lastReplayRevision;
}

function entryHasSurvivingLivePreview(deviceId: string, paramId: GlutenPatchKey, entry: ParameterEntry): boolean {
    const latest = entry.moves.at(-1);
    if (latest === undefined || latest.preview === undefined || !movesSurviveReplay(entry, latest)) {
        return false;
    }
    const key = parameterKey(deviceId, paramId);
    const open = latest.gestureId === null ? openSourceGestures.has(key) : gestureIsOpen(latest.gestureId);
    return open || entry.commitHolders > 0;
}

function navigationIsActive(): boolean {
    return (undoNavigationStore.value?.active ?? 0) > 0;
}

function currentNavigationRevision(): number {
    return undoNavigationStore.value?.revision ?? 0;
}

function previewSingle(deviceId: string, paramId: GlutenPatchKey, engine: number): void {
    previewParam(parameterKey(deviceId, paramId), { deviceId, key: paramId, value: engine });
}

function setPanelValue(deviceId: string, paramId: GlutenPatchKey, panel: GlutenPatchValue): void {
    setGlutenParam(deviceId, paramId, panel);
}

function noteParameterMove<Key extends GlutenPatchKey>(input: {
    deviceId: string;
    paramId: Key;
    panel: GlutenPatch[Key];
    engine: number | undefined;
    gestureId?: number | null;
}): ParameterMove {
    const { deviceId, paramId, panel, engine, gestureId = null } = input;
    const entry = entryFor(deviceId, paramId);
    const sequence = entry.nextSequence + 1;
    entry.nextSequence = sequence;
    const truthEncoded = effectiveTruth(deviceId, paramId);
    const move: ParameterMove = {
        sequence,
        preview: engine === undefined ? undefined : { panel, engine },
        truthRevision: truthRevisionCounter,
        truthEncoded,
        gestureId,
    };
    entry.moves.push(move);

    const key = parameterKey(deviceId, paramId);
    if (replayTruthTracking) {
        truthBeforeReplay.set(key, { deviceId, paramId, encoded: truthEncoded });
    }
    if (gestureId !== null) {
        const targets = gestureLinkedTargets.get(gestureId) ?? new Set<string>();
        targets.add(key);
        gestureLinkedTargets.set(gestureId, targets);
    }
    return move;
}

function applyLinkedPanelValues(
    deviceId: string,
    writes: readonly GlutenLinkedParamWrite[],
    gestureId: number
): void {
    for (const { paramId, engine } of writes) {
        noteParameterMove({ deviceId, paramId, panel: engine, engine, gestureId });
        if (
            paramId === GLUTEN_PARAM_IDS.threshold ||
            paramId === GLUTEN_PARAM_IDS.ratio ||
            paramId === GLUTEN_PARAM_IDS.vcaCharacter
        ) {
            setPanelValue(deviceId, paramId, engine);
        }
    }
}

function openGesture(sourceKey: string, source: GestureSource): number {
    const gestureId = openSourceGestures.get(sourceKey) ?? ++nextGestureId;
    openSourceGestures.set(sourceKey, gestureId);
    gestureSources.set(gestureId, source);
    return gestureId;
}

function closeGesture(sourceKey: string): void {
    openSourceGestures.delete(sourceKey);
}

function removeGestureTargetMoves(gestureId: number): GestureTarget[] {
    const targets = gestureLinkedTargets.get(gestureId);
    if (targets === undefined) {
        return [];
    }
    const source = gestureSources.get(gestureId);
    const sourceKey = source === undefined ? undefined : parameterKey(source.deviceId, source.paramId);
    const affected: GestureTarget[] = [];
    for (const key of targets) {
        if (key === sourceKey) {
            continue;
        }
        const entry = entries.get(key);
        if (entry === undefined) {
            continue;
        }
        entry.moves = entry.moves.filter((move) => move.gestureId !== gestureId);
        affected.push({ deviceId: entry.deviceId, paramId: entry.paramId });
    }
    return affected;
}

function abandonGesture(deviceId: string, paramId: GlutenPatchKey): void {
    const key = parameterKey(deviceId, paramId);
    const gestureId = openSourceGestures.get(key);
    if (gestureId === undefined) {
        return;
    }
    paramBatcher.cancel(key);
    const affected = removeGestureTargetMoves(gestureId);
    openSourceGestures.delete(key);
    pruneUnheldMoves(deviceId, paramId);
    for (const target of affected) {
        pruneUnheldMoves(target.deviceId, target.paramId);
    }
}

function protectedLinkedTargets(
    deviceId: string,
    linkedWrites: readonly GlutenLinkedParamWrite[],
    currentGestureId: number
): Set<GlutenLinkedParamId> {
    const targets = new Set<GlutenLinkedParamId>();
    for (const { paramId } of linkedWrites) {
        const key = parameterKey(deviceId, paramId);
        const entry = entries.get(key);
        if (entry === undefined) {
            continue;
        }
        const latestOther = entry.moves.findLast((move) => move.gestureId !== currentGestureId);
        const delegatedGesture =
            latestOther !== undefined &&
            latestOther.preview !== undefined &&
            latestOther.gestureId !== null &&
            movesSurviveReplay(entry, latestOther) &&
            gestureIsOpen(latestOther.gestureId);
        if (entry.directHolders.size > 0 || openSourceGestures.has(key) || delegatedGesture) {
            targets.add(paramId);
        }
    }
    return targets;
}

function hasCommitHolder(deviceId: string, paramId: GlutenPatchKey): boolean {
    return (entries.get(parameterKey(deviceId, paramId))?.commitHolders ?? 0) > 0;
}

function movesForCommit(
    deviceId: string,
    key: GlutenPatchKey,
    linkedWrites: readonly GlutenLinkedParamWrite[]
): GlutenCommitMove[] {
    const moves: GlutenCommitMove[] = [];
    const source = entries.get(parameterKey(deviceId, key))?.moves.at(-1);
    if (source !== undefined) {
        moves.push({ paramId: key, sequence: source.sequence });
    }
    for (const { paramId } of linkedWrites) {
        const target = entries.get(parameterKey(deviceId, paramId))?.moves.at(-1);
        if (target !== undefined) {
            moves.push({ paramId, sequence: target.sequence });
        }
    }
    return moves;
}

function holdCommitMoves(deviceId: string, key: GlutenPatchKey, moves: readonly GlutenCommitMove[]): void {
    for (const move of moves) {
        const entry = entryFor(deviceId, move.paramId);
        entry.commitHolders += 1;
        if (move.paramId === key) {
            entry.directHolders.set(move.sequence, (entry.directHolders.get(move.sequence) ?? 0) + 1);
        }
    }
}

function hasOpenGesture(entry: ParameterEntry, key: string): boolean {
    return (
        openSourceGestures.has(key) ||
        entry.moves.some((move) => move.gestureId !== null && gestureIsOpen(move.gestureId))
    );
}

function pruneIfUnheld(entry: ParameterEntry, key: string): void {
    if (entry.commitHolders > 0 || hasOpenGesture(entry, key)) {
        return;
    }
    entry.moves = [];
}

function releaseCommitMove(deviceId: string, key: GlutenPatchKey, move: GlutenCommitMove): void {
    const entry = entries.get(parameterKey(deviceId, move.paramId));
    if (entry === undefined) {
        return;
    }
    if (move.paramId === key) {
        const remaining = (entry.directHolders.get(move.sequence) ?? 1) - 1;
        if (remaining > 0) {
            entry.directHolders.set(move.sequence, remaining);
        } else {
            entry.directHolders.delete(move.sequence);
        }
    }
    entry.commitHolders = Math.max(0, entry.commitHolders - 1);
    if (entry.commitHolders === 0) {
        pruneIfUnheld(entry, parameterKey(deviceId, move.paramId));
    }
}

function releaseCommitMoves(deviceId: string, key: GlutenPatchKey, moves: readonly GlutenCommitMove[]): void {
    for (const move of moves) {
        releaseCommitMove(deviceId, key, move);
    }
}

function pruneUnheldMoves(deviceId: string, paramId: GlutenPatchKey): void {
    const key = parameterKey(deviceId, paramId);
    const entry = entries.get(key);
    if (entry !== undefined) {
        pruneIfUnheld(entry, key);
    }
}

function restoreParameterFromTruth(deviceId: string, paramId: GlutenPatchKey): void {
    const resting = restingGlutenValue(deviceId, paramId);
    if (resting === undefined) {
        return;
    }
    const latest = entries.get(parameterKey(deviceId, paramId))?.moves.at(-1);
    if (latest !== undefined) {
        latest.preview = { panel: resting.panel, engine: resting.encoded };
        latest.truthEncoded = resting.encoded;
    }
    setPanelValue(deviceId, paramId, resting.panel);
    previewSingle(deviceId, paramId, resting.encoded);
}

function reconcilePreviewDecision(deviceId: string, paramId: GlutenPatchKey): void {
    const entry = entries.get(parameterKey(deviceId, paramId));
    const latest = entry?.moves.at(-1);
    if (entry === undefined || latest === undefined) {
        return;
    }
    if (!movesSurviveReplay(entry, latest)) {
        restoreParameterFromTruth(deviceId, paramId);
        return;
    }
    if (latest.preview !== undefined) {
        setPanelValue(deviceId, paramId, latest.preview.panel);
        previewSingle(deviceId, paramId, latest.preview.engine);
    }
}

function reconcileGestureTarget(deviceId: string, paramId: GlutenPatchKey): void {
    const entry = entries.get(parameterKey(deviceId, paramId));
    if (entry !== undefined && entryHasSurvivingLivePreview(deviceId, paramId, entry)) {
        const latest = entry.moves.at(-1);
        if (latest?.preview !== undefined) {
            setPanelValue(deviceId, paramId, latest.preview.panel);
            previewSingle(deviceId, paramId, latest.preview.engine);
        }
        return;
    }
    restoreParameterFromTruth(deviceId, paramId);
}

function reapplyNewerPreviews(deviceId: string, moves: readonly GlutenCommitMove[]): void {
    for (const move of moves) {
        const latest = entries.get(parameterKey(deviceId, move.paramId))?.moves.at(-1);
        if (latest === undefined || latest.sequence !== move.sequence) {
            reconcilePreviewDecision(deviceId, move.paramId);
        }
    }
}

function restoreSettledMove(deviceId: string, moves: readonly GlutenCommitMove[]): void {
    const target = bridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    for (const move of moves) {
        const entry = entries.get(parameterKey(deviceId, move.paramId));
        const latest = entry?.moves.at(-1);
        if (latest === undefined || latest.sequence !== move.sequence) {
            continue;
        }
        const resting = restingGlutenValue(deviceId, move.paramId);
        if (resting === undefined) {
            continue;
        }
        latest.preview = { panel: resting.panel, engine: resting.encoded };
        latest.truthEncoded = resting.encoded;
        setPanelValue(deviceId, move.paramId, resting.panel);
        previewSingle(deviceId, move.paramId, resting.encoded);
    }
    reapplyNewerPreviews(deviceId, moves);
}

function settleCommit(
    deviceId: string,
    key: GlutenPatchKey,
    moves: readonly GlutenCommitMove[],
    reapplyParams: readonly GlutenPatchKey[] = []
): void {
    const settle = (): void => {
        try {
            restoreSettledMove(deviceId, moves);
            for (const paramId of reapplyParams) {
                reconcilePreviewDecision(deviceId, paramId);
            }
        } finally {
            releaseCommitMoves(deviceId, key, moves);
        }
    };
    if (navigationIsActive()) {
        pendingSettlements.push({ deviceId, settle });
        return;
    }
    settle();
}

function snapshotTrackedTruth(): void {
    for (const [key, entry] of entries) {
        if (entry.moves.length === 0) {
            continue;
        }
        truthBeforeReplay.set(key, {
            deviceId: entry.deviceId,
            paramId: entry.paramId,
            encoded: effectiveTruth(entry.deviceId, entry.paramId),
        });
    }
}

function invalidateGestureTargetsForSource(source: GestureTarget): GestureTarget[] {
    const affected = new Map<string, GestureTarget>();
    for (const [gestureId, owner] of gestureSources) {
        if (owner.deviceId !== source.deviceId || owner.paramId !== source.paramId) {
            continue;
        }
        for (const target of removeGestureTargetMoves(gestureId)) {
            affected.set(parameterKey(target.deviceId, target.paramId), target);
        }
    }
    return [...affected.values()];
}

function recordReplayTruthChanges(): void {
    const changed: GestureTarget[] = [];
    for (const [key, before] of truthBeforeReplay) {
        const encoded = effectiveTruth(before.deviceId, before.paramId);
        if (Object.is(before.encoded, encoded)) {
            continue;
        }
        before.encoded = encoded;
        truthRevisionCounter += 1;
        const entry = entries.get(key);
        if (entry !== undefined) {
            entry.lastReplayRevision = truthRevisionCounter;
        }
        changed.push({ deviceId: before.deviceId, paramId: before.paramId });
    }
    if (changed.length === 0) {
        return;
    }

    const affectedTargets = new Map<string, GestureTarget>();
    for (const source of changed) {
        for (const target of invalidateGestureTargetsForSource(source)) {
            affectedTargets.set(parameterKey(target.deviceId, target.paramId), target);
        }
    }
    for (const source of changed) {
        reconcilePreviewDecision(source.deviceId, source.paramId);
    }
    for (const target of affectedTargets.values()) {
        reconcileGestureTarget(target.deviceId, target.paramId);
    }
}

function reassertLivePreviewsAfterRevision(): void {
    for (const [key, before] of truthBeforeReplay) {
        const entry = entries.get(key);
        if (entry !== undefined && entryHasSurvivingLivePreview(before.deviceId, before.paramId, entry)) {
            const latest = entry.moves.at(-1);
            if (latest?.preview !== undefined) {
                setPanelValue(before.deviceId, before.paramId, latest.preview.panel);
                previewSingle(before.deviceId, before.paramId, latest.preview.engine);
            }
            continue;
        }
        restoreParameterFromTruth(before.deviceId, before.paramId);
    }
}

function trackReplayTruth(): void {
    if (navigationIsActive()) {
        if (!replayTruthTracking) {
            replayTruthTracking = true;
            replayStartRevision = currentNavigationRevision();
            truthBeforeReplay.clear();
            snapshotTrackedTruth();
            return;
        }
        recordReplayTruthChanges();
        return;
    }
    if (!replayTruthTracking) {
        return;
    }
    recordReplayTruthChanges();
    if (currentNavigationRevision() !== replayStartRevision) {
        reassertLivePreviewsAfterRevision();
    }
    replayTruthTracking = false;
    replayStartRevision = 0;
    truthBeforeReplay.clear();
}

function drainPendingSettlements(): void {
    while (!navigationIsActive() && pendingSettlements.length > 0) {
        pendingSettlements.shift()?.settle();
    }
}

function scheduledMoveIsCurrent(deviceId: string, scheduled: ScheduledMove): boolean {
    const entry = entries.get(parameterKey(deviceId, scheduled.paramId));
    const latest = entry?.moves.at(-1);
    if (entry === undefined || latest === undefined) {
        return false;
    }
    if (latest.sequence !== scheduled.sequence || latest.truthRevision !== scheduled.truthRevision) {
        return false;
    }
    if (!movesSurviveReplay(entry, latest)) {
        return false;
    }
    if (!Object.is(effectiveTruth(deviceId, scheduled.paramId), scheduled.truthEncoded)) {
        return false;
    }
    if (scheduled.gestureId === null) {
        return true;
    }
    const owner = gestureSources.get(scheduled.gestureId);
    if (owner === undefined) {
        return false;
    }
    const sourceEntry = entries.get(parameterKey(owner.deviceId, owner.paramId));
    const sourceMove = sourceEntry?.moves.at(-1);
    return (
        sourceEntry !== undefined &&
        sourceMove !== undefined &&
        sourceMove.sequence === owner.sequence &&
        movesSurviveReplay(sourceEntry, sourceMove)
    );
}

function scheduleTransientPreview(input: {
    deviceId: string;
    key: GlutenPatchKey;
    entry: GlutenBatchEntry;
    linkedWrites: readonly GlutenLinkedParamWrite[];
}): void {
    const scheduled: ScheduledMove[] = [];
    const capture = (paramId: GlutenPatchKey): void => {
        const latest = entries.get(parameterKey(input.deviceId, paramId))?.moves.at(-1);
        if (latest?.preview === undefined) {
            return;
        }
        scheduled.push({ ...latest, paramId, engine: latest.preview.engine });
    };
    capture(input.key);
    for (const { paramId } of input.linkedWrites) {
        capture(paramId);
    }

    paramBatcher.schedule(parameterKey(input.deviceId, input.key), input.entry, () => {
        for (const move of scheduled) {
            if (scheduledMoveIsCurrent(input.deviceId, move)) {
                previewSingle(input.deviceId, move.paramId, move.engine);
            }
        }
    });
}

function isGlutenParamPreviewLive(deviceId: string, paramId: GlutenPatchKey): boolean {
    const entry = entries.get(parameterKey(deviceId, paramId));
    return entry !== undefined && entryHasSurvivingLivePreview(deviceId, paramId, entry);
}

function resetLedger(): void {
    paramBatcher.cancelAll();
    entries.clear();
    truthBeforeReplay.clear();
    gestureLinkedTargets.clear();
    gestureSources.clear();
    openSourceGestures.clear();
    pendingSettlements.length = 0;
    nextGestureId = 0;
    truthRevisionCounter = 0;
    replayTruthTracking = false;
    replayStartRevision = 0;
}

function clearDevicePreviews(deviceId: string): void {
    for (const entry of entries.values()) {
        if (entry.deviceId === deviceId) {
            paramBatcher.cancel(parameterKey(entry.deviceId, entry.paramId));
        }
    }
    entries = new Map([...entries].filter(([, entry]) => entry.deviceId !== deviceId));
    truthBeforeReplay = new Map([...truthBeforeReplay].filter(([, before]) => before.deviceId !== deviceId));
    pendingSettlements = pendingSettlements.filter((pending) => pending.deviceId !== deviceId);

    const removedGestures = new Set<number>();
    for (const [gestureId, source] of gestureSources) {
        if (source.deviceId === deviceId) {
            removedGestures.add(gestureId);
            gestureSources.delete(gestureId);
        }
    }
    for (const [sourceKey, gestureId] of openSourceGestures) {
        if (removedGestures.has(gestureId)) {
            openSourceGestures.delete(sourceKey);
        }
    }
    for (const gestureId of removedGestures) {
        gestureLinkedTargets.delete(gestureId);
    }
}

export const glutenPreviewLedger = {
    reset: resetLedger,
    clearDevice: clearDevicePreviews,
    noteParameterMove,
    applyLinkedPanelValues,
    openGesture,
    closeGesture,
    withdrawGestureLinkedMoves: removeGestureTargetMoves,
    abandonGesture,
    protectedLinkedTargets,
    hasCommitHolder,
    movesForCommit,
    holdCommitMoves,
    pruneUnheldMoves,
    reapplyPreview: reconcilePreviewDecision,
    settleCommit,
    scheduleTransientPreview,
    isGlutenParamPreviewLive,
};

undoNavigationStore.subscribe(() => {
    trackReplayTruth();
    drainPendingSettlements();
});

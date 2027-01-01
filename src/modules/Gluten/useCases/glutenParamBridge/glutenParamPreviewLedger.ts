import { trackStore } from '#/modules/Arrangement/stores';
import { undoNavigationStore } from '#/modules/Command/stores';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { glutenParamPreviewLedgerHelpers as previewHelpers } from './glutenParamPreviewLedgerHelpers';
import {
    type GestureSource,
    type GestureTarget,
    type GlutenCommitMove,
    type ParameterEntry,
    type ParameterMove,
    type PendingSettlement,
    type ScheduledMove,
    type TrackedTruth,
} from './glutenParamPreviewLedgerTypes';
import { bridgeDeps, type GlutenBatchEntry, paramBatcher } from './helpers';
import { type GlutenLinkedParamId } from './isGlutenParamId';
import { type GlutenPreviewOwner, restingGlutenValue } from './restingGlutenValue';

type GlutenPatchKey = keyof GlutenPatch;
type GlutenPatchValue = GlutenPatch[GlutenPatchKey];

export type GlutenLinkedParamWrite = { paramId: GlutenLinkedParamId; engine: number };

export type { GlutenCommitMove, ParameterMove } from './glutenParamPreviewLedgerTypes';

const { effectiveTruth, latestScheduledMove, movesSurviveReplay, overtakenGestureSources } = previewHelpers;
const { parameterKey, samePreviewOwner, scheduledMoveMatches, scheduledTruthMatches } = previewHelpers;

const entries = new Map<string, ParameterEntry>();
const truthBeforeReplay = new Map<string, TrackedTruth>();
const gestureLinkedTargets = new Map<number, Set<string>>();
const gestureSources = new Map<number, GestureSource>();
const openSourceGestures = new Map<string, number>();
let pendingSettlements: PendingSettlement[] = [];

let nextGestureId = 0;
let truthRevisionCounter = 0;
let nextGeneration = 0;
let replayTruthTracking = false;
let replayStartRevision = 0;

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
        generation: ++nextGeneration,
        nextSequence: 0,
        moves: [],
        directHolders: new Map(),
        lastReplayRevision: undefined,
    };
    entries.set(key, entry);
    return entry;
}

function entryHasSurvivingLivePreview(deviceId: string, paramId: GlutenPatchKey, entry: ParameterEntry): boolean {
    const latest = entry.moves.at(-1);
    if (latest === undefined || latest.preview === undefined || !movesSurviveReplay(entry, latest)) {
        return false;
    }
    let open: boolean;
    if (latest.gestureId === null) {
        open = openSourceGestures.has(parameterKey(deviceId, paramId));
    } else {
        open = gestureIsOpen(latest.gestureId);
    }
    return latest.generation === entry.generation && (open || latest.heldByCommits > 0);
}

function navigationIsActive(): boolean {
    return (undoNavigationStore.value?.active ?? 0) > 0;
}

function currentNavigationRevision(): number {
    return undoNavigationStore.value?.revision ?? 0;
}

function previewSingle(owner: GlutenPreviewOwner | undefined, paramId: GlutenPatchKey, engine: number): void {
    if (owner === undefined || restingGlutenValue(owner.deviceId, paramId, owner) === undefined) {
        return;
    }
    bridgeDeps.updateDeviceParam(owner.trackId, owner.deviceId, paramId, engine);
}

function setPanelValue(deviceId: string, paramId: GlutenPatchKey, panel: GlutenPatchValue): void {
    setGlutenParam(deviceId, paramId, panel);
}

function noteParameterMove<Key extends GlutenPatchKey>(input: {
    deviceId: string;
    paramId: Key;
    owner: GlutenPreviewOwner;
    panel: GlutenPatch[Key];
    engine: number | undefined;
    gestureId?: number | null;
}): ParameterMove {
    const { deviceId, paramId, owner, panel, engine, gestureId = null } = input;
    const entry = entryFor(deviceId, paramId);
    const sequence = entry.nextSequence + 1;
    entry.nextSequence = sequence;
    const truthEncoded = effectiveTruth(owner, paramId);
    const move: ParameterMove = {
        sequence,
        generation: entry.generation,
        owner,
        preview: engine === undefined ? undefined : { panel, engine },
        truthRevision: truthRevisionCounter,
        truthEncoded,
        gestureId,
        heldByCommits: 0,
    };
    entry.moves.push(move);

    const key = parameterKey(deviceId, paramId);
    if (replayTruthTracking) {
        truthBeforeReplay.set(key, { owner, paramId, encoded: truthEncoded });
    }
    if (gestureId !== null) {
        const targets = gestureLinkedTargets.get(gestureId) ?? new Set<string>();
        targets.add(key);
        gestureLinkedTargets.set(gestureId, targets);
    }
    return move;
}

function applyLinkedPanelValues(deviceId: string, writes: readonly GlutenLinkedParamWrite[], gestureId: number): void {
    const owner = gestureSources.get(gestureId)?.owner;
    if (owner === undefined) {
        return;
    }
    for (const { paramId, engine } of writes) {
        noteParameterMove({ deviceId, paramId, owner, panel: engine, engine, gestureId });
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
    previewHelpers.retireUnusedGestures(entries, gestureSources, gestureLinkedTargets, openSourceGestures);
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
        const owner = entry.moves.at(-1)?.owner;
        if (owner === undefined) {
            continue;
        }
        entry.moves = entry.moves.filter((move) => move.gestureId !== gestureId);
        affected.push({ owner, paramId: entry.paramId });
    }
    previewHelpers.retireUnusedGestures(entries, gestureSources, gestureLinkedTargets, openSourceGestures);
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
    previewHelpers.retireUnusedGestures(entries, gestureSources, gestureLinkedTargets, openSourceGestures);
    reconcilePreviewDecision(deviceId, paramId);
    for (const target of affected) {
        reconcilePreviewDecision(target.owner.deviceId, target.paramId, target.owner);
    }
    pruneUnheldMoves(deviceId, paramId);
    for (const target of affected) {
        pruneUnheldMoves(target.owner.deviceId, target.paramId);
    }
}

function retireOvertakenPreviews(): void {
    if (navigationIsActive()) {
        return;
    }
    for (const source of overtakenGestureSources(entries, openSourceGestures, gestureSources, gestureLinkedTargets)) {
        abandonGesture(source.deviceId, source.paramId);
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
    return (entries.get(parameterKey(deviceId, paramId))?.directHolders.size ?? 0) > 0;
}

function movesForCommit(
    deviceId: string,
    key: GlutenPatchKey,
    linkedWrites: readonly GlutenLinkedParamWrite[]
): GlutenCommitMove[] {
    const moves: GlutenCommitMove[] = [];
    const source = entries.get(parameterKey(deviceId, key))?.moves.at(-1);
    if (source !== undefined) {
        moves.push({ paramId: key, sequence: source.sequence, generation: source.generation, owner: source.owner });
    }
    for (const { paramId } of linkedWrites) {
        const target = entries.get(parameterKey(deviceId, paramId))?.moves.at(-1);
        if (target !== undefined) {
            moves.push({ paramId, sequence: target.sequence, generation: target.generation, owner: target.owner });
        }
    }
    return moves;
}

function commitMoveFor(deviceId: string, commit: GlutenCommitMove) {
    const entry = entries.get(parameterKey(deviceId, commit.paramId));
    const move = entry?.moves.find((candidate) => candidate.sequence === commit.sequence);
    if (entry === undefined || move === undefined || entry.generation !== commit.generation) {
        return undefined;
    }
    if (move.generation !== commit.generation || !samePreviewOwner(move.owner, commit.owner)) {
        return undefined;
    }
    return { entry, move };
}

function holdCommitMoves(deviceId: string, key: GlutenPatchKey, moves: readonly GlutenCommitMove[]): void {
    for (const commit of moves) {
        const held = commitMoveFor(deviceId, commit);
        if (held === undefined) {
            continue;
        }
        held.move.heldByCommits += 1;
        if (commit.paramId === key) {
            held.entry.directHolders.set(commit.sequence, (held.entry.directHolders.get(commit.sequence) ?? 0) + 1);
        }
    }
}

function pruneIfUnheld(entry: ParameterEntry, key: string): void {
    if (
        openSourceGestures.has(key) ||
        entry.moves.some((move) => move.heldByCommits > 0 || (move.gestureId !== null && gestureIsOpen(move.gestureId)))
    ) {
        return;
    }
    entry.moves = [];
    previewHelpers.retireUnusedGestures(entries, gestureSources, gestureLinkedTargets, openSourceGestures);
}

function releaseCommitMove(deviceId: string, key: GlutenPatchKey, move: GlutenCommitMove): void {
    const held = commitMoveFor(deviceId, move);
    if (held === undefined) {
        return;
    }
    held.move.heldByCommits = Math.max(0, held.move.heldByCommits - 1);
    if (move.paramId === key) {
        const remaining = (held.entry.directHolders.get(move.sequence) ?? 1) - 1;
        if (remaining > 0) {
            held.entry.directHolders.set(move.sequence, remaining);
        } else {
            held.entry.directHolders.delete(move.sequence);
        }
    }
    pruneUnheldMoves(deviceId, move.paramId);
}

function pruneUnheldMoves(deviceId: string, paramId: GlutenPatchKey): void {
    const key = parameterKey(deviceId, paramId);
    const entry = entries.get(key);
    if (entry !== undefined) {
        pruneIfUnheld(entry, key);
    }
}

function restoreParameterFromTruth(deviceId: string, paramId: GlutenPatchKey, owner: GlutenPreviewOwner): void {
    const resting = restingGlutenValue(deviceId, paramId, owner);
    if (resting === undefined) {
        return;
    }
    const latest = entries.get(parameterKey(deviceId, paramId))?.moves.at(-1);
    if (latest !== undefined) {
        latest.preview = { panel: resting.panel, engine: resting.encoded };
        latest.truthEncoded = resting.encoded;
    }
    setPanelValue(deviceId, paramId, resting.panel);
    bridgeDeps.updateDeviceParam(owner.trackId, owner.deviceId, paramId, resting.encoded);
}

function reconcilePreviewDecision(deviceId: string, paramId: GlutenPatchKey, fallbackOwner?: GlutenPreviewOwner): void {
    const entry = entries.get(parameterKey(deviceId, paramId));
    const latest = entry?.moves.at(-1);
    const preview = latest?.preview;
    if (entry === undefined || preview === undefined || !entryHasSurvivingLivePreview(deviceId, paramId, entry)) {
        const owner = latest?.owner ?? fallbackOwner;
        if (owner !== undefined) {
            restoreParameterFromTruth(deviceId, paramId, owner);
        }
        return;
    }
    setPanelValue(deviceId, paramId, preview.panel);
    previewSingle(latest?.owner, paramId, preview.engine);
}

function reapplyNewerPreviews(deviceId: string, moves: readonly GlutenCommitMove[]): void {
    for (const move of moves) {
        const latest = entries.get(parameterKey(deviceId, move.paramId))?.moves.at(-1);
        if (latest === undefined || latest.sequence !== move.sequence) {
            reconcilePreviewDecision(deviceId, move.paramId, move.owner);
        }
    }
}

function restoreSettledMove(deviceId: string, moves: readonly GlutenCommitMove[]): void {
    for (const move of moves) {
        const entry = entries.get(parameterKey(deviceId, move.paramId));
        const latest = entry?.moves.at(-1);
        if (latest?.sequence === move.sequence) {
            restoreParameterFromTruth(deviceId, move.paramId, latest.owner);
        }
    }
    reapplyNewerPreviews(deviceId, moves);
}

function settleCommit(
    deviceId: string,
    key: GlutenPatchKey,
    moves: readonly GlutenCommitMove[],
    reapplyParams: readonly GlutenPatchKey[] = []
): void {
    const generation = moves[0]?.generation;

    function settle(): void {
        if (generation === undefined || entries.get(parameterKey(deviceId, key))?.generation !== generation) {
            return;
        }
        try {
            restoreSettledMove(deviceId, moves);
            for (const paramId of reapplyParams) {
                reconcilePreviewDecision(deviceId, paramId, moves.find((move) => move.paramId === paramId)?.owner);
            }
            previewHelpers.refreshPreviewTruthBaselines(entries, deviceId, moves, reapplyParams);
        } finally {
            for (const move of moves) {
                releaseCommitMove(deviceId, key, move);
            }
        }
    }
    if (navigationIsActive()) {
        pendingSettlements.push({ deviceId, settle });
        return;
    }
    settle();
}

function snapshotTrackedTruth(): void {
    for (const [key, entry] of entries) {
        const latest = entry.moves.at(-1);
        if (latest === undefined) {
            continue;
        }
        truthBeforeReplay.set(key, {
            owner: latest.owner,
            paramId: entry.paramId,
            encoded: effectiveTruth(latest.owner, entry.paramId),
        });
    }
}

function invalidateGestureTargetsForSource(source: GestureTarget): GestureTarget[] {
    const affected = new Map<string, GestureTarget>();
    for (const [gestureId, owner] of gestureSources) {
        if (!samePreviewOwner(owner.owner, source.owner) || owner.paramId !== source.paramId) {
            continue;
        }
        for (const target of removeGestureTargetMoves(gestureId)) {
            affected.set(parameterKey(target.owner.deviceId, target.paramId), target);
        }
    }
    return [...affected.values()];
}

function recordReplayTruthChanges(): void {
    const changed: GestureTarget[] = [];
    for (const [key, before] of truthBeforeReplay) {
        const encoded = effectiveTruth(before.owner, before.paramId);
        const entry = entries.get(key);
        if (Object.is(before.encoded, encoded) || (entry !== undefined && previewHelpers.entryHasCommitHolder(entry))) {
            continue;
        }
        before.encoded = encoded;
        truthRevisionCounter += 1;
        if (entry !== undefined) {
            entry.lastReplayRevision = truthRevisionCounter;
        }
        changed.push({ owner: before.owner, paramId: before.paramId });
    }
    if (changed.length === 0) {
        return;
    }

    const affectedTargets = new Map<string, GestureTarget>();
    for (const source of changed) {
        for (const target of invalidateGestureTargetsForSource(source)) {
            affectedTargets.set(parameterKey(target.owner.deviceId, target.paramId), target);
        }
    }
    for (const source of changed) {
        reconcilePreviewDecision(source.owner.deviceId, source.paramId, source.owner);
    }
    for (const target of affectedTargets.values()) {
        reconcilePreviewDecision(target.owner.deviceId, target.paramId, target.owner);
    }
}

function reassertLivePreviewsAfterRevision(): void {
    for (const before of truthBeforeReplay.values()) {
        reconcilePreviewDecision(before.owner.deviceId, before.paramId, before.owner);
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

function scheduledSourceIsCurrent(scheduled: ScheduledMove): boolean {
    if (scheduled.gestureId === null) {
        return true;
    }
    const source = gestureSources.get(scheduled.gestureId);
    if (source === undefined) {
        return false;
    }
    const sourceEntry = entries.get(parameterKey(source.deviceId, source.paramId));
    const sourceMove = sourceEntry?.moves.at(-1);
    if (sourceEntry === undefined || sourceMove === undefined) {
        return false;
    }
    if (!samePreviewOwner(source.owner, scheduled.owner)) {
        return false;
    }
    if (!samePreviewOwner(sourceMove.owner, source.owner)) {
        return false;
    }
    if (sourceMove.sequence !== source.sequence) {
        return false;
    }
    return movesSurviveReplay(sourceEntry, sourceMove);
}

function scheduledMoveIsCurrent(deviceId: string, scheduled: ScheduledMove): boolean {
    const current = latestScheduledMove(entries, deviceId, scheduled);
    if (current === undefined) {
        return false;
    }
    if (!scheduledMoveMatches(current.entry, current.move, scheduled)) {
        return false;
    }
    if (!scheduledTruthMatches(scheduled)) {
        return false;
    }
    return scheduledSourceIsCurrent(scheduled);
}

function scheduleTransientPreview(input: {
    deviceId: string;
    key: GlutenPatchKey;
    entry: GlutenBatchEntry;
    linkedWrites: readonly GlutenLinkedParamWrite[];
}): void {
    const scheduled: ScheduledMove[] = [];

    function capture(paramId: GlutenPatchKey): void {
        const latest = entries.get(parameterKey(input.deviceId, paramId))?.moves.at(-1);
        if (latest?.preview === undefined) {
            return;
        }
        scheduled.push({ ...latest, paramId, engine: latest.preview.engine });
    }
    capture(input.key);
    for (const { paramId } of input.linkedWrites) {
        capture(paramId);
    }

    paramBatcher.schedule(parameterKey(input.deviceId, input.key), input.entry, () => {
        for (const move of scheduled) {
            if (scheduledMoveIsCurrent(input.deviceId, move)) {
                previewSingle(move.owner, move.paramId, move.engine);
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
    nextGeneration += 1;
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

function clearPreviews(deviceId: string, paramIds?: readonly GlutenPatchKey[]): void {
    function clears(entryDeviceId: string, paramId: GlutenPatchKey): boolean {
        return entryDeviceId === deviceId && (paramIds === undefined || paramIds.includes(paramId));
    }

    nextGeneration += 1;
    for (const [key, entry] of entries) {
        if (clears(entry.deviceId, entry.paramId)) {
            paramBatcher.cancel(key);
            entries.delete(key);
        }
    }
    for (const [key, before] of truthBeforeReplay) {
        if (clears(before.owner.deviceId, before.paramId)) {
            truthBeforeReplay.delete(key);
        }
    }
    // A scoped clear leaves settlements to fail their entry check; only a whole device drops them.
    if (paramIds === undefined) {
        pendingSettlements = pendingSettlements.filter((pending) => pending.deviceId !== deviceId);
    }

    for (const [gestureId, source] of gestureSources) {
        if (clears(source.deviceId, source.paramId)) {
            gestureSources.delete(gestureId);
            gestureLinkedTargets.delete(gestureId);
            openSourceGestures.delete(parameterKey(source.deviceId, source.paramId));
        }
    }
}

export const glutenPreviewLedger = {
    reset: resetLedger,
    clearDevice: (deviceId: string) => clearPreviews(deviceId),
    clearParameters: (deviceId: string, paramIds: readonly GlutenPatchKey[]) => clearPreviews(deviceId, paramIds),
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
    pendingSettlementCount: () => pendingSettlements.length,
};

undoNavigationStore.subscribe(() => {
    trackReplayTruth();
    drainPendingSettlements();
});

trackStore.subscribe(retireOvertakenPreviews);

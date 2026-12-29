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

export type GlutenLinkedParamWrite = {
    paramId: GlutenLinkedParamId;
    engine: number;
};

export type GlutenCommitMove = {
    paramId: GlutenPatchKey;
    sequence: number;
};

type ParameterPreview = {
    panel: GlutenPatchValue;
    engine: number;
};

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

type TrackedTruth = {
    deviceId: string;
    paramId: GlutenPatchKey;
    encoded: number | undefined;
};

type ScheduledMove = {
    paramId: GlutenPatchKey;
    sequence: number;
    truthRevision: number;
    truthEncoded: number | undefined;
    engine: number;
};

const entries = new Map<string, ParameterEntry>();
const truthBeforeReplay = new Map<string, TrackedTruth>();
const gestureLinkedTargets = new Map<number, Set<string>>();
const openSourceGestures = new Map<string, number>();
const pendingSettlements: Array<() => void> = [];

let nextGestureId = 0;
let truthRevisionCounter = 0;
let replayTruthTracking = false;

function parameterKey(deviceId: string, paramId: GlutenPatchKey): string {
    return `${deviceId}:${paramId}`;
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

function navigationIsActive(): boolean {
    return (undoNavigationStore.value?.active ?? 0) > 0;
}

function previewSingle(deviceId: string, paramId: GlutenPatchKey, engine: number): void {
    previewParam(parameterKey(deviceId, paramId), { deviceId, key: paramId, value: engine });
}

function setPanelValue(deviceId: string, paramId: GlutenPatchKey, panel: GlutenPatchValue): void {
    setGlutenParam(deviceId, paramId, panel);
}

export function noteParameterMove<Key extends GlutenPatchKey>(input: {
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

export function applyLinkedPanelValues(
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

export function openGesture(sourceKey: string): number {
    const existing = openSourceGestures.get(sourceKey);
    if (existing !== undefined) {
        return existing;
    }
    const gestureId = ++nextGestureId;
    openSourceGestures.set(sourceKey, gestureId);
    return gestureId;
}

export function closeGesture(sourceKey: string): void {
    const gestureId = openSourceGestures.get(sourceKey);
    if (gestureId === undefined) {
        return;
    }
    openSourceGestures.delete(sourceKey);
    gestureLinkedTargets.delete(gestureId);
}

export function withdrawGestureLinkedMoves(gestureId: number): void {
    const targets = gestureLinkedTargets.get(gestureId);
    if (targets === undefined) {
        return;
    }
    for (const key of targets) {
        const entry = entries.get(key);
        if (entry === undefined) {
            continue;
        }
        entry.moves = entry.moves.filter((move) => move.gestureId !== gestureId);
    }
    gestureLinkedTargets.delete(gestureId);
}

export function pendingDirectTargets(
    deviceId: string,
    linkedWrites: readonly GlutenLinkedParamWrite[]
): Set<GlutenLinkedParamId> {
    const targets = new Set<GlutenLinkedParamId>();
    for (const { paramId } of linkedWrites) {
        const holders = entries.get(parameterKey(deviceId, paramId))?.directHolders;
        if (holders !== undefined && holders.size > 0) {
            targets.add(paramId);
        }
    }
    return targets;
}

export function hasCommitHolder(deviceId: string, paramId: GlutenPatchKey): boolean {
    return (entries.get(parameterKey(deviceId, paramId))?.commitHolders ?? 0) > 0;
}

export function movesForCommit(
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

export function holdCommitMoves(deviceId: string, key: GlutenPatchKey, moves: readonly GlutenCommitMove[]): void {
    for (const move of moves) {
        const entry = entryFor(deviceId, move.paramId);
        entry.commitHolders += 1;
        if (move.paramId === key) {
            entry.directHolders.set(move.sequence, (entry.directHolders.get(move.sequence) ?? 0) + 1);
        }
    }
}

function hasOpenGesture(entry: ParameterEntry, key: string): boolean {
    if (openSourceGestures.has(key)) {
        return true;
    }
    return entry.moves.some((move) => move.gestureId !== null && gestureLinkedTargets.has(move.gestureId));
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

export function pruneUnheldMoves(deviceId: string, paramId: GlutenPatchKey): void {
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

export function reapplyPreview(deviceId: string, paramId: GlutenPatchKey): void {
    reconcilePreviewDecision(deviceId, paramId);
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

export function settleCommit(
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
        pendingSettlements.push(settle);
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

function recordReplayTruthChanges(): void {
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
            reconcilePreviewDecision(before.deviceId, before.paramId);
        }
    }
}

function trackReplayTruth(): void {
    if (navigationIsActive()) {
        if (!replayTruthTracking) {
            replayTruthTracking = true;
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
    replayTruthTracking = false;
    truthBeforeReplay.clear();
}

function drainPendingSettlements(): void {
    while (!navigationIsActive() && pendingSettlements.length > 0) {
        const settle = pendingSettlements.shift();
        settle?.();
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
    return Object.is(effectiveTruth(deviceId, scheduled.paramId), scheduled.truthEncoded);
}

export function scheduleTransientPreview(input: {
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
        scheduled.push({
            paramId,
            sequence: latest.sequence,
            truthRevision: latest.truthRevision,
            truthEncoded: latest.truthEncoded,
            engine: latest.preview.engine,
        });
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

/** Whether a field has a preview that hydration must leave alone. */
export function isGlutenParamPreviewLive(deviceId: string, paramId: GlutenPatchKey): boolean {
    const key = parameterKey(deviceId, paramId);
    const entry = entries.get(key);
    const latest = entry?.moves.at(-1);
    if (entry === undefined || latest === undefined || latest.preview === undefined) {
        return false;
    }
    if (!movesSurviveReplay(entry, latest)) {
        return false;
    }
    const open =
        openSourceGestures.has(key) ||
        (latest.gestureId !== null && gestureLinkedTargets.has(latest.gestureId));
    return open || entry.commitHolders > 0;
}

undoNavigationStore.subscribe(() => {
    trackReplayTruth();
    drainPendingSettlements();
});

import { type GlutenPatch } from '../../models/GlutenPatch';

import {
    type GestureSource,
    type GlutenCommitMove,
    type ParameterEntry,
    type ParameterMove,
    type ScheduledMove,
} from './glutenParamPreviewLedgerTypes';
import { type GlutenPreviewOwner, restingGlutenValue } from './restingGlutenValue';

type GlutenPatchKey = keyof GlutenPatch;
type OpenGestureSnapshot = { source: GestureSource; keys: readonly string[] };

function parameterKey(deviceId: string, paramId: GlutenPatchKey): string {
    return `${deviceId}:${paramId}`;
}

function samePreviewOwner(left: GlutenPreviewOwner, right: GlutenPreviewOwner): boolean {
    return left.trackId === right.trackId && left.deviceId === right.deviceId;
}

function movesSurviveReplay(entry: ParameterEntry, move: ParameterMove): boolean {
    return entry.lastReplayRevision === undefined || move.truthRevision >= entry.lastReplayRevision;
}

function effectiveTruth(owner: GlutenPreviewOwner, paramId: GlutenPatchKey): number | undefined {
    return restingGlutenValue(owner.deviceId, paramId, owner)?.encoded;
}

function latestScheduledMove(entries: ReadonlyMap<string, ParameterEntry>, deviceId: string, scheduled: ScheduledMove) {
    const entry = entries.get(parameterKey(deviceId, scheduled.paramId));
    const move = entry?.moves.at(-1);
    if (entry === undefined || move === undefined) {
        return undefined;
    }
    return { entry, move };
}

function scheduledMoveMatches(entry: ParameterEntry, move: ParameterMove, scheduled: ScheduledMove): boolean {
    if (move.sequence !== scheduled.sequence || move.truthRevision !== scheduled.truthRevision) {
        return false;
    }
    return movesSurviveReplay(entry, move);
}

function scheduledTruthMatches(scheduled: ScheduledMove): boolean {
    return Object.is(effectiveTruth(scheduled.owner, scheduled.paramId), scheduled.truthEncoded);
}

function entryHasCommitHolder(entry: ParameterEntry): boolean {
    return entry.directHolders.size > 0 || entry.moves.some((move) => move.heldByCommits > 0);
}

function retireUnusedGestures(
    entries: ReadonlyMap<string, ParameterEntry>,
    gestureSources: Map<number, GestureSource>,
    gestureLinkedTargets: Map<number, Set<string>>,
    openSourceGestures: ReadonlyMap<string, number>
): void {
    const moves = [...entries.values()].flatMap((entry) => entry.moves);
    const openGestures = new Set(openSourceGestures.values());
    for (const gestureId of [...gestureSources.keys()]) {
        if (openGestures.has(gestureId) || moves.some((move) => move.gestureId === gestureId)) {
            continue;
        }
        gestureSources.delete(gestureId);
        gestureLinkedTargets.delete(gestureId);
    }
}

function overtakenGestureSources(
    entries: ReadonlyMap<string, ParameterEntry>,
    openSourceGestures: ReadonlyMap<string, number>,
    gestureSources: ReadonlyMap<number, GestureSource>,
    gestureLinkedTargets: ReadonlyMap<number, Set<string>>
): GestureSource[] {
    const snapshots: OpenGestureSnapshot[] = [];
    for (const [sourceKey, gestureId] of openSourceGestures) {
        const source = gestureSources.get(gestureId);
        if (source === undefined) {
            continue;
        }
        const targets = gestureLinkedTargets.get(gestureId) ?? [];
        snapshots.push({ source, keys: [sourceKey, ...targets] });
    }

    const overtaken = new Set<GestureSource>();
    for (const { source, keys } of snapshots) {
        for (const key of keys) {
            const entry = entries.get(key);
            if (entry === undefined) {
                continue;
            }
            if (entryHasCommitHolder(entry)) {
                continue;
            }
            const latest = entry.moves.findLast((move) => move.preview !== undefined);
            if (latest === undefined) {
                continue;
            }
            if (!Object.is(effectiveTruth(latest.owner, entry.paramId), latest.truthEncoded)) {
                overtaken.add(source);
                break;
            }
        }
    }
    return [...overtaken];
}

function refreshPreviewTruthBaselines(
    entries: ReadonlyMap<string, ParameterEntry>,
    deviceId: string,
    moves: readonly GlutenCommitMove[],
    reapplyParams: readonly GlutenPatchKey[]
): void {
    const affected = new Set<GlutenPatchKey>(reapplyParams);
    for (const move of moves) {
        affected.add(move.paramId);
    }
    for (const paramId of affected) {
        const latest = entries.get(parameterKey(deviceId, paramId))?.moves.at(-1);
        if (latest?.preview === undefined) {
            continue;
        }
        latest.truthEncoded = effectiveTruth(latest.owner, paramId);
    }
}

export const glutenParamPreviewLedgerHelpers = {
    effectiveTruth,
    entryHasCommitHolder,
    latestScheduledMove,
    movesSurviveReplay,
    overtakenGestureSources,
    parameterKey,
    refreshPreviewTruthBaselines,
    retireUnusedGestures,
    samePreviewOwner,
    scheduledMoveMatches,
    scheduledTruthMatches,
};

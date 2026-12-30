import { type GlutenPatch } from '../../models/GlutenPatch';

import { type ParameterEntry, type ParameterMove, type ScheduledMove } from './glutenParamPreviewLedgerTypes';
import { type GlutenPreviewOwner, restingGlutenValue } from './restingGlutenValue';

type GlutenPatchKey = keyof GlutenPatch;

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

export const glutenParamPreviewLedgerHelpers = {
    effectiveTruth,
    latestScheduledMove,
    movesSurviveReplay,
    parameterKey,
    samePreviewOwner,
    scheduledMoveMatches,
    scheduledTruthMatches,
};

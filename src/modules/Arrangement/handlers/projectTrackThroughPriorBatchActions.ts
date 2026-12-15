import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { projectDeviceChainAction } from '../models/DeviceChainActionProjection';
import { reconcileRoutingAfterRemoval } from '../services/reconcileRoutingAfterRemoval';
import { type Track } from '../stores/trackStore';
import { getPlatformPlugins } from '../useCases/getPlatformPlugins';
import { getTrackStoreState } from '../useCases/getTrackStoreState';

import { projectTrackAction } from './projectTrackAction';

type TrackResolver = (prefixContext: HandlerValidationContext, trackId: string) => Track | null;

/** Returns the track id created or restored by an action when it introduces a track to the batch. */
export function collectCandidateTrackIdFromAction(action: AppAction): string | undefined {
    if (action.type === 'addTrack') {
        return action.payload.id;
    }
    if (action.type === 'createBus') {
        return action.payload.busId;
    }
    if (action.type === 'createFolder') {
        return action.payload.folderTrackId;
    }
    if (action.type === 'duplicateTrack') {
        return action.payload.targetTrackId;
    }
    if (action.type === 'restoreTrack') {
        return action.payload.trackId;
    }
    return undefined;
}

function lookupTrackForRemoval(
    trackId: string,
    liveTracks: readonly Track[],
    prefixContext: HandlerValidationContext,
    resolvePlannedTrack?: TrackResolver
): Track | null {
    if (resolvePlannedTrack) {
        return resolvePlannedTrack(prefixContext, trackId);
    }
    return liveTracks.find((candidate) => candidate.id === trackId) ?? null;
}

function shouldReconcileRemovedTrack(
    action: AppAction,
    projected: Track
): action is Extract<AppAction, { type: 'removeTrack' }> {
    if (action.type !== 'removeTrack' || action.payload.trackId === projected.id) {
        return false;
    }
    return (
        projected.outputId === action.payload.trackId ||
        projected.sends.some((send) => send.busId === action.payload.trackId)
    );
}

function targetsAnotherTrack(action: AppAction, projectedId: string): boolean {
    return (
        action.type !== 'restoreTrack' &&
        Boolean(action.payload) &&
        typeof action.payload === 'object' &&
        'trackId' in action.payload &&
        action.payload.trackId !== projectedId
    );
}

function reconcileProjectedTrackAfterRemoval(
    projected: Track,
    removedTrackId: string,
    prefixContext: HandlerValidationContext,
    resolvePlannedTrack?: TrackResolver
): void {
    const liveTracks = getTrackStoreState()?.tracks ?? [];
    const removedTrack = lookupTrackForRemoval(removedTrackId, liveTracks, prefixContext, resolvePlannedTrack);
    const candidateIds = new Set<string>(liveTracks.map((track) => track.id));
    for (const prior of prefixContext.actions.slice(0, prefixContext.actionIndex)) {
        const createdId = collectCandidateTrackIdFromAction(prior);
        if (createdId !== undefined) {
            candidateIds.add(createdId);
        }
    }
    const remainingTracks: Track[] = [projected];
    for (const candidateId of candidateIds) {
        if (candidateId === removedTrackId || candidateId === projected.id) {
            continue;
        }
        const survivor = lookupTrackForRemoval(candidateId, liveTracks, prefixContext, resolvePlannedTrack);
        if (survivor !== null) {
            remainingTracks.push(survivor);
        }
    }
    const { tracks } = reconcileRoutingAfterRemoval({
        removedTrackId,
        removedOutputId: removedTrack?.outputId,
        remainingTracks,
    });
    const reconciled = tracks.find((candidate) => candidate.id === projected.id);
    if (reconciled) {
        projected.outputId = reconciled.outputId;
        projected.sends = structuredClone(reconciled.sends);
    }
}

/** A track created inside the batch passes `firstActionIndex` of the action after its creator: earlier actions ran before it existed. */
export function projectTrackThroughPriorBatchActions(
    track: Track,
    context: HandlerValidationContext,
    firstActionIndex = 0,
    resolvePlannedTrack?: TrackResolver
): Track {
    const projected = structuredClone(track);
    for (const [offset, action] of context.actions.slice(firstActionIndex, context.actionIndex).entries()) {
        if (shouldReconcileRemovedTrack(action, projected)) {
            reconcileProjectedTrackAfterRemoval(
                projected,
                action.payload.trackId,
                { ...context, actionIndex: firstActionIndex + offset },
                resolvePlannedTrack
            );
            continue;
        }
        if (action.type === 'removeTrack' || targetsAnotherTrack(action, projected.id)) {
            continue;
        }
        const devices = projectDeviceChainAction(
            projected.id,
            projected.devices,
            action,
            action.type === 'addDevice' ? getPlatformPlugins() : []
        );
        if (devices !== null) {
            projected.devices = devices;
            continue;
        }
        projectTrackAction(projected, action);
    }
    return projected;
}

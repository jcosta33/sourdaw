import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { projectDeviceChainAction } from '../models/DeviceChainActionProjection';
import { asRecordedReplay } from '../models/LinkedParameterWrites';
import { reconcileRoutingAfterRemoval } from '../services/reconcileRoutingAfterRemoval';
import { type Track } from '../stores/trackStore';
import { getPlatformPlugins } from '../useCases/getPlatformPlugins';
import { getTrackStoreState } from '../useCases/getTrackStoreState';
import { readCreatedTrackIdFromAction } from '../useCases/readCreatedTrackIdFromAction';

import { projectTrackAction } from './projectTrackAction';

type TrackResolver = (prefixContext: HandlerValidationContext, trackId: string) => Track | null;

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

/**
 * Collects every track that survives the batch prefix up to `context.actionIndex`,
 * excluding `excludedTrackIds` and prepending any caller-supplied `initialTracks`.
 */
export function collectPlannedRemainingTracks(options: {
    readonly context: HandlerValidationContext;
    readonly excludedTrackIds: ReadonlySet<string>;
    readonly resolvePlannedTrack?: TrackResolver;
    readonly initialTracks?: readonly Track[];
}): Track[] {
    const { context, excludedTrackIds, resolvePlannedTrack, initialTracks = [] } = options;
    const liveTracks = getTrackStoreState()?.tracks ?? [];
    const candidateIds = new Set<string>(liveTracks.map((track) => track.id));
    for (const prior of context.actions.slice(0, context.actionIndex)) {
        const createdId = readCreatedTrackIdFromAction(prior);
        if (createdId !== undefined) {
            candidateIds.add(createdId);
        }
    }
    const remainingTracks: Track[] = [...initialTracks];
    for (const candidateId of candidateIds) {
        if (excludedTrackIds.has(candidateId)) {
            continue;
        }
        const survivor = lookupTrackForRemoval(candidateId, liveTracks, context, resolvePlannedTrack);
        if (survivor !== null) {
            remainingTracks.push(survivor);
        }
    }
    return remainingTracks;
}

function shouldReconcileRemovedTrack(action: Extract<AppAction, { type: 'removeTrack' }>, projected: Track): boolean {
    if (action.payload.trackId === projected.id) {
        return false;
    }
    return (
        projected.outputId === action.payload.trackId ||
        projected.midiOutputTrackId === action.payload.trackId ||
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
    const remainingTracks = collectPlannedRemainingTracks({
        context: prefixContext,
        excludedTrackIds: new Set([removedTrackId, projected.id]),
        resolvePlannedTrack,
        initialTracks: [projected],
    });
    const { tracks } = reconcileRoutingAfterRemoval({
        removedTrackId,
        removedOutputId: removedTrack?.outputId,
        remainingTracks,
    });
    const reconciled = tracks.find((candidate) => candidate.id === projected.id);
    if (reconciled) {
        projected.outputId = reconciled.outputId;
        projected.sends = structuredClone(reconciled.sends);
        projected.midiOutputTrackId = reconciled.midiOutputTrackId;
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
        if (action.type === 'removeTrack') {
            if (projected.vcaGroupId === action.payload.trackId) {
                projected.vcaGroupId = null;
            }
            if (shouldReconcileRemovedTrack(action, projected)) {
                reconcileProjectedTrackAfterRemoval(
                    projected,
                    action.payload.trackId,
                    { ...context, actionIndex: firstActionIndex + offset },
                    resolvePlannedTrack
                );
            }
            continue;
        }
        if (targetsAnotherTrack(action, projected.id)) {
            continue;
        }
        const devices = projectDeviceChainAction(
            projected.id,
            projected.devices,
            asRecordedReplay(action, context.replaysRecordedHistory),
            action.type === 'addDevice' ? getPlatformPlugins() : []
        );
        if (devices !== null) {
            projected.devices = devices;
            continue;
        }
        projectTrackAction(projected, action, context);
    }
    return projected;
}

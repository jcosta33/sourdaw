import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { addSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';
import { type Track } from '../../models/Track';
import { captureSidechainRouteCommitValidation } from '../../useCases/device/captureSidechainRouteCommitValidation';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { describeClapDetectorRoute, resolveClapDetectorRoute } from './resolveClapDetectorRoute';
import { isValidSidechainTap, withSidechainSoloReconciliation } from './withSidechainSoloReconciliation';

type AddSidechainRouteAction = Extract<AppAction, { type: 'addSidechainRoute' }>;
type ResolvedSidechainRoute = Omit<SidechainRouteSnapshot, 'tap'> & { readonly tap: 'pre-fader' | 'post-fader' };
type RouteResolution =
    { status: 'resolved'; route: ResolvedSidechainRoute } | { status: 'absent' } | { status: 'conflict' };

function tracksAreProtected(action: AddSidechainRouteAction): boolean {
    const tracks = getTrackStoreState()?.tracks;
    return (
        tracks?.some(
            (track) =>
                (track.id === action.payload.sourceTrackId || track.id === action.payload.targetTrackId) &&
                (track.frozen === true || track.clips.some((clip) => clip.locked))
        ) ?? false
    );
}

type DeviceTargetResolution =
    | { status: 'resolved'; targetDeviceId: string; targetParameterId: string }
    | { status: 'absent' }
    | { status: 'conflict' };

function resolveTargetDevice(
    trackDevices: readonly { id: string; type: string }[],
    requestedDeviceId: string | undefined
): DeviceTargetResolution {
    const supportedDevices = trackDevices.flatMap((device) => {
        const capability = getSidechainTargetCapability(device.type);
        return capability ? [{ device, capability }] : [];
    });
    if (requestedDeviceId !== undefined) {
        const target = supportedDevices.find(({ device }) => device.id === requestedDeviceId);
        if (!target) {
            return { status: 'conflict' };
        }
        return {
            status: 'resolved',
            targetDeviceId: requestedDeviceId,
            targetParameterId: target.capability.targetParameterId,
        };
    }
    if (supportedDevices.length === 0) {
        return { status: 'absent' };
    }
    if (supportedDevices.length !== 1) {
        return { status: 'conflict' };
    }
    const target = supportedDevices[0]!;
    return {
        status: 'resolved',
        targetDeviceId: target.device.id,
        targetParameterId: target.capability.targetParameterId,
    };
}

function hasInvalidExplicitRouteFields(action: AddSidechainRouteAction): boolean {
    const { sourceTrackId, routeId, gain, tap } = action.payload;
    return (
        sourceTrackId.trim().length === 0 ||
        (routeId !== undefined && routeId.trim().length === 0) ||
        (gain !== undefined && !Number.isFinite(gain)) ||
        (tap !== undefined && !isValidSidechainTap(tap))
    );
}

function resolveRoute(
    action: AddSidechainRouteAction,
    tracks: readonly Track[] | undefined,
    context?: HandlerValidationContext
): RouteResolution {
    if (hasInvalidExplicitRouteFields(action)) {
        return { status: 'conflict' };
    }
    const sourceTrack = tracks?.find((track) => track.id === action.payload.sourceTrackId);
    const targetTrack = tracks?.find((track) => track.id === action.payload.targetTrackId);
    if (!targetTrack) {
        return action.payload.targetDeviceId !== undefined ? { status: 'conflict' } : { status: 'absent' };
    }
    const sourceLocked = sourceTrack?.clips.some((clip) => clip.locked) === true;
    const targetLocked = targetTrack.clips.some((clip) => clip.locked);
    if (sourceTrack?.frozen === true || targetTrack.frozen || sourceLocked || targetLocked) {
        return { status: 'conflict' };
    }

    const deviceTarget = resolveTargetDevice(targetTrack.devices, action.payload.targetDeviceId);
    if (deviceTarget.status !== 'resolved') {
        return deviceTarget;
    }
    const { targetDeviceId, targetParameterId } = deviceTarget;

    const routeId = action.payload.routeId ?? `sidechain-${crypto.randomUUID()}`;
    if (action.payload.targetParameterId !== undefined && action.payload.targetParameterId !== targetParameterId) {
        return { status: 'conflict' };
    }
    const gain = action.payload.gain ?? 1;
    const defaultTap =
        context?.replaysRecordedHistory === true && hasCompleteSnapshot(action) ? 'post-fader' : 'pre-fader';
    const tap = action.payload.tap ?? defaultTap;
    action.payload.routeId = routeId;
    action.payload.targetDeviceId = targetDeviceId;
    action.payload.targetParameterId = targetParameterId;
    action.payload.gain = gain;
    action.payload.tap = tap;

    return {
        status: 'resolved',
        route: {
            id: routeId,
            sourceTrackId: action.payload.sourceTrackId,
            targetTrackId: action.payload.targetTrackId,
            targetDeviceId,
            targetParameterId,
            gain,
            tap,
        },
    };
}

function hasRecordedTargetRestore(action: AddSidechainRouteAction, context: HandlerValidationContext): boolean {
    if (!context.replaysRecordedHistory || !hasCompleteSnapshot(action)) {
        return false;
    }
    return context.actions.slice(0, context.actionIndex).some((prior) => {
        if (prior.type !== 'restoreDevice' || prior.payload.trackId !== action.payload.targetTrackId) {
            return false;
        }
        const device = prior.payload.deviceSnapshot;
        return (
            device.id === action.payload.targetDeviceId &&
            getSidechainTargetCapability(device.type)?.targetParameterId === action.payload.targetParameterId
        );
    });
}

function validateRoute(action: AddSidechainRouteAction, context?: HandlerValidationContext): boolean {
    if (action.payload.clapDetector === undefined) {
        if (context && hasRecordedTargetRestore(action, context)) {
            const tracks = [action.payload.sourceTrackId, action.payload.targetTrackId].flatMap((trackId) => {
                const track = getPlannedTrackState(context, trackId);
                return track ? [track] : [];
            });
            return resolveRoute(action, tracks, context).status !== 'conflict';
        }
        return resolveRoute(action, getTrackStoreState()?.tracks, context).status !== 'conflict';
    }
    return resolveClapDetectorRoute(action) !== null && !tracksAreProtected(action);
}

function hasCompleteSnapshot(action: AddSidechainRouteAction): boolean {
    const { sourceTrackId, targetTrackId, routeId, targetDeviceId, targetParameterId, gain, tap } = action.payload;
    return (
        typeof sourceTrackId === 'string' &&
        sourceTrackId.trim().length > 0 &&
        typeof targetTrackId === 'string' &&
        targetTrackId.trim().length > 0 &&
        typeof routeId === 'string' &&
        routeId.trim().length > 0 &&
        typeof targetDeviceId === 'string' &&
        targetDeviceId.trim().length > 0 &&
        typeof targetParameterId === 'string' &&
        targetParameterId.trim().length > 0 &&
        typeof gain === 'number' &&
        Number.isFinite(gain) &&
        (tap === undefined || isValidSidechainTap(tap))
    );
}

export const handleAddSidechainRoute = createHandler<'addSidechainRoute'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => {
        if (action.payload.clapDetector !== undefined) {
            return action.payload.routeId !== undefined && action.payload.targetDeviceId !== undefined;
        }
        return hasCompleteSnapshot(action);
    },
    validate: validateRoute,
    materializeCommandArguments: (action) => {
        if (action.payload.clapDetector !== undefined) {
            if (!validateRoute(action)) {
                throw new Error('Sidechain route arguments conflict with current project state');
            }
            return;
        }
        if (hasCompleteSnapshot(action)) {
            return;
        }
        if (resolveRoute(action, getTrackStoreState()?.tracks).status === 'conflict') {
            throw new Error('Sidechain route arguments conflict with current project state');
        }
    },
    execute: (action, context) => {
        if (action.payload.clapDetector !== undefined) {
            const route = resolveClapDetectorRoute(action);
            return route && !tracksAreProtected(action) ? addSidechainRouteSnapshot(route) : { status: 'conflict' };
        }
        const resolution = resolveRoute(action, getTrackStoreState()?.tracks, context);
        if (resolution.status === 'absent') {
            return { status: 'no-write' };
        }
        if (resolution.status === 'conflict') {
            return { status: 'conflict' };
        }
        const commitValidation = captureSidechainRouteCommitValidation(resolution.route, context);
        const result = withSidechainSoloReconciliation(addSidechainRouteSnapshot(resolution.route));
        if (result.status !== 'written' || !commitValidation) {
            return result;
        }
        return { ...result, commitValidation };
    },
    describe: (action, context) => {
        if (action.payload.clapDetector !== undefined) {
            return describeClapDetectorRoute(action);
        }
        const resolution = resolveRoute(action, getTrackStoreState()?.tracks, context);
        if (resolution.status !== 'resolved') {
            return {
                label: 'Add sidechain route',
                inverseAction: null,
            };
        }
        return {
            label: 'Add sidechain route',
            inverseAction: {
                type: 'removeSidechainRoute',
                payload: {
                    sourceTrackId: resolution.route.sourceTrackId,
                    targetTrackId: resolution.route.targetTrackId,
                    routeId: resolution.route.id,
                    targetDeviceId: resolution.route.targetDeviceId,
                    targetParameterId: resolution.route.targetParameterId,
                    gain: resolution.route.gain,
                    tap: resolution.route.tap,
                },
            },
        };
    },
    isNoop: (action) =>
        action.payload.clapDetector === undefined &&
        resolveRoute(action, getTrackStoreState()?.tracks).status === 'absent',
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});

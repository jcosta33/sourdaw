import { getSidechainRoutesForTrack, removeSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';

import { describeClapDetectorRoute, resolveClapDetectorRoute } from './resolveClapDetectorRoute';
import { describeVst3DetectorRoute, resolveVst3DetectorRoute } from './resolveVst3DetectorRoute';

type RemoveSidechainRouteAction = Extract<AppAction, { type: 'removeSidechainRoute' }>;
type RouteResolution =
    { status: 'resolved'; route: SidechainRouteSnapshot } | { status: 'absent' } | { status: 'conflict' };

function hasCompleteSnapshot(action: RemoveSidechainRouteAction): boolean {
    const { sourceTrackId, targetTrackId, routeId, targetDeviceId, targetParameterId, gain } = action.payload;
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
        Number.isFinite(gain)
    );
}

function resolveRoute(action: RemoveSidechainRouteAction): RouteResolution {
    const { payload } = action;
    const { gain, routeId, targetDeviceId, targetParameterId } = payload;
    if (
        hasCompleteSnapshot(action) &&
        routeId !== undefined &&
        targetDeviceId !== undefined &&
        targetParameterId !== undefined &&
        gain !== undefined
    ) {
        return {
            status: 'resolved',
            route: {
                id: routeId,
                sourceTrackId: payload.sourceTrackId,
                targetTrackId: payload.targetTrackId,
                targetDeviceId,
                targetParameterId,
                gain,
            },
        };
    }

    const hasPartialSnapshot =
        payload.routeId !== undefined ||
        payload.targetDeviceId !== undefined ||
        payload.targetParameterId !== undefined ||
        payload.gain !== undefined;
    if (hasPartialSnapshot) {
        return { status: 'conflict' };
    }

    const matchingRoutes = getSidechainRoutesForTrack(payload.targetTrackId).filter(
        (route) => route.sourceTrackId === payload.sourceTrackId
    );
    if (matchingRoutes.length === 0) {
        return { status: 'absent' };
    }
    if (matchingRoutes.length !== 1) {
        return { status: 'conflict' };
    }

    const route = matchingRoutes[0]!;
    action.payload.routeId = route.id;
    action.payload.targetDeviceId = route.targetDeviceId;
    action.payload.targetParameterId = route.targetParameterId;
    action.payload.gain = route.gain;
    return { status: 'resolved', route };
}

function isHostedDetectorPayload(action: RemoveSidechainRouteAction): boolean {
    return action.payload.clapDetector !== undefined || action.payload.vst3Detector !== undefined;
}

function resolveHostedDetectorRoute(action: RemoveSidechainRouteAction) {
    if (action.payload.clapDetector !== undefined && action.payload.vst3Detector !== undefined) {
        return null;
    }
    if (action.payload.clapDetector !== undefined) {
        return resolveClapDetectorRoute(action);
    }
    if (action.payload.vst3Detector !== undefined) {
        return resolveVst3DetectorRoute(action);
    }
    return null;
}

function validateRoute(action: RemoveSidechainRouteAction): boolean {
    if (!isHostedDetectorPayload(action)) {
        return resolveRoute(action).status !== 'conflict';
    }
    return resolveHostedDetectorRoute(action) !== null;
}

export const handleRemoveSidechainRoute = createHandler<'removeSidechainRoute'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => {
        if (action.payload.clapDetector !== undefined && action.payload.vst3Detector !== undefined) {
            return false;
        }
        if (isHostedDetectorPayload(action)) {
            return action.payload.routeId !== undefined && action.payload.targetDeviceId !== undefined;
        }
        return hasCompleteSnapshot(action);
    },
    validate: validateRoute,
    materializeCommandArguments: (action) => {
        if (!validateRoute(action)) {
            throw new Error('Sidechain route arguments conflict with current project state');
        }
    },
    execute: (action) => {
        if (isHostedDetectorPayload(action)) {
            const route = resolveHostedDetectorRoute(action);
            return route ? removeSidechainRouteSnapshot(route) : { status: 'conflict' };
        }
        const resolution = resolveRoute(action);
        if (resolution.status === 'absent') {
            return { status: 'no-write' };
        }
        if (resolution.status === 'conflict') {
            return { status: 'conflict' };
        }
        return removeSidechainRouteSnapshot(resolution.route);
    },
    describe: (action) => {
        if (action.payload.clapDetector !== undefined && action.payload.vst3Detector !== undefined) {
            return { label: 'Remove sidechain route', inverseAction: null };
        }
        if (action.payload.clapDetector !== undefined) {
            return describeClapDetectorRoute(action);
        }
        if (action.payload.vst3Detector !== undefined) {
            return describeVst3DetectorRoute(action);
        }
        const resolution = resolveRoute(action);
        if (resolution.status !== 'resolved') {
            return {
                label: 'Remove sidechain route',
                inverseAction: null,
            };
        }
        return {
            label: 'Remove sidechain route',
            inverseAction: {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: resolution.route.sourceTrackId,
                    targetTrackId: resolution.route.targetTrackId,
                    routeId: resolution.route.id,
                    targetDeviceId: resolution.route.targetDeviceId,
                    targetParameterId: resolution.route.targetParameterId,
                    gain: resolution.route.gain,
                },
            },
        };
    },
    isNoop: (action) => !isHostedDetectorPayload(action) && resolveRoute(action).status === 'absent',
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});

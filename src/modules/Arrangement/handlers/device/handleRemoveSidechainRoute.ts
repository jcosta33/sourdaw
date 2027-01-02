import { getSidechainRoutesForTrack, removeSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';

import { describeClapDetectorRoute, resolveClapDetectorRoute } from './resolveClapDetectorRoute';
import { describeVst3DetectorRoute, resolveVst3DetectorRoute } from './resolveVst3DetectorRoute';
import { isValidSidechainTap, withSidechainSoloReconciliation } from './withSidechainSoloReconciliation';

type RemoveSidechainRouteAction = Extract<AppAction, { type: 'removeSidechainRoute' }>;
type ResolvedSidechainRoute = Omit<SidechainRouteSnapshot, 'tap'> & { readonly tap: 'pre-fader' | 'post-fader' };
type RouteResolution =
    { status: 'resolved'; route: ResolvedSidechainRoute } | { status: 'absent' } | { status: 'conflict' };

function hasSnapshotBaseFields(action: RemoveSidechainRouteAction): boolean {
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

function hasCompleteSnapshot(action: RemoveSidechainRouteAction): boolean {
    const { tap } = action.payload;
    return hasSnapshotBaseFields(action) && (tap === undefined || isValidSidechainTap(tap));
}

function resolveExplicitSnapshotRoute(action: RemoveSidechainRouteAction): RouteResolution | null {
    const { payload } = action;
    const { gain, routeId, targetDeviceId, targetParameterId, tap } = payload;
    if (
        !hasSnapshotBaseFields(action) ||
        routeId === undefined ||
        targetDeviceId === undefined ||
        targetParameterId === undefined ||
        gain === undefined
    ) {
        return null;
    }
    const existingRoute = getSidechainRoutesForTrack(payload.targetTrackId).find(
        (candidate) => candidate.id === routeId
    );
    return {
        status: 'resolved',
        route: {
            id: routeId,
            sourceTrackId: payload.sourceTrackId,
            targetTrackId: payload.targetTrackId,
            targetDeviceId,
            targetParameterId,
            gain,
            tap: tap ?? existingRoute?.tap ?? 'post-fader',
        },
    };
}

function hasAnySnapshotField(payload: RemoveSidechainRouteAction['payload']): boolean {
    return (
        payload.routeId !== undefined ||
        payload.targetDeviceId !== undefined ||
        payload.targetParameterId !== undefined ||
        payload.gain !== undefined ||
        payload.tap !== undefined
    );
}

function resolveRoute(action: RemoveSidechainRouteAction): RouteResolution {
    const { payload } = action;
    if (payload.tap !== undefined && !isValidSidechainTap(payload.tap)) {
        return { status: 'conflict' };
    }
    const explicit = resolveExplicitSnapshotRoute(action);
    if (explicit) {
        return explicit;
    }
    if (hasAnySnapshotField(payload)) {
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
    payload.routeId = route.id;
    payload.targetDeviceId = route.targetDeviceId;
    payload.targetParameterId = route.targetParameterId;
    payload.gain = route.gain;
    payload.tap = route.tap;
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
        return withSidechainSoloReconciliation(removeSidechainRouteSnapshot(resolution.route));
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
                    tap: resolution.route.tap,
                },
            },
        };
    },
    isNoop: (action) => !isHostedDetectorPayload(action) && resolveRoute(action).status === 'absent',
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});

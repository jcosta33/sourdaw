import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { addSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

import { describeClapDetectorRoute, resolveClapDetectorRoute } from './resolveClapDetectorRoute';

type AddSidechainRouteAction = Extract<AppAction, { type: 'addSidechainRoute' }>;
type RouteResolution =
    { status: 'resolved'; route: SidechainRouteSnapshot } | { status: 'absent' } | { status: 'conflict' };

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

function resolveRoute(action: AddSidechainRouteAction): RouteResolution {
    const tracks = getTrackStoreState()?.tracks;
    const targetTrack = tracks?.find((track) => track.id === action.payload.targetTrackId);
    if (!targetTrack) {
        return { status: 'absent' };
    }
    if (tracksAreProtected(action)) {
        return { status: 'conflict' };
    }

    const supportedDevices = targetTrack.devices.flatMap((device) => {
        const capability = getSidechainTargetCapability(device.type);
        return capability ? [{ device, capability }] : [];
    });
    let targetDeviceId = action.payload.targetDeviceId;
    let targetParameterId: string;
    if (targetDeviceId) {
        const target = supportedDevices.find(({ device }) => device.id === targetDeviceId);
        if (!target) {
            return { status: 'conflict' };
        }
        targetParameterId = target.capability.targetParameterId;
    } else {
        if (supportedDevices.length === 0) {
            return { status: 'absent' };
        }
        if (supportedDevices.length !== 1) {
            return { status: 'conflict' };
        }
        const target = supportedDevices[0]!;
        targetDeviceId = target.device.id;
        targetParameterId = target.capability.targetParameterId;
    }

    const routeId = action.payload.routeId ?? `sidechain-${crypto.randomUUID()}`;
    if (action.payload.targetParameterId !== undefined && action.payload.targetParameterId !== targetParameterId) {
        return { status: 'conflict' };
    }
    const gain = action.payload.gain ?? 1;
    action.payload.routeId = routeId;
    action.payload.targetDeviceId = targetDeviceId;
    action.payload.targetParameterId = targetParameterId;
    action.payload.gain = gain;

    return {
        status: 'resolved',
        route: {
            id: routeId,
            sourceTrackId: action.payload.sourceTrackId,
            targetTrackId: action.payload.targetTrackId,
            targetDeviceId,
            targetParameterId,
            gain,
        },
    };
}

function validateRoute(action: AddSidechainRouteAction): boolean {
    if (action.payload.clapDetector === undefined) {
        return resolveRoute(action).status !== 'conflict';
    }
    return resolveClapDetectorRoute(action) !== null && !tracksAreProtected(action);
}

export const handleAddSidechainRoute = createHandler<'addSidechainRoute'>({
    canReapplyAfterDivergence: (action) =>
        action.payload.routeId !== undefined &&
        action.payload.targetDeviceId !== undefined &&
        (action.payload.clapDetector !== undefined ||
            (action.payload.targetParameterId !== undefined && action.payload.gain !== undefined)),
    validate: validateRoute,
    materializeCommandArguments: (action) => {
        if (!validateRoute(action)) {
            throw new Error('Sidechain route arguments conflict with current project state');
        }
    },
    execute: (action) => {
        if (action.payload.clapDetector !== undefined) {
            const route = resolveClapDetectorRoute(action);
            return route && !tracksAreProtected(action) ? addSidechainRouteSnapshot(route) : { status: 'conflict' };
        }
        const resolution = resolveRoute(action);
        if (resolution.status === 'absent') {
            return { status: 'no-write' };
        }
        if (resolution.status === 'conflict') {
            return { status: 'conflict' };
        }
        return addSidechainRouteSnapshot(resolution.route);
    },
    describe: (action) => {
        if (action.payload.clapDetector !== undefined) {
            return describeClapDetectorRoute(action);
        }
        const resolution = resolveRoute(action);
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
                },
            },
        };
    },
    isNoop: (action) => action.payload.clapDetector === undefined && resolveRoute(action).status === 'absent',
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});

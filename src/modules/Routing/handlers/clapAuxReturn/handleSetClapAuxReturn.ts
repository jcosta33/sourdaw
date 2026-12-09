import { clearParkedNativeClapAuxReturn } from '#/modules/AudioEngine/useCases';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';
import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { type RoutingAppAction } from '../../events/routingAppActions';
import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import {
    clapAuxReturnStore,
    describeClapAuxReturnPairRefusal,
    getClapAuxReturns,
    isClapAuxReturn,
    readClapAuxReturn,
} from '../../stores/clapAuxReturnStore';
import { describeClapAuxReturnEndpointRefusal } from '../../useCases/clapAuxReturn/describeClapAuxReturnEndpointRefusal';

type ReturnPayload = Extract<RoutingAppAction, { type: 'setClapAuxReturn' }>['payload'];

function hasStableRoutes({ route, expectedRoute }: ReturnPayload): boolean {
    return (route === null || isClapAuxReturn(route)) && (expectedRoute === null || isClapAuxReturn(expectedRoute));
}

type RoutesByBusId = NonNullable<typeof clapAuxReturnStore.value>['routesByBusId'];

type ReturnEdit = { routes: RoutesByBusId; reason?: never } | { reason: string; routes?: never };

function projectEdit(routes: RoutesByBusId, { route, expectedRoute }: ReturnPayload): ReturnEdit {
    const busId = expectedRoute?.busId ?? route?.busId;
    if (busId === undefined) {
        return { routes };
    }
    const previous = readClapAuxReturn(busId, routes);
    // Old history recorded replacing the only return across Buses as one action.
    const replacesLegacySingleton = route !== null && route.busId !== busId;
    if (
        clapAuxReturnKey(previous) !== clapAuxReturnKey(expectedRoute) ||
        (replacesLegacySingleton && getClapAuxReturns(routes).length !== 1)
    ) {
        return { reason: 'The selected CLAP auxiliary return changed.' };
    }
    const next = Object.fromEntries(Object.entries(routes).filter(([id]) => id !== busId));
    if (route) {
        const reason = describeClapAuxReturnPairRefusal(route, getClapAuxReturns(next));
        if (reason) {
            return { reason };
        }
        return { routes: { ...next, [route.busId]: route } };
    }
    return { routes: next };
}

function routesBeforeAction(context?: HandlerValidationContext): RoutesByBusId {
    let routes = clapAuxReturnStore.value?.routesByBusId ?? {};
    for (const action of context?.actions.slice(0, context.actionIndex) ?? []) {
        if (action.type === 'setClapAuxReturn' && hasStableRoutes(action.payload)) {
            routes = projectEdit(routes, action.payload).routes ?? routes;
        }
    }
    return routes;
}

export const handleSetClapAuxReturn = createHandler<'setClapAuxReturn'>({
    canReapplyAfterDivergence: () => true,
    validate: (action, context) =>
        hasStableRoutes(action.payload) &&
        projectEdit(routesBeforeAction(context), action.payload).routes !== undefined,
    execute: ({ payload }) => {
        if (transportStore.value?.isPlaying || readRecordingEngaged()) {
            return { status: 'conflict', reason: 'Stop playback to change a CLAP auxiliary return.', blocked: true };
        }
        const edit = projectEdit(routesBeforeAction(), payload);
        if (!edit.routes) {
            return { status: 'conflict', reason: edit.reason };
        }
        const reason =
            payload.route && describeClapAuxReturnEndpointRefusal(payload.route, getClapAuxReturns(edit.routes));
        if (reason) {
            return { status: 'conflict', reason, blocked: true };
        }
        clapAuxReturnStore.set({ routesByBusId: edit.routes });
        const previous = payload.expectedRoute;
        const clearParked = () => (previous ? clearParkedNativeClapAuxReturn(previous) : undefined);
        return {
            status: 'written',
            postCommitEffect: { kind: 'runtime-graph', remediation: 'retry' },
            afterCommit: clearParked,
            afterAmbiguousCommit: clearParked,
        };
    },
    isNoop: ({ payload }) =>
        clapAuxReturnKey(payload.route) === clapAuxReturnKey(payload.expectedRoute) &&
        projectEdit(routesBeforeAction(), payload).routes !== undefined,
    describe: (action) => ({
        label: action.payload.route ? 'Set CLAP auxiliary return' : 'Disconnect CLAP auxiliary return',
        inverseAction: {
            type: 'setClapAuxReturn',
            payload: { route: action.payload.expectedRoute, expectedRoute: action.payload.route },
        },
        redoAction: action,
    }),
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'setClapAuxReturn' ||
            inverseAction?.type !== 'setClapAuxReturn' ||
            redoAction?.type !== 'setClapAuxReturn'
        ) {
            return false;
        }
        if (![action.payload, inverseAction.payload, redoAction.payload].every(hasStableRoutes)) {
            return false;
        }
        const from = clapAuxReturnKey(action.payload.expectedRoute);
        const to = clapAuxReturnKey(action.payload.route);
        return (
            clapAuxReturnKey(inverseAction.payload.expectedRoute) === to &&
            clapAuxReturnKey(inverseAction.payload.route) === from &&
            clapAuxReturnKey(redoAction.payload.expectedRoute) === from &&
            clapAuxReturnKey(redoAction.payload.route) === to
        );
    },
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    undoable: true,
});

import { clearParkedNativeClapAuxReturn } from '#/modules/AudioEngine/useCases';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';
import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { type RoutingAppAction } from '../../events/routingAppActions';
import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import { clapAuxReturnStore, isClapAuxReturn } from '../../stores/clapAuxReturnStore';
import { describeClapAuxReturnEndpointRefusal } from '../../useCases/clapAuxReturn/describeClapAuxReturnEndpointRefusal';
import { getClapAuxReturn } from '../../useCases/clapAuxReturn/getClapAuxReturn';

type ReturnPayload = Extract<RoutingAppAction, { type: 'setClapAuxReturn' }>['payload'];

function hasStableRoutes({ route, expectedRoute }: ReturnPayload): boolean {
    return (route === null || isClapAuxReturn(route)) && (expectedRoute === null || isClapAuxReturn(expectedRoute));
}

function routeBeforeAction(context?: HandlerValidationContext) {
    let route = getClapAuxReturn();
    for (const action of context?.actions.slice(0, context.actionIndex) ?? []) {
        if (
            action.type === 'setClapAuxReturn' &&
            clapAuxReturnKey(route) === clapAuxReturnKey(action.payload.expectedRoute)
        ) {
            route = action.payload.route;
        }
    }
    return route;
}

export const handleSetClapAuxReturn = createHandler<'setClapAuxReturn'>({
    canReapplyAfterDivergence: () => true,
    validate: (action, context) =>
        hasStableRoutes(action.payload) &&
        clapAuxReturnKey(routeBeforeAction(context)) === clapAuxReturnKey(action.payload.expectedRoute),
    execute: ({ payload }) => {
        if (transportStore.value?.isPlaying || readRecordingEngaged()) {
            return { status: 'conflict', reason: 'Stop playback to change a CLAP auxiliary return.', blocked: true };
        }
        if (clapAuxReturnKey(getClapAuxReturn()) !== clapAuxReturnKey(payload.expectedRoute)) {
            return { status: 'conflict', reason: 'The selected CLAP auxiliary return changed.' };
        }
        const reason = payload.route && describeClapAuxReturnEndpointRefusal(payload.route);
        if (reason) {
            return { status: 'conflict', reason, blocked: true };
        }
        clapAuxReturnStore.set({ route: payload.route });
        return {
            status: 'written',
            postCommitEffect: { kind: 'runtime-graph', remediation: 'retry' },
            afterCommit: clearParkedNativeClapAuxReturn,
            afterAmbiguousCommit: clearParkedNativeClapAuxReturn,
        };
    },
    isNoop: ({ payload }) =>
        clapAuxReturnKey(getClapAuxReturn()) === clapAuxReturnKey(payload.expectedRoute) &&
        clapAuxReturnKey(payload.route) === clapAuxReturnKey(payload.expectedRoute),
    describe: (action, context) => ({
        label: action.payload.route ? 'Set CLAP auxiliary return' : 'Disconnect CLAP auxiliary return',
        inverseAction: {
            type: 'setClapAuxReturn',
            payload: { route: routeBeforeAction(context), expectedRoute: action.payload.route },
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

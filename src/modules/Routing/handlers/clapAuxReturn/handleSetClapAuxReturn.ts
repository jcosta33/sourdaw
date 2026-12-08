import { clearParkedNativeClapAuxReturn } from '#/modules/AudioEngine/useCases';
import { isTransportIdle } from '#/modules/Transport/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import { clapAuxReturnStore, isClapAuxReturn } from '../../stores/clapAuxReturnStore';
import { describeClapAuxReturnEndpointRefusal } from '../../useCases/clapAuxReturn/describeClapAuxReturnEndpointRefusal';
import { getClapAuxReturn } from '../../useCases/clapAuxReturn/getClapAuxReturn';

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
        (action.payload.route === null || isClapAuxReturn(action.payload.route)) &&
        (action.payload.expectedRoute === null || isClapAuxReturn(action.payload.expectedRoute)) &&
        clapAuxReturnKey(routeBeforeAction(context)) === clapAuxReturnKey(action.payload.expectedRoute),
    execute: ({ payload }) => {
        if (!isTransportIdle()) {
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
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    undoable: true,
});

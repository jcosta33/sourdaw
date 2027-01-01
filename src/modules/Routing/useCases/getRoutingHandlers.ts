import { handleSetClapAuxReturn } from '../handlers/clapAuxReturn/handleSetClapAuxReturn';

export type RoutingHandlers = {
    setClapAuxReturn: typeof handleSetClapAuxReturn;
};

/**
 * Routing’s action handlers for Command registration.
 */
export function getRoutingHandlers(): RoutingHandlers {
    return {
        setClapAuxReturn: handleSetClapAuxReturn,
    };
}

import { handleSetClapAuxReturn } from '../handlers/clapAuxReturn/handleSetClapAuxReturn';
import { handleToggleNodeView } from '../handlers/nodeView/handleToggleNodeView';

export type RoutingHandlers = {
    toggleNodeView: typeof handleToggleNodeView;
    setClapAuxReturn: typeof handleSetClapAuxReturn;
};

/**
 * Routing’s action handlers for Command registration.
 */
export function getRoutingHandlers(): RoutingHandlers {
    return {
        toggleNodeView: handleToggleNodeView,
        setClapAuxReturn: handleSetClapAuxReturn,
    };
}

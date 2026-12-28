import { handleSetAuditionOutput } from '../handlers/controlRoom/handleSetAuditionOutput';
import { handleSwitchMonitor } from '../handlers/controlRoom/handleSwitchMonitor';
import { handleToggleControlRoomDim } from '../handlers/controlRoom/handleToggleControlRoomDim';
import { handleToggleControlRoomMono } from '../handlers/controlRoom/handleToggleControlRoomMono';

export type ControlRoomHandlersMap = {
    setAuditionOutput: typeof handleSetAuditionOutput;
    switchMonitor: typeof handleSwitchMonitor;
    toggleControlRoomDim: typeof handleToggleControlRoomDim;
    toggleControlRoomMono: typeof handleToggleControlRoomMono;
};

/**
 * Merges control-room `ActionHandler` maps for Command. Does **not** call `createHandler` here.
 */
export function getControlRoomHandlers(): ControlRoomHandlersMap {
    return {
        setAuditionOutput: handleSetAuditionOutput,
        switchMonitor: handleSwitchMonitor,
        toggleControlRoomDim: handleToggleControlRoomDim,
        toggleControlRoomMono: handleToggleControlRoomMono,
    };
}

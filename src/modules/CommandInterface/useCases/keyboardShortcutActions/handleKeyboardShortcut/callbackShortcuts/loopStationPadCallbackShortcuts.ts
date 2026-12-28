import { triggerPad } from '#/modules/SessionLauncher/useCases';

import { parseLoopStationPadCallbackId } from '../../../../stores/shortcutStore';

export const loopStationPadShortcut = {
    trigger(id: string): boolean {
        const pad = parseLoopStationPadCallbackId(id);
        if (!pad) {
            return false;
        }
        triggerPad({ row: pad.rowIndex, column: pad.columnIndex, record: pad.record });
        return true;
    },
};

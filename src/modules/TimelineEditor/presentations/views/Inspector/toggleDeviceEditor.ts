import { closePluginGui, openPluginGui } from '#/modules/PluginHost/useCases';

import { type DeviceEditor } from './deriveDeviceSlot';

/** Closes the plugin's own window where it is open, and opens it where it is not. */
export function toggleDeviceEditor(editor: DeviceEditor): void {
    if (editor.isOpen) {
        void closePluginGui(editor.instanceId);
        return;
    }
    void openPluginGui(editor.instanceId);
}

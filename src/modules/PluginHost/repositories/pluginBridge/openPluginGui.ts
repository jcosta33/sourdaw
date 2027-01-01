import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type PluginGuiInfo } from './types';
import { withoutInvokePrefix } from './withoutInvokePrefix';

export async function openPluginGui(instanceId: string): Promise<PluginGuiInfo> {
    if (!isDesktopRuntime()) {
        return { has_gui: false, is_open: false, width: 0, height: 0, window_label: '' };
    }
    try {
        return (await desktopInvoke('open_plugin_gui', { instanceId })) as PluginGuiInfo;
    } catch (error) {
        throw withoutInvokePrefix(error);
    }
}

import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type PluginGuiInfo } from './types';

/** What `ipcRenderer.invoke` puts in front of the text of an error thrown in the main process. */
const ELECTRON_INVOKE_PREFIX = /^Error invoking remote method '[^']*': (?:\w*Error: )?/u;

/** The host's refusal in its own words, which is what the rack shows and compares. */
function withoutInvokePrefix(error: unknown): unknown {
    if (!(error instanceof Error)) {
        return error;
    }
    const message = error.message.replace(ELECTRON_INVOKE_PREFIX, '');
    if (message === error.message) {
        return error;
    }
    return new Error(message, { cause: error });
}

export async function openPluginGui(instanceId: string): Promise<PluginGuiInfo> {
    if (!isDesktopRuntime()) {
        return { has_gui: false, is_open: false, width: 0, height: 0 };
    }
    try {
        return (await desktopInvoke('open_plugin_gui', { instanceId })) as PluginGuiInfo;
    } catch (error) {
        throw withoutInvokePrefix(error);
    }
}

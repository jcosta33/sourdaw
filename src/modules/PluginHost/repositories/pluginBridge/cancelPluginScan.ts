import { desktopCancelPluginScan, isDesktopRuntime } from '#/utils/desktopBridge';

export async function cancelPluginScan(): Promise<boolean> {
    if (!isDesktopRuntime()) {
        return false;
    }
    return desktopCancelPluginScan();
}

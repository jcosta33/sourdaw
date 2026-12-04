import { isDesktopRuntime, desktopInvoke } from '#/utils/desktopBridge';

import type { CrumbsMode } from '../../models/CrumbsTypes';

const pendingModeWrites = new Map<string, Promise<void>>();

export async function setCrumbsMode(instanceId: string, mode: CrumbsMode): Promise<void> {
    if (!isDesktopRuntime()) {
        return;
    }

    async function write(): Promise<void> {
        await desktopInvoke('set_crumbs_mode', { instanceId, mode });
    }
    const previous = pendingModeWrites.get(instanceId);
    const pending = previous ? previous.then(write, write) : write();
    pendingModeWrites.set(instanceId, pending);
    function clear(): void {
        if (pendingModeWrites.get(instanceId) === pending) {
            pendingModeWrites.delete(instanceId);
        }
    }
    void pending.then(clear, clear);
    await pending;
}

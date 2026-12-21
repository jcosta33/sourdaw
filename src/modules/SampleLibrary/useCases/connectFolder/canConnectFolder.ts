import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { canPickBrowserSampleFolder } from '../../repositories/canPickBrowserSampleFolder';

export function canConnectFolder(): boolean {
    return isDesktopRuntime() || canPickBrowserSampleFolder();
}

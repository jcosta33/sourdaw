import { detachedPanelDesktop } from '../../repositories/detachedPanelDesktop';

import type { DetachedPanelId } from '../../models/DetachedPanel';

/** Focus an open detached panel window in the desktop shell. */
export function focusDetachedPanelWindow(panelId: DetachedPanelId): Promise<boolean> {
    return detachedPanelDesktop().focus(panelId);
}

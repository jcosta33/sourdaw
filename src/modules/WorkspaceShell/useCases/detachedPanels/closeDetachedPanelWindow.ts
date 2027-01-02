import { detachedPanelDesktop } from '../../repositories/detachedPanelDesktop';

import type { DetachedPanelId } from '../../models/DetachedPanel';

/** Close an open detached panel window in the desktop shell. */
export function closeDetachedPanelWindow(panelId: DetachedPanelId): Promise<boolean> {
    return detachedPanelDesktop().close(panelId);
}

import { detachedPanelDesktop } from '../../repositories/detachedPanelDesktop';

import type { DetachedPanelId } from '../../models/DetachedPanel';

/** Update the OS window title of a detached panel window in the desktop shell. */
export function setDetachedPanelWindowTitle(panelId: DetachedPanelId, title: string): Promise<boolean> {
    return detachedPanelDesktop().setTitle(panelId, title);
}

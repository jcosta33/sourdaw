import { type KeyboardEvent } from 'react';

import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { type ToasterPanelModel } from './useToasterPanel';

export const getKitsKeyId = (deviceId: string): string => `toaster-kits-key-${deviceId}`;

/**
 * Escape with the kit list open closes the list and hands focus to its key. The event is marked as handled, which
 * keeps the device window open.
 */
export function closeKitsOnEscape(event: KeyboardEvent, panel: ToasterPanelModel): void {
    if (!panel.isKitsOpen || !isPlainEscapePress(event.nativeEvent)) {
        return;
    }
    event.preventDefault();
    panel.onToggleKits();
    document.getElementById(getKitsKeyId(panel.deviceId))?.focus();
}

import { type KeyboardEvent, type MouseEvent } from 'react';

import { isDragGestureActive, isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { type ToasterPanelModel } from './useToasterPanel';

export const getKitsKeyId = (deviceId: string): string => `toaster-kits-key-${deviceId}`;

/**
 * Opened from the keyboard, the list's search field takes the focus as it mounts. Opened by mouse, the focus stays on
 * the key, so that Space still belongs to the key. In a device window it only presses the key.
 */
export function toggleKitsFromKey(event: MouseEvent, panel: ToasterPanelModel): void {
    // A click made by the keyboard counts no presses.
    panel.onToggleKits(event.detail > 0 ? 'pointer' : 'keyboard');
}

/**
 * Escape with the kit list open closes the list and hands focus to its key. The event is marked as handled, which
 * keeps the device window open. It is read on the panel's root, after anything inside that has its own use for it.
 */
export function closeKitsOnEscape(event: KeyboardEvent, panel: ToasterPanelModel): void {
    if (!panel.isKitsOpen || event.nativeEvent.defaultPrevented || !isPlainEscapePress(event.nativeEvent)) {
        return;
    }
    if (isDragGestureActive()) {
        return;
    }
    event.preventDefault();
    // A knob being dragged does not listen for Escape, so the press is taken here to leave list and window as they are.
    if (event.currentTarget.querySelector('[data-dragging]') !== null) {
        return;
    }
    panel.onToggleKits('keyboard');
    document.getElementById(getKitsKeyId(panel.deviceId))?.focus();
}

import { isDomElement, isHtmlElement, isHtmlInputElement } from './domRealm';

export const DEVICE_EDITOR_SELECTOR = '[role="dialog"][data-device-editor][aria-modal="false"]';

const DEVICE_EDITOR_POPOVER_SELECTOR = '[role="dialog"][data-device-editor-popover]:not([aria-modal="true"])';
const DEVICE_EDITOR_SURFACE_SELECTOR = `${DEVICE_EDITOR_SELECTOR}, ${DEVICE_EDITOR_POPOVER_SELECTOR}`;

/** Identifies a non-text floating device window or popover control, yielding to text entry and nested surfaces. */
export function isDeviceEditorControlTarget(target: EventTarget | null): boolean {
    if (!isDomElement(target) || (isHtmlElement(target) && target.isContentEditable)) {
        return false;
    }
    if (
        target.closest(
            'textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"], [data-canvas-editor]'
        )
    ) {
        return false;
    }
    // A value field marks itself while nothing is being typed in it: Undo then belongs to the device.
    if (
        isHtmlInputElement(target) &&
        !target.hasAttribute('data-value-field') &&
        !['range', 'checkbox', 'radio', 'button'].includes(target.type)
    ) {
        return false;
    }
    const surface = target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]');
    return surface?.matches(DEVICE_EDITOR_SURFACE_SELECTOR) === true;
}

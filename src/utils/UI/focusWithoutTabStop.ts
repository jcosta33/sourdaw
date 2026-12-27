/**
 * Focuses a surface that is no tab stop, for when the control that held focus is gone. It takes a
 * tab index only until it blurs, so a mouse press never focuses it.
 */
export function focusWithoutTabStop(element: HTMLElement | null): void {
    if (!element) {
        return;
    }
    element.tabIndex = -1;
    element.addEventListener('blur', () => element.removeAttribute('tabindex'), { once: true });
    element.focus();
}

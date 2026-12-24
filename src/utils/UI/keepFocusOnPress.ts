/**
 * Marks the focusable items of the timeline header: sections, marker flags, chords and adjustment
 * regions. A pointer on any of them takes the focus off whichever one holds it.
 */
export const HEADER_ITEM_PROPS = { 'data-header-item': true } as const;

/**
 * Releases a text field or a header item, so that no menu returns to it and Delete and Space are the
 * clips' and the transport's again. Focus anywhere else stays.
 */
export const releaseHeaderFocus = (): void => {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement)) {
        return;
    }
    if (focused instanceof HTMLInputElement || focused.hasAttribute('data-header-item')) {
        focused.blur();
    }
};

/**
 * A menu that a key opened hands the focus back to its item as it closes, after the press that
 * closed it has been handled. This releases the item as it arrives. The next key or press ends the
 * wait.
 */
const releaseWhenHandedBack = (): void => {
    const stopWaiting = (): void => {
        document.removeEventListener('focusin', release);
        document.removeEventListener('keydown', stopWaiting, true);
        document.removeEventListener('pointerdown', stopWaiting, true);
    };
    const release = (): void => {
        stopWaiting();
        releaseHeaderFocus();
    };
    // Bubbling, so that the item has noted the focus before it is told of losing it.
    document.addEventListener('focusin', release);
    document.addEventListener('keydown', stopWaiting, true);
    document.addEventListener('pointerdown', stopWaiting, true);
};

/**
 * For the mouse down of a header item: the press takes no focus, releases an item's and closes an
 * open menu, which a press that moves no focus and goes no further would otherwise leave open.
 */
export const keepFocusOnPress = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('[role="menu"]')) {
        releaseWhenHandedBack();
        focused.blur();
        return;
    }
    releaseHeaderFocus();
};

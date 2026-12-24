/**
 * For the mouse down of a timeline item: the press takes no focus, so Delete and Space keep acting
 * on what the musician was working with. A text field still ends, as a press elsewhere ends it.
 */
export const keepFocusOnPress = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    if (document.activeElement instanceof HTMLInputElement) {
        document.activeElement.blur();
    }
};

/**
 * Keeps a key that is still down from acting again, until it comes up or the window loses the keyboard. The window
 * hears a key before the document and its controls do, so a repeat neither presses the control that now has the
 * focus nor closes a dialog.
 */
export function swallowKeyRepeats(key: string): void {
    function swallow(event: KeyboardEvent): void {
        if (event.key === key && event.repeat) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }

    function end(): void {
        window.removeEventListener('keydown', swallow, true);
        window.removeEventListener('keyup', endOnRelease, true);
        window.removeEventListener('blur', end);
    }

    function endOnRelease(event: KeyboardEvent): void {
        if (event.key === key) {
            end();
        }
    }

    window.addEventListener('keydown', swallow, true);
    window.addEventListener('keyup', endOnRelease, true);
    window.addEventListener('blur', end);
}

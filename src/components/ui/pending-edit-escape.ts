type EscapeHandler = (event: KeyboardEvent) => void;

/**
 * A surface hears Escape before the field inside it. A field marked `data-pending-edit` takes that press to end its
 * own typing, so the surface stays open and the handler it was given is not asked.
 */
export function leaveEscapeToPendingEdit(onEscapeKeyDown: EscapeHandler | undefined): EscapeHandler {
    return (event) => {
        if (event.target instanceof HTMLElement && event.target.dataset.pendingEdit !== undefined) {
            event.preventDefault();
            return;
        }
        onEscapeKeyDown?.(event);
    };
}

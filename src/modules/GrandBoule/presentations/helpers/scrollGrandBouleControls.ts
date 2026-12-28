import { type KeyboardEvent } from 'react';

export function scrollGrandBouleControls(event: KeyboardEvent<HTMLDivElement>): void {
    const { currentTarget: controls } = event;
    if (
        event.target !== controls ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
    ) {
        return;
    }
    const { clientHeight, scrollHeight, scrollTop } = controls;
    const maxScrollTop = scrollHeight - clientHeight;
    if (maxScrollTop <= 0) {
        return;
    }

    let nextScrollTop: number;
    switch (event.key) {
        case 'PageUp':
            nextScrollTop = scrollTop - clientHeight;
            break;
        case 'PageDown':
            nextScrollTop = scrollTop + clientHeight;
            break;
        case 'Home':
            nextScrollTop = 0;
            break;
        case 'End':
            nextScrollTop = maxScrollTop;
            break;
        default:
            return;
    }

    event.preventDefault();
    controls.scrollTop = Math.min(maxScrollTop, Math.max(0, nextScrollTop));
}

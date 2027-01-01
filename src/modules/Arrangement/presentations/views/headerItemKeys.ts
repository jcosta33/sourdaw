/** What the keys on a focused marker flag or section do, and which item an arrow key reaches. */

import { getMarkerFlagKeyIntent, type MarkerFlagKeyIntent } from './markerFlagKeyboard';

export type HeaderItemFocusTo = Extract<MarkerFlagKeyIntent, { type: 'focus' }>['to'];

type HeaderItemKeyEvent = Parameters<typeof getMarkerFlagKeyIntent>[0] & {
    repeat: boolean;
    preventDefault: () => void;
    currentTarget: Element;
};

type HeaderItemKeyHandlers = {
    focus: (to: HeaderItemFocusTo) => void;
    move: (step: -1 | 1) => void;
    rename: () => void;
    remove: () => void;
    openMenu: (x: number, y: number) => void;
};

export function handleHeaderItemKey(event: HeaderItemKeyEvent, handlers: HeaderItemKeyHandlers): void {
    const intent = getMarkerFlagKeyIntent(event);
    if (!intent) {
        return;
    }
    // Claims the key, so Enter does not also stop the transport nor Delete remove the selected clips.
    event.preventDefault();

    if (intent.type === 'focus') {
        handlers.focus(intent.to);
        return;
    }
    if (intent.type === 'move') {
        handlers.move(intent.step);
        return;
    }
    if (intent.type === 'rename') {
        handlers.rename();
        return;
    }
    if (intent.type === 'delete') {
        // A held key must not work through the whole row of items.
        if (!event.repeat) {
            handlers.remove();
        }
        return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    handlers.openMenu(rect.left, rect.bottom);
}

/** The item a focus key reaches from the one with `itemId`, among items in the order they stand. */
export function getFocusTarget<Item extends { id: string }>(
    ordered: readonly Item[],
    itemId: string,
    to: HeaderItemFocusTo
): Item | undefined {
    const index = ordered.findIndex((candidate) => candidate.id === itemId);
    const targets = {
        previous: ordered[index - 1],
        next: ordered[index + 1],
        first: ordered[0],
        last: ordered.at(-1),
    };
    return targets[to];
}

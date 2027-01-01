import { useLayoutEffect, useRef } from 'react';

/**
 * Whether a blur left the focus where it was: the window losing the focus blurs too, and leaves the
 * blurred element the active one.
 */
export const isFocusStillOn = (blurred: EventTarget): boolean => document.activeElement === blurred;

type ItemFocusRecoveryInput = {
    /** The ids of a header row's items, in the order they stand. */
    orderedIds: readonly string[];
    focusItem: (itemId: string) => void;
    /** Where focus goes when no item is left to take it. */
    focusAfterLast: () => void;
};

/** Which item of a header row holds focus, and where it goes when that item goes. */
export const useItemFocusRecovery = ({ orderedIds, focusItem, focusAfterLast }: ItemFocusRecoveryInput) => {
    /** The item whose button, menu or name field has focus. */
    const focusOwnerRef = useRef<string | null>(null);
    /** An item being deleted by pointer, whose focus moves to no neighbour. */
    const unrecoveredRef = useRef<string | null>(null);
    /** The order at the last render, to find the neighbour of an item that has since gone. */
    const lastOrderRef = useRef<readonly string[]>([]);

    // Delete, undo and a collaborator can all take the focused item away; focus moves on from it.
    useLayoutEffect(() => {
        const lastOrder = lastOrderRef.current;
        lastOrderRef.current = orderedIds;
        const owner = focusOwnerRef.current;
        if (owner === null || orderedIds.includes(owner)) {
            return;
        }
        focusOwnerRef.current = null;
        if (owner === unrecoveredRef.current) {
            return;
        }
        if (document.activeElement !== null && document.activeElement !== document.body) {
            return;
        }
        const index = lastOrder.indexOf(owner);
        const nearest = [...lastOrder.slice(index + 1), ...lastOrder.slice(0, index).reverse()];
        const neighbour = nearest.find((itemId) => orderedIds.includes(itemId));
        if (neighbour === undefined) {
            focusAfterLast();
            return;
        }
        // Named here: a window without the focus sends no focus event to name it by.
        focusOwnerRef.current = neighbour;
        focusItem(neighbour);
    });

    return {
        ownFocus: (itemId: string): void => {
            focusOwnerRef.current = itemId;
        },
        releaseFocus: (): void => {
            focusOwnerRef.current = null;
        },
        /** Ends this item's ownership, and no other's. */
        releaseFocusOf: (itemId: string): void => {
            if (focusOwnerRef.current === itemId) {
                focusOwnerRef.current = null;
            }
        },
        /** An item's blur ends its ownership only when the focus really left it. */
        releaseFocusOnBlur: (event: { target: EventTarget }): void => {
            if (!isFocusStillOn(event.target)) {
                focusOwnerRef.current = null;
            }
        },
        /** Should this item go while it is named here, focus moves to no neighbour; null names none. */
        setUnrecovered: (itemId: string | null): void => {
            unrecoveredRef.current = itemId;
        },
    };
};

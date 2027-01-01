import { useRef } from 'react';

import { useItemFocusRecovery } from '#/components/useItemFocusRecovery';

import { type SetlistState } from '../../stores/setlistStore';
import { focusSetlistRow } from '../helpers/focusSetlistRow';

import { useLastInputWasPointer, useSetlistFocusOrigin } from './useSetlistRowFocus';

// Each is the `data-setlist-control` of a control or scrollable Now card that can leave the panel while it holds the focus.
const FILLED_SET_CONTROLS = ['header-add', 'now', 'previous', 'next'];
const EMPTY_SET_CONTROLS = ['empty-add'];

/**
 * Where the focus goes when what holds it leaves the panel. A key's focus is followed; a pointer's is not,
 * so that Space stays with the transport.
 */
export const useSetlistPanelFocus = ({ items, currentIndex }: Pick<SetlistState, 'items' | 'currentIndex'>) => {
    const listRef = useRef<HTMLDivElement>(null);
    const emptyAddRef = useRef<HTMLButtonElement>(null);
    const lastInputWasPointer = useLastInputWasPointer();
    const itemIds = items.map((item) => item.id);

    const { ownFocus, releaseFocusOf, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: items.length > 0 ? [...FILLED_SET_CONTROLS, ...itemIds] : EMPTY_SET_CONTROLS,
        focusItem: (itemId) => focusSetlistRow(listRef.current, itemIds.indexOf(itemId)),
        // No neighbour is left when the set empties or fills again: its Add takes over, or the current song.
        focusAfterLast: () => {
            if (items.length === 0) {
                emptyAddRef.current?.focus();
                return;
            }
            focusSetlistRow(listRef.current, Math.max(currentIndex, 0));
        },
    });

    const control = useSetlistFocusOrigin<HTMLElement>({
        lastInputWasPointer,
        onKeyboardFocus: (element) => ownFocus(element.dataset.setlistControl ?? ''),
        onPointerTakeover: (element) => releaseFocusOf(element.dataset.setlistControl ?? ''),
        onBlur: releaseFocusOnBlur,
    });

    return {
        listRef,
        emptyAddRef,
        controlFocusHandlers: control.handlers,
        ownFocus,
        releaseFocusOf,
        releaseFocusOnBlur,
        lastInputWasPointer,
    };
};

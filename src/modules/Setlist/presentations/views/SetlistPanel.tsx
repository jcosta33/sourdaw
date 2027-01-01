import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';

import { DEFAULT_SETLIST_ITEM_END_STATE, setlistItemEndStore } from '../../stores/setlistItemEndStore';
import { setlistStore, type SetlistState } from '../../stores/setlistStore';
import { addSetlistItem } from '../../useCases/setlist/addSetlistItem';
import { nextSongName } from '../helpers/nextSongName';
import { useSetlistPanelFocus } from '../hooks/useSetlistPanelFocus';

import { SetlistEmptyState } from './SetlistEmptyState';
import { SetlistNowDisplay } from './SetlistNowDisplay';
import { SetlistSongList } from './SetlistSongList';
import { SetlistToolbar } from './SetlistToolbar';

const DEFAULT_STATE: SetlistState = {
    name: 'Untitled Setlist',
    items: [],
    currentIndex: 0,
    autoAdvance: false,
    countInBars: 1,
};

export const SetlistPanel = (): ReactElement => {
    const state = useStore(setlistStore, DEFAULT_STATE);
    const itemEnd = useStore(setlistItemEndStore, DEFAULT_SETLIST_ITEM_END_STATE);
    const currentItem = state.items[state.currentIndex];
    const isItemEndCurrent = currentItem !== undefined && itemEnd.itemId === currentItem.id;
    const endPassed = isItemEndCurrent && itemEnd.endPassed;
    const blockedByLoop = isItemEndCurrent && itemEnd.blockedByLoop;
    const {
        listRef,
        emptyAddRef,
        controlFocusHandlers,
        ownFocus,
        releaseFocusOf,
        releaseFocusOnBlur,
        lastInputWasPointer,
    } = useSetlistPanelFocus(state);

    const handleAdd = (): void => {
        addSetlistItem(nextSongName(state.items));
    };

    // The pressed Add leaves with the empty state. A screen reader presses with no key, so the press says
    // whether to follow the focus, not what gave it.
    const handleAddFirst = (byKeyboard: boolean): void => {
        if (byKeyboard) {
            ownFocus('empty-add');
        } else {
            releaseFocusOf('empty-add');
        }
        handleAdd();
    };

    const body =
        state.items.length > 0 ? (
            <div className="flex min-h-0 flex-1 gap-2 @max-[720px]/setlist:flex-col @max-[720px]/setlist:gap-1">
                <SetlistNowDisplay
                    items={state.items}
                    currentIndex={state.currentIndex}
                    autoAdvance={state.autoAdvance}
                    endPassed={endPassed}
                    blockedByLoop={blockedByLoop}
                    nowFocusHandlers={controlFocusHandlers}
                    keyFocusHandlers={controlFocusHandlers}
                />
                <SetlistSongList
                    ref={listRef}
                    items={state.items}
                    currentIndex={state.currentIndex}
                    onRowFocus={ownFocus}
                    onRowBlur={releaseFocusOnBlur}
                    onRowRelease={releaseFocusOf}
                    lastInputWasPointer={lastInputWasPointer}
                />
            </div>
        ) : (
            <SetlistEmptyState addRef={emptyAddRef} addFocusHandlers={controlFocusHandlers} onAdd={handleAddFirst} />
        );

    return (
        <Stack className="@container/setlist h-full w-full">
            <SetlistToolbar state={state} onAdd={handleAdd} addFocusHandlers={controlFocusHandlers} />
            {body}
        </Stack>
    );
};

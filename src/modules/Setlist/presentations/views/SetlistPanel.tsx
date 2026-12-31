import { type ReactElement, useRef } from 'react';

import { Plus } from 'lucide-react';
import { flushSync } from 'react-dom';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useItemFocusRecovery } from '#/components/useItemFocusRecovery';
import { useStore } from '#/infra/store/useStore';

import { setlistStore, type SetlistState } from '../../stores/setlistStore';
import { addSetlistItem } from '../../useCases/setlist/addSetlistItem';
import { focusSetlistRow } from '../helpers/focusSetlistRow';
import { nextSongName } from '../helpers/nextSongName';
import { useLastInputWasPointer } from '../hooks/useSetlistRowFocus';

import { SETLIST_SESSION_ONLY_NOTICE, SetlistNowDisplay } from './SetlistNowDisplay';
import { SetlistSongList } from './SetlistSongList';
import { SetlistToolbar } from './SetlistToolbar';

const DEFAULT_STATE: SetlistState = {
    name: 'Untitled Setlist',
    items: [],
    currentIndex: 0,
    autoAdvance: false,
    countInBars: 1,
};

// The header's Add leaves with the last song, so a key's focus on it is recovered as a song's is.
const HEADER_ADD_ID = 'setlist-header-add';

export const SetlistPanel = (): ReactElement => {
    const state = useStore(setlistStore, DEFAULT_STATE);
    const listRef = useRef<HTMLDivElement>(null);
    const addFirstRef = useRef<HTMLButtonElement>(null);
    const itemIds = state.items.map((item) => item.id);
    // A removed song takes its focused control with it. Where a key gave that focus, the next or previous row
    // takes over; a pointer's focus is followed nowhere, so that Space stays with the transport.
    const { ownFocus, releaseFocusOf, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: state.items.length > 0 ? [HEADER_ADD_ID, ...itemIds] : [],
        focusItem: (itemId) => focusSetlistRow(listRef.current, itemIds.indexOf(itemId)),
        focusAfterLast: () => addFirstRef.current?.focus(),
    });
    const lastInputWasPointer = useLastInputWasPointer();

    const headerAddFocusHandlers = {
        onFocus: (): void => {
            if (!lastInputWasPointer()) {
                ownFocus(HEADER_ADD_ID);
            }
        },
        onBlur: releaseFocusOnBlur,
        onPointerDown: (): void => releaseFocusOf(HEADER_ADD_ID),
    };

    const handleAdd = (): void => {
        addSetlistItem(nextSongName(state.items));
    };

    const handleAddFirst = (byKeyboard: boolean): void => {
        flushSync(handleAdd);
        if (byKeyboard) {
            focusSetlistRow(listRef.current, 0);
        }
    };

    const body =
        state.items.length > 0 ? (
            <div className="flex min-h-0 flex-1 gap-2 @max-[560px]/setlist:flex-col @max-[560px]/setlist:gap-1">
                <SetlistNowDisplay
                    items={state.items}
                    currentIndex={state.currentIndex}
                    autoAdvance={state.autoAdvance}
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
            <div className="flex min-h-0 flex-1 overflow-y-auto">
                <div className="m-auto">
                    <DawEmptyState
                        plain
                        title="No songs yet"
                        description={
                            <span title={SETLIST_SESSION_ONLY_NOTICE}>
                                <span aria-hidden="true">Not saved with the project: lost on reload</span>
                                <span className="sr-only">{SETLIST_SESSION_ONLY_NOTICE}</span>
                            </span>
                        }
                        action={
                            <Button
                                ref={addFirstRef}
                                size="xs"
                                aria-label="Add setlist item"
                                data-testid="setlist-add-item"
                                onClick={(event) => handleAddFirst(event.detail === 0)}
                            >
                                <Plus className="size-3" aria-hidden="true" />
                                Add
                            </Button>
                        }
                    />
                </div>
            </div>
        );

    return (
        <Stack className="@container/setlist h-full w-full">
            <SetlistToolbar state={state} onAdd={handleAdd} addFocusHandlers={headerAddFocusHandlers} />
            {body}
        </Stack>
    );
};

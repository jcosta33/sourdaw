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

export const SetlistPanel = (): ReactElement => {
    const state = useStore(setlistStore, DEFAULT_STATE);
    const listRef = useRef<HTMLDivElement>(null);
    const addFirstRef = useRef<HTMLButtonElement>(null);
    const itemIds = state.items.map((item) => item.id);
    // A removed song takes its focused control with it; the next or previous row takes over.
    const { ownFocus, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: itemIds,
        focusItem: (itemId) => focusSetlistRow(listRef.current, itemIds.indexOf(itemId)),
        focusAfterLast: () => addFirstRef.current?.focus(),
    });

    const handleAdd = (): void => {
        addSetlistItem(`Song ${state.items.length + 1}`);
    };

    const handleAddFirst = (): void => {
        flushSync(handleAdd);
        focusSetlistRow(listRef.current, 0);
    };

    const body =
        state.items.length > 0 ? (
            <div className="flex min-h-0 flex-1 gap-2">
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
                />
            </div>
        ) : (
            <div className="flex min-h-0 flex-1 overflow-y-auto">
                <div className="m-auto">
                    <DawEmptyState
                        plain
                        title="No setlist items"
                        description={
                            <>
                                Click &quot;Add&quot; to queue a song or cue for live performance.
                                <span className="mt-2 block">{SETLIST_SESSION_ONLY_NOTICE}</span>
                            </>
                        }
                        action={
                            <Button ref={addFirstRef} size="xs" onClick={handleAddFirst}>
                                <Plus className="size-3" aria-hidden="true" />
                                Add first item
                            </Button>
                        }
                    />
                </div>
            </div>
        );

    return (
        <Stack className="h-full">
            <SetlistToolbar state={state} onAdd={handleAdd} />
            {body}
        </Stack>
    );
};

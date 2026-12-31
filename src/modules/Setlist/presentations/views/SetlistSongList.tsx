import { type ComponentProps, type ReactElement, type Ref, useState } from 'react';

import { type SetlistItem } from '../../stores/setlistStore';
import { useSetlistDragReorder } from '../hooks/useSetlistDragReorder';
import { useSetlistDurationEdit } from '../hooks/useSetlistDurationEdit';

import { SetlistSongRow } from './SetlistSongRow';

type SetlistSongListProps = {
    items: SetlistItem[];
    currentIndex: number;
    ref: Ref<HTMLDivElement>;
    onRowFocus: (itemId: string) => void;
    onRowBlur: NonNullable<ComponentProps<'div'>['onBlur']>;
    /** Stops following this song's focus, so its removal moves the focus nowhere. */
    onRowRelease: (itemId: string) => void;
    lastInputWasPointer: () => boolean;
};

export const SetlistSongList = ({
    items,
    currentIndex,
    ref,
    onRowFocus,
    onRowBlur,
    onRowRelease,
    lastInputWasPointer,
}: SetlistSongListProps): ReactElement => {
    const [editingNameItemId, setEditingNameItemId] = useState<string | null>(null);
    const durationEdit = useSetlistDurationEdit(onRowRelease);
    const drag = useSetlistDragReorder();

    return (
        <div
            ref={ref}
            role="grid"
            aria-label="Setlist items"
            className="@container/songs flex min-w-0 flex-[1_0_400px] flex-col gap-[3px] overflow-y-auto pr-3.5 @max-[720px]/setlist:flex-[1_1_0px] @max-[720px]/setlist:pl-1.5"
        >
            {items.map((item, index) => (
                <SetlistSongRow
                    key={item.id}
                    item={item}
                    index={index}
                    currentIndex={currentIndex}
                    isLast={index === items.length - 1}
                    isEditingName={editingNameItemId === item.id}
                    onEditName={() => setEditingNameItemId(item.id)}
                    onCloseName={() => {
                        onRowRelease(item.id);
                        setEditingNameItemId(null);
                    }}
                    durationEdit={durationEdit}
                    drag={drag}
                    onFocus={() => onRowFocus(item.id)}
                    onBlur={onRowBlur}
                    onRelease={() => onRowRelease(item.id)}
                    lastInputWasPointer={lastInputWasPointer}
                />
            ))}
        </div>
    );
};

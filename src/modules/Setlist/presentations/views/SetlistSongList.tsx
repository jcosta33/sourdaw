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
};

export const SetlistSongList = ({
    items,
    currentIndex,
    ref,
    onRowFocus,
    onRowBlur,
}: SetlistSongListProps): ReactElement => {
    const [editingNameItemId, setEditingNameItemId] = useState<string | null>(null);
    const durationEdit = useSetlistDurationEdit();
    const drag = useSetlistDragReorder();

    return (
        <div
            ref={ref}
            role="grid"
            aria-label="Setlist items"
            className="flex min-w-0 shrink grow basis-[504px] flex-col gap-[3px] overflow-y-auto pr-3.5"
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
                    onCloseName={() => setEditingNameItemId(null)}
                    durationEdit={durationEdit}
                    drag={drag}
                    onFocus={() => onRowFocus(item.id)}
                    onBlur={onRowBlur}
                />
            ))}
        </div>
    );
};

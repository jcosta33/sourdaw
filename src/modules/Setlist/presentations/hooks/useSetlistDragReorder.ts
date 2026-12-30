import { type DragEvent, useRef, useState } from 'react';

import { reorderSetlistItems } from '../../useCases/setlist/reorderSetlistItems';

/** The side of a row a dragged song would land on. */
export type SetlistDropEdge = 'before' | 'after';

export const useSetlistDragReorder = () => {
    const fromIndexRef = useRef<number | null>(null);
    const [fromIndex, setFromIndex] = useState<number | null>(null);
    const [overIndex, setOverIndex] = useState<number | null>(null);

    const start = (index: number): void => {
        fromIndexRef.current = index;
    };

    const over = (event: DragEvent<HTMLDivElement>, index: number): void => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setFromIndex(fromIndexRef.current);
        setOverIndex(index);
    };

    const end = (): void => {
        fromIndexRef.current = null;
        setFromIndex(null);
        setOverIndex(null);
    };

    const drop = (index: number): void => {
        const from = fromIndexRef.current;
        if (from !== null && from !== index) {
            reorderSetlistItems(from, index);
        }
        end();
    };

    // The moved song takes the target's position, so it lands below a target further down the list.
    const dropEdgeAt = (index: number): SetlistDropEdge | null => {
        if (overIndex !== index || fromIndex === null || fromIndex === index) {
            return null;
        }
        if (fromIndex < index) {
            return 'after';
        }
        return 'before';
    };

    return { start, over, drop, end, dropEdgeAt };
};

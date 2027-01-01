import { useRef } from 'react';

type BeatMovesInput = {
    /** Where the item stands in the project now; null once it is gone. */
    read: (itemId: string) => number | null;
    /** Resolves true once the item stands on the beat. */
    write: (itemId: string, beat: number) => Promise<boolean>;
};

/** Moves of a header item by whole beats, which may be asked for faster than they are written. */
export const useBeatMoves = ({ read, write }: BeatMovesInput) => {
    /** The beat each item is headed for, and how many keyboard moves have yet to settle. */
    const pendingMovesRef = useRef(new Map<string, { beat: number; count: number }>());

    /** Resolves to the beat reached, or null when nothing moved. */
    const move = async (itemId: string, step: -1 | 1): Promise<number | null> => {
        // Counted from where the moves still pending will leave it, else from where it stands now.
        const pending = pendingMovesRef.current.get(itemId);
        const from = pending?.beat ?? read(itemId);
        if (from === null) {
            return null;
        }
        const beat = Math.max(0, from + step);
        if (beat === from) {
            return null;
        }
        pendingMovesRef.current.set(itemId, { beat, count: (pending?.count ?? 0) + 1 });

        const moved = await write(itemId, beat);

        const stillPending = pendingMovesRef.current.get(itemId);
        if (stillPending) {
            stillPending.count -= 1;
            if (stillPending.count === 0) {
                pendingMovesRef.current.delete(itemId);
            }
        }
        return moved ? beat : null;
    };

    return move;
};

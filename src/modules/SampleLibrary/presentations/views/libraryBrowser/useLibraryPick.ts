import { useState } from 'react';

import { type SampleRecord } from '../../../models/LibraryTypes';

type UseLibraryPickInput = {
    rootSamples: readonly SampleRecord[];
    shownFiles: readonly SampleRecord[];
};

/**
 * The list cursor and the sample the player shows, the one picked last: the cursor's, or one auditioned from
 * outside the list until the cursor moves.
 */
export function useLibraryPick({ rootSamples, shownFiles }: UseLibraryPickInput) {
    const [activeIndex, setActiveIndex] = useState(0);
    const [unlistedId, setUnlistedId] = useState<string | null>(null);
    const listCursor = Math.min(activeIndex, Math.max(0, shownFiles.length - 1));

    const moveCursor = (index: number): void => {
        setUnlistedId(null);
        setActiveIndex(index);
    };
    const pickSample = (sample: SampleRecord): void => {
        const index = shownFiles.findIndex(({ id }) => id === sample.id);
        if (index === -1) {
            setUnlistedId(sample.id);
            return;
        }
        moveCursor(index);
    };
    const playerSample = rootSamples.find(({ id }) => id === unlistedId) ?? shownFiles[listCursor];

    return { listCursor, playerSample, moveCursor, pickSample };
}

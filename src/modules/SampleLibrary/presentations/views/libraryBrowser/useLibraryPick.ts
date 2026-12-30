import { useState } from 'react';

import { type SampleRecord } from '../../../models/LibraryTypes';

type UseLibraryPickInput = {
    rootSamples: readonly SampleRecord[];
    shownFiles: readonly SampleRecord[];
};

/**
 * The sample picked last, and the list cursor on it. Only a pick changes what the player shows, so another folder,
 * a search or a re-sort leaves it alone.
 */
export function useLibraryPick({ rootSamples, shownFiles }: UseLibraryPickInput) {
    const [pickedId, setPickedId] = useState<string | null>(null);
    const [lastIndex, setLastIndex] = useState(0);

    let listCursor = shownFiles.findIndex(({ id }) => id === pickedId);
    if (listCursor === -1) {
        listCursor = Math.min(lastIndex, Math.max(0, shownFiles.length - 1));
    }
    const playerSample = rootSamples.find(({ id }) => id === pickedId) ?? shownFiles[listCursor];

    const pickSample = (sample: SampleRecord): void => {
        setPickedId(sample.id);
        const index = shownFiles.findIndex(({ id }) => id === sample.id);
        if (index !== -1) {
            setLastIndex(index);
        }
    };
    const moveCursor = (index: number): void => {
        const sample = shownFiles[index];
        if (sample) {
            pickSample(sample);
        }
    };

    return { listCursor, playerSample, moveCursor, pickSample };
}

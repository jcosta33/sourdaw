import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { type LibraryRoot } from '../../../../models/LibraryTypes';
import { defaultLibraryState, libraryStore, type LibraryState } from '../../../../stores/libraryStore';

import { LibraryCrumbTitle } from '../LibraryBrowserSections';

const samplesRoot: LibraryRoot = {
    id: 'root-samples',
    name: 'Samples',
    provider: 'desktop',
    rootRef: '/Users/jose/Samples',
    connectedAt: 0,
    status: 'ready',
    fileCount: 1,
    settings: { recursive: true },
};

function stateAt(activeRootId: string | null, currentFolder: string | null): LibraryState {
    return { ...defaultLibraryState, roots: [samplesRoot], activeRootId, currentFolder };
}

describe('LibraryCrumbTitle', () => {
    beforeEach(() => {
        libraryStore.set(stateAt('root-samples', null));
    });

    it('names the visible root and the Folders destination at a root top level', () => {
        render(<LibraryCrumbTitle activeRoot={samplesRoot} currentFolder={null} />);

        const back = screen.getByRole('button', { name: 'Back to Folders from Samples' });
        expect(back).toHaveAccessibleName('Back to Folders from Samples');
        expect(back).toHaveTextContent('Samples');
        expect(back).toHaveAttribute('title', 'Samples');

        fireEvent.click(back);
        expect(libraryStore.value?.activeRootId).toBeNull();
        expect(libraryStore.value?.currentFolder).toBeNull();
    });

    it('names the visible nested folder and its parent destination', () => {
        libraryStore.set(stateAt('root-samples', 'Drums/Kits'));
        render(<LibraryCrumbTitle activeRoot={samplesRoot} currentFolder="Drums/Kits" />);

        const back = screen.getByRole('button', { name: 'Back to Drums from Kits' });
        expect(back).toHaveAccessibleName('Back to Drums from Kits');
        expect(back).toHaveTextContent('Kits');
        expect(back).toHaveAttribute('title', 'Samples/Drums/Kits');

        fireEvent.click(back);
        expect(libraryStore.value?.activeRootId).toBe('root-samples');
        expect(libraryStore.value?.currentFolder).toBe('Drums');
    });

    it('steps from a first-level folder back to the root top level', () => {
        libraryStore.set(stateAt('root-samples', 'Drums'));
        render(<LibraryCrumbTitle activeRoot={samplesRoot} currentFolder="Drums" />);

        const back = screen.getByRole('button', { name: 'Back to Samples from Drums' });
        expect(back).toHaveAccessibleName('Back to Samples from Drums');
        expect(back).toHaveTextContent('Drums');

        fireEvent.click(back);
        expect(libraryStore.value?.activeRootId).toBe('root-samples');
        expect(libraryStore.value?.currentFolder).toBeNull();
    });
});

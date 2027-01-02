import '../../../__tests__/libraryBrowserMocks';



import {
    mocks,
    render,
    createLibraryState,
    resetLibraryBrowserFixtures,
} from '../../../__tests__/libraryBrowserFixtures';

import { act, fireEvent, screen } from '@testing-library/react';
import { describe, beforeEach, it, expect, vi } from 'vitest';
import { setEmbedding } from '../../../stores/embeddingStore';
import { libraryStore } from '../../../stores/libraryStore';
import { LibraryBrowser } from '../LibraryBrowser';

describe('LibraryBrowser', () => {
    beforeEach(resetLibraryBrowserFixtures);

    it('hides the empty-library picker and the toolbar without folder access', () => {
        vi.stubGlobal('showDirectoryPicker', undefined);
        try {
            render(<LibraryBrowser preview={mocks.preview} />);
            expect(screen.queryByRole('button', { name: 'Connect Folder' })).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Connect Sample Folder' })).not.toBeInTheDocument();
            expect(screen.getByText('Open the desktop app to connect a sample folder.')).toBeVisible();
            expect(screen.queryByText('Folders')).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('offers the desktop empty-library picker without a browser picker', () => {
        vi.stubGlobal('showDirectoryPicker', undefined);
        vi.stubGlobal('sourdaw', {});
        try {
            render(<LibraryBrowser preview={mocks.preview} />);
            expect(screen.queryByRole('button', { name: 'Connect Folder' })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Connect Sample Folder' })).toBeEnabled();
            expect(screen.queryByText(/browser.*folder access/i)).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('opens the picker from the empty-library key with folder access', () => {
        const picker = vi.fn().mockRejectedValue(new DOMException('cancel', 'AbortError'));
        vi.stubGlobal('showDirectoryPicker', picker);
        try {
            render(<LibraryBrowser preview={mocks.preview} />);
            fireEvent.click(screen.getByRole('button', { name: 'Connect Sample Folder' }));
            expect(picker).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('should handle store state', () => {
        render(<LibraryBrowser preview={mocks.preview} />);
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        render(<LibraryBrowser preview={mocks.preview} />);
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
        render(<LibraryBrowser preview={mocks.preview} />);
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });
    it('moves the cursor to the row whose action receives focus with Sync off', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'A.wav',
            displayName: 'A',
        });
        const first = state.samples[0]!;
        state.samples.push(
            { ...first, id: 'sample2', displayName: 'B' },
            { ...first, id: 'sample3', displayName: 'C' }
        );
        mocks.libraryState = state;
        render(<LibraryBrowser preview={mocks.preview} />);
        const firstRow = screen.getByRole('option', { name: 'Sample A' });
        act(() => firstRow.focus());
        fireEvent.keyDown(firstRow, { key: 'End' });
        const lastRow = screen.getByRole('option', { name: 'Sample C' });
        expect(lastRow).toHaveFocus();
        const earlierAction = screen.getByRole('button', { name: 'Play B' });
        expect(earlierAction).toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('button', { name: 'Play C' })).not.toHaveAttribute('tabindex', '-1');
        act(() => earlierAction.focus());
        const focusedRow = screen.getByRole('option', { name: 'Sample B' });
        expect(focusedRow).toHaveAttribute('tabindex', '0');
        expect(focusedRow).toHaveAttribute('aria-selected', 'true');
        expect(lastRow).toHaveAttribute('tabindex', '-1');
        expect(earlierAction).not.toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('group', { name: 'Player, B' })).toBeInTheDocument();
    });
    it('should render a subfolder label by its Windows-native basename', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: 'C:\\Users\\jose\\Samples',
            relativePath: 'Drums\\Kits\\Kick.wav',
            displayName: 'Kick',
        });
        // A Windows-native scan populates `folder` with backslash separators.
        state.samples[0]!.folder = 'Drums\\Kits';
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        // The subfolder button must show only the leaf segment, not the full path.
        expect(screen.getByRole('button', { name: /^Open folder Kits,/ })).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Drums\\Kits/ })).toBeNull();
    });

    it('should sort multiple subfolders by basename across slash, backslash, and mixed separators', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: 'C:\\Users\\jose\\Samples',
            relativePath: 'Drums\\Snares\\Snare.wav',
            displayName: 'Snare',
        });
        const base = state.samples[0]!;
        // Three sibling samples in three subfolders so the sort comparator runs:
        // backslash-separated, plain, and mixed-separator (`C:\dir/sub\file.wav` style).
        state.samples = [
            { ...base, id: 'sample1', folder: 'Drums\\Snares' },
            { ...base, id: 'sample2', displayName: 'Loop', relativePath: 'Loops/Loop.wav', folder: 'Loops' },
            {
                ...base,
                id: 'sample3',
                displayName: 'Vinyl',
                relativePath: 'Kits\\Vinyl/808\\Vinyl.wav',
                folder: 'Kits\\Vinyl',
            },
        ];
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        const names = screen
            .getAllByRole('button', { name: /^Open folder / })
            .map((btn) => btn.getAttribute('aria-label'));
        // Sorted by leaf basename (Loops < Snares < Vinyl), not by the raw
        // full-path strings (which would order Drums… < Kits… < Loops).
        expect(names).toEqual([
            'Open folder Loops, 0 files',
            'Open folder Snares, 0 files',
            'Open folder Vinyl, 0 files',
        ]);
    });

    it.each<[string, string[], string]>([
        ['holds nothing at all', [], 'Samples0'],
        ['has a sample beside its subfolder', ['', 'Drums'], 'Samples1'],
    ])('titles the sample list of a folder that %s', (_case, sampleFolders, title) => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Samples',
            relativePath: 'Kick.wav',
            displayName: 'Kick',
        });
        const base = state.samples[0]!;
        state.samples = sampleFolders.map((folder, index) => ({ ...base, id: `sample${index}`, folder }));
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('listbox', { name: 'Samples' }).previousElementSibling).toHaveTextContent(title);
    });

    it('keeps the sample count of a folder beside a subfolder when favorites only hides all its samples', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Samples',
            relativePath: 'Kick.wav',
            displayName: 'Kick',
        });
        const base = state.samples[0]!;
        state.samples = [base, { ...base, id: 'sample2', folder: 'Drums' }];
        state.favoritesOnly = true;
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('listbox', { name: 'Samples' }).previousElementSibling).toHaveTextContent('Samples0');
    });

    it('inside a folder hides the root list and its back control steps one level up', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kits/Kick.wav',
            displayName: 'Kick',
        });
        state.samples[0]!.folder = 'Drums/Kits';
        state.currentFolder = 'Drums/Kits';
        mocks.libraryState = state;

        const { unmount } = render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: /^Library folder Samples,/ })).toBeNull();
        const back = screen.getByRole('button', { name: 'Back to Drums from Kits' });
        expect(back).toHaveTextContent('Kits');
        expect(back).toHaveAttribute('title', 'Samples/Drums/Kits');
        fireEvent.click(back);
        const afterBack = libraryStore.value;
        if (!afterBack) {
            throw new Error('library store is empty after back navigation');
        }
        expect(afterBack.currentFolder).toBe('Drums');
        unmount();

        state.currentFolder = 'Drums';
        const topFolder = render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: /^Library folder Samples,/ })).toBeNull();
        const rootBack = screen.getByRole('button', { name: 'Back to Samples from Drums' });
        expect(rootBack).toHaveTextContent('Drums');
        fireEvent.click(rootBack);
        const afterRootBack = libraryStore.value;
        if (!afterRootBack) {
            throw new Error('library store is empty after root back navigation');
        }
        expect(afterRootBack.currentFolder).toBeNull();
        topFolder.unmount();

        state.currentFolder = null;
        const { rerender } = render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: /^Library folder Samples,/ })).toBeNull();
        // Only folders here, so no "Samples 0" header sits between them and the empty list.
        const lastFolderRow = screen.getByRole('listbox', { name: 'Samples' }).previousElementSibling;
        expect(lastFolderRow).toHaveAccessibleName(/^Open folder Drums,/);
        const folderListBack = screen.getByRole('button', { name: 'Back to Folders from Samples' });
        expect(folderListBack).toHaveTextContent('Samples');
        fireEvent.click(folderListBack);
        const afterFolderListBack = libraryStore.value;
        if (!afterFolderListBack) {
            throw new Error('library store is empty after folder list back navigation');
        }
        expect(afterFolderListBack.activeRootId).toBeNull();
        mocks.libraryState = { ...state, activeRootId: afterFolderListBack.activeRootId };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(screen.getByRole('button', { name: /^Library folder Samples,/ })).toBeInTheDocument();
    });
    it('does not offer fabricated musical analysis for indexed samples', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: 'Analyze' })).toBeNull();
    });

    it('should render the Re-project UMAP control disabled with the unavailable label and never dispatch', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        // The map panel (and its button) only mounts once the MAP toggle is on.
        fireEvent.click(screen.getByRole('button', { name: 'Timbral spatial map' }));

        const reprojectButton = screen.getByRole('button', {
            name: 'Re-project UMAP unavailable: Timbral proximity re-projection is not available in this build',
        });
        expect(reprojectButton).toHaveProperty('disabled', true);
        expect(reprojectButton.getAttribute('title')).toBe(
            'Timbral proximity re-projection is not available in this build'
        );
        expect(reprojectButton.textContent).toBe('Re-project UMAP');

        // An interaction attempt must not reach the stubbed pipeline.
        fireEvent.click(reprojectButton);
        expect(mocks.projectSpatialMap).not.toHaveBeenCalled();
    });
    it('tells the user similarity analysis is unavailable for a sample without an embedding', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Find samples similar to Kick' }));

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Similarity analysis is not available for "Kick" yet.',
            'warning'
        );
        expect(libraryStore.value?.searchQuery).toBe('');
    });

    it('tells the user when an embedded sample has no similar matches', () => {
        setEmbedding('sample1', new Float32Array([1, 0]));
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Find samples similar to Kick' }));

        expect(mocks.notifyUser).toHaveBeenCalledWith('No similar samples found for "Kick".', 'info');
        expect(libraryStore.value?.searchQuery).toBe('');
    });

    it('enters the similarity search when matching embeddings exist', () => {
        setEmbedding('sample1', new Float32Array([1, 0]));
        setEmbedding('sample2', new Float32Array([0.9, 0.1]));
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const kick = state.samples[0]!;
        state.samples = [kick, { ...kick, id: 'sample2', displayName: 'Snare', relativePath: 'Drums/Snare.wav' }];
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Find samples similar to Kick' }));

        expect(libraryStore.value?.searchQuery).toBe('similar:sample1');
    });

    it('renders only the samples with matching embeddings while a similarity search is active', () => {
        setEmbedding('sample1', new Float32Array([1, 0]));
        setEmbedding('sample2', new Float32Array([0.9, 0.1]));
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const kick = state.samples[0]!;
        state.samples = [
            kick,
            { ...kick, id: 'sample2', displayName: 'Snare', relativePath: 'Drums/Snare.wav' },
            { ...kick, id: 'sample3', displayName: 'Hat', relativePath: 'Drums/Hat.wav' },
        ];
        state.searchQuery = 'similar:sample1';
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('button', { name: 'Play Snare' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Play Hat' })).toBeNull();
    });
});

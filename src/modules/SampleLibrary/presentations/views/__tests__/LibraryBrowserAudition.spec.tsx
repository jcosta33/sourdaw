import '../../../__tests__/libraryBrowserMocks';



import {
    mocks,
    render,
    createLibraryState,
    resetLibraryBrowserFixtures,
} from '../../../__tests__/libraryBrowserFixtures';

import { useLayoutEffect } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { describe, beforeEach, it, expect, vi } from 'vitest';
import { LibraryBrowser } from '../LibraryBrowser';

function LayoutStopProbe({ onLayout }: { onLayout: () => void }): null {
    useLayoutEffect(() => {
        onLayout();
    });
    return null;
}

describe('LibraryBrowser', () => {
    beforeEach(resetLibraryBrowserFixtures);

    it('does not call playFile if preview is stopped while file acquisition is pending', async () => {
        let resolveFile!: (file: File) => void;
        const filePromise = new Promise<File>((resolve) => {
            resolveFile = resolve;
        });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockReturnValue(filePromise);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        const { rerender } = render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        rerender(<LibraryBrowser preview={{ ...mocks.preview, playingId: 'sample1' }} />);
        fireEvent.click(screen.getByRole('button', { name: 'Stop Kick' }));

        resolveFile(new File(['audio'], 'Kick.wav', { type: 'audio/wav' }));
        await filePromise;

        expect(mocks.preview.playFile).not.toHaveBeenCalled();
    });

    it('plays only the latest audition under reversed file-acquisition completion order', async () => {
        let resolveFile1!: (file: File) => void;
        let resolveFile2!: (file: File) => void;
        const file1Promise = new Promise<File>((resolve) => {
            resolveFile1 = resolve;
        });
        const file2Promise = new Promise<File>((resolve) => {
            resolveFile2 = resolve;
        });

        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockReturnValueOnce(file1Promise).mockReturnValueOnce(file2Promise);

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
            {
                ...kick,
                id: 'sample2',
                displayName: 'Snare',
                relativePath: 'Drums/Snare.wav',
            },
        ];
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        // Click sample 1 (deferred file 1)
        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        // Click sample 2 (deferred file 2)
        fireEvent.click(screen.getByRole('button', { name: 'Play Snare' }));

        // Resolve file 2 first
        const file2 = new File(['snare'], 'Snare.wav', { type: 'audio/wav' });
        resolveFile2(file2);
        await file2Promise;

        expect(mocks.preview.playFile).toHaveBeenCalledWith('sample2', file2);
        expect(mocks.preview.playFile).not.toHaveBeenCalledWith('sample1', expect.anything());

        // Resolve file 1 second
        const file1 = new File(['kick'], 'Kick.wav', { type: 'audio/wav' });
        resolveFile1(file1);
        await file1Promise;

        // Verify mocks.preview.playFile is called for sample 2 and NOT for sample 1
        expect(mocks.preview.playFile).toHaveBeenCalledTimes(1);
        expect(mocks.preview.playFile).toHaveBeenCalledWith('sample2', file2);
        expect(mocks.preview.playFile).not.toHaveBeenCalledWith('sample1', expect.anything());
    });

    it('does not call playFile if LibraryBrowser unmounts while file acquisition is pending', async () => {
        let resolveFile!: (file: File) => void;
        const filePromise = new Promise<File>((resolve) => {
            resolveFile = resolve;
        });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockReturnValue(filePromise);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        const { unmount } = render(<LibraryBrowser preview={mocks.preview} />);

        // Click sample
        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        // Unmount component
        unmount();

        // Resolve file promise
        resolveFile(new File(['audio'], 'Kick.wav', { type: 'audio/wav' }));
        await filePromise;

        // Verify mocks.preview.playFile was not called
        expect(mocks.preview.playFile).not.toHaveBeenCalled();
    });

    it('does not stop playback when re-rendered with an updated preview reference', () => {
        const preview = { ...mocks.preview, stop: vi.fn(), playingId: null };
        const { rerender } = render(<LibraryBrowser preview={preview} />);

        const updatedPreview = { ...mocks.preview, stop: vi.fn(), playingId: 'sample-1' };
        rerender(<LibraryBrowser preview={updatedPreview} />);

        expect(preview.stop).not.toHaveBeenCalled();
        expect(updatedPreview.stop).not.toHaveBeenCalled();
    });

    it('stops preview on unmount', () => {
        const preview = { ...mocks.preview, stop: vi.fn() };
        const { unmount } = render(<LibraryBrowser preview={preview} />);
        unmount();
        expect(preview.stop).toHaveBeenCalledTimes(1);
    });

    it('stops the replacement preview handle on unmount after the preview prop changes', () => {
        const initialPreview = { ...mocks.preview, stop: vi.fn() };
        const updatedPreview = { ...mocks.preview, stop: vi.fn() };
        const { rerender, unmount } = render(<LibraryBrowser preview={initialPreview} />);

        rerender(<LibraryBrowser preview={updatedPreview} />);
        unmount();

        expect(initialPreview.stop).not.toHaveBeenCalled();
        expect(updatedPreview.stop).toHaveBeenCalledTimes(1);
    });

    it('uses the latest preview stop handle for a layout-effect handler after the preview prop changes', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const initialPreview = { ...mocks.preview, playingId: 'sample1', stop: vi.fn() };
        const updatedPreview = { ...mocks.preview, playingId: 'sample1', stop: vi.fn() };
        let stopOnLayout = false;
        const layoutProbe = () => (
            <LayoutStopProbe
                onLayout={() => {
                    if (stopOnLayout) {
                        screen.getByRole('button', { name: 'Stop Kick' }).click();
                    }
                }}
            />
        );
        const { rerender } = render(
            <>
                <LibraryBrowser preview={initialPreview} />
                {layoutProbe()}
            </>
        );

        stopOnLayout = true;
        rerender(
            <>
                <LibraryBrowser preview={updatedPreview} />
                {layoutProbe()}
            </>
        );

        expect(updatedPreview.stop).toHaveBeenCalledTimes(1);
        expect(initialPreview.stop).not.toHaveBeenCalled();
    });
});

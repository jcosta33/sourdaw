import '../../../__tests__/libraryBrowserMocks';



import {
    mocks,
    render,
    createLibraryState,
    resetLibraryBrowserFixtures,
} from '../../../__tests__/libraryBrowserFixtures';

import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, beforeEach, it, expect, vi } from 'vitest';
import { toBpm } from '../../../models/LibraryTypes';
import { LibraryBrowser } from '../LibraryBrowser';

const toggleSync = () => fireEvent.click(screen.getByRole('button', { name: 'Sync to project tempo' }));
const sourceBpmFigure = () => screen.getByRole('button', { name: /^Source BPM .*, type to change$/ });

function enterSourceBpm(value: string): void {
    fireEvent.click(sourceBpmFigure());
    const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
}

describe('LibraryBrowser', () => {
    beforeEach(resetLibraryBrowserFixtures);

    it('sends a source BPM only for the candidate it was entered for, while Raw stays the default', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'First.wav',
            displayName: 'First',
        });
        const first = state.samples[0]!;
        state.samples.push({ ...first, id: 'sample2', relativePath: 'Second.wav', displayName: 'Second' });
        mocks.libraryState = state;
        const buffer = { duration: 1 } as AudioBuffer;
        const schedule = () => null;
        mocks.preview.prepareSync.mockReturnValue(schedule);
        mocks.getCachedAudioBuffer.mockReturnValue(buffer);
        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play First' }));
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample1', buffer);

        toggleSync();
        enterSourceBpm('120');
        fireEvent.click(screen.getByRole('button', { name: 'Play First' }));
        expect(mocks.preview.prepareSync).toHaveBeenLastCalledWith(120);
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample1', buffer, schedule);

        fireEvent.click(screen.getByRole('button', { name: 'Play Second' }));
        expect(mocks.preview.play).toHaveBeenCalledTimes(2);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');

        toggleSync();
        fireEvent.click(screen.getByRole('button', { name: 'Play Second' }));
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample2', buffer);
    });

    it('keeps explicit drafts for the same record and discards them after replacement', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'Kick.wav',
            displayName: 'Kick',
        });
        const sample = state.samples[0]!;
        sample.analysis = { bpm: toBpm(120) };
        sample.sync = { ...sample.sync, mtimeMs: 1 };
        mocks.libraryState = state;
        const { rerender } = render(<LibraryBrowser preview={mocks.preview} />);
        toggleSync();
        expect(sourceBpmFigure()).toHaveTextContent('120');
        enterSourceBpm('');
        state.samples[0] = { ...sample, favorite: true };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        enterSourceBpm('401');
        state.samples[0] = { ...sample, favorite: true };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveTextContent('401');
        expect(sourceBpmFigure()).toHaveAccessibleDescription(/Source BPM is invalid/);
        state.samples[0] = { ...sample, sync: { ...sample.sync, mtimeMs: 2 } };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveTextContent('120');
        state.samples[0] = { ...sample, sync: { ...sample.sync, mtimeMs: 1 } };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveTextContent('120');
    });

    it('describes each focused candidate before Sync playback and keeps BPM specific to it', async () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'A.wav',
            displayName: 'A known',
        });
        const first = state.samples[0]!;
        first.analysis = { bpm: toBpm(120) };
        state.samples.push(
            { ...first, id: 'sample2', displayName: 'B one shot', analysis: undefined },
            { ...first, id: 'sample3', displayName: 'C rhythm', analysis: undefined }
        );
        mocks.libraryState = state;
        const buffer = { duration: 1 } as AudioBuffer;
        const schedule = () => null;
        mocks.preview.prepareSync.mockReturnValue(schedule);
        mocks.getCachedAudioBuffer.mockReturnValue(buffer);
        render(<LibraryBrowser preview={mocks.preview} />);
        toggleSync();
        const known = screen.getByRole('option', { name: "Sample A known, 120 BPM, fits the song's tempo" });
        act(() => known.focus());
        fireEvent.keyDown(known, { key: 'Enter' });
        expect(mocks.preview.prepareSync).toHaveBeenLastCalledWith(120);
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample1', buffer, schedule);
        fireEvent.keyDown(known, { key: 'ArrowDown' });
        const oneShot = screen.getByRole('option', { name: 'Sample B one shot' });
        expect(oneShot).toHaveFocus();
        expect(oneShot).toHaveAccessibleDescription(/source BPM.*unknown/i);
        const player = await screen.findByRole('group', { name: 'Player, B one shot' });
        expect(player).toHaveTextContent(/source BPM is unknown/i);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        fireEvent.keyDown(oneShot, { key: 'Enter' });
        fireEvent.keyDown(oneShot, { key: ' ' });
        fireEvent.keyDown(oneShot, { key: 'ArrowDown' });
        const rhythm = screen.getByRole('option', { name: 'Sample C rhythm' });
        expect(rhythm).toHaveFocus();
        for (const button of within(oneShot).getAllByRole('button')) {
            expect(button).toHaveAttribute('tabindex', '-1');
        }
        expect(screen.getByRole('button', { name: 'Play C rhythm' })).not.toHaveAttribute('tabindex', '-1');
        expect(rhythm).toHaveAccessibleDescription(/source BPM.*unknown/i);
        expect(screen.getByRole('button', { name: 'Play C rhythm' })).toHaveAccessibleDescription(
            /source BPM.*unknown/i
        );
        fireEvent.keyDown(rhythm, { key: 'Enter' });
        fireEvent.keyDown(rhythm, { key: ' ' });
        expect(mocks.preview.prepareSync).toHaveBeenCalledTimes(1);
        expect(mocks.preview.play).toHaveBeenCalledTimes(1);
        expect(mocks.preview.playFile).not.toHaveBeenCalled();
        enterSourceBpm('401');
        expect(rhythm).toHaveAccessibleDescription(/source BPM.*invalid/i);
        fireEvent.keyDown(rhythm, { key: 'Enter' });
        expect(mocks.preview.prepareSync).toHaveBeenCalledTimes(1);
        enterSourceBpm('90');
        fireEvent.keyDown(rhythm, { key: 'Enter' });
        expect(mocks.preview.prepareSync).toHaveBeenLastCalledWith(90);
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample3', buffer, schedule);
        act(() => screen.getByRole('button', { name: 'Play B one shot' }).focus());
        await screen.findByRole('group', { name: 'Player, B one shot' });
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        toggleSync();
        expect(screen.getByRole('button', { name: 'Play B one shot' })).not.toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('button', { name: 'Play C rhythm' })).toHaveAttribute('tabindex', '-1');
        fireEvent.keyDown(oneShot, { key: ' ' });
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample2', buffer);
        expect(mocks.preview.prepareSync).toHaveBeenCalledTimes(2);
    });
    it('drags only the row’s own Sync tempo and preserves a deliberate Raw drag', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'First.wav',
            displayName: 'First',
        });
        const first = state.samples[0]!;
        state.samples.push({ ...first, id: 'sample2', relativePath: 'Second.wav', displayName: 'Second' });
        mocks.libraryState = state;
        render(<LibraryBrowser preview={mocks.preview} />);

        toggleSync();
        enterSourceBpm('120');
        const firstRow = screen.getByRole('option', { name: 'Sample First' });
        const secondRow = screen.getByRole('option', { name: 'Sample Second' });
        const dataTransfer = { setData: vi.fn<(type: string, data: string) => void>(), effectAllowed: '' };

        fireEvent.dragStart(firstRow, { dataTransfer });
        expect(dataTransfer.setData).toHaveBeenCalledWith(
            'application/x-sourdaw-sample',
            JSON.stringify({
                name: 'First',
                id: 'sample1',
                path: 'First.wav',
                libraryRootId: 'root1',
                timing: { mode: 'sync', sourceBpm: 120 },
            })
        );
        expect(dataTransfer.effectAllowed).toBe('copy');

        dataTransfer.setData.mockClear();
        expect(fireEvent.dragStart(secondRow, { dataTransfer })).toBe(false);
        expect(dataTransfer.setData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Enter a source BPM from 20 to 400, or turn off Sync to place the original audio.',
            'warning'
        );

        toggleSync();
        fireEvent.dragStart(secondRow, { dataTransfer });
        expect(dataTransfer.setData).toHaveBeenCalledWith(
            'application/x-sourdaw-sample',
            JSON.stringify({
                name: 'Second',
                id: 'sample2',
                path: 'Second.wav',
                libraryRootId: 'root1',
                timing: { mode: 'raw' },
            })
        );
    });
    it('offers no add control on a row when the embedding surface supplies no placement', () => {
        mocks.libraryState = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: 'browser-root',
            relativePath: 'Loops/Texture.wav',
            displayName: 'Texture',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('button', { name: 'Play Texture' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Add Texture to track' })).toBeNull();
    });

    it('hands the row sample to the supplied placement when its add control is pressed', () => {
        mocks.libraryState = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: 'browser-root',
            relativePath: 'Loops/Texture.wav',
            displayName: 'Texture',
        });
        const onAddSample = vi.fn();

        render(<LibraryBrowser preview={mocks.preview} onAddSample={onAddSample} />);
        fireEvent.click(screen.getByRole('button', { name: 'Add Texture to track' }));

        expect(onAddSample).toHaveBeenCalledTimes(1);
        expect(onAddSample).toHaveBeenCalledWith({
            id: 'sample1',
            name: 'Texture',
            path: 'Loops/Texture.wav',
            libraryRootId: 'root1',
            timing: { mode: 'raw' },
        });
    });

    it('honors Sync timing and refuses missing source BPM when adding a row to track', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: 'browser-root',
            relativePath: 'First.wav',
            displayName: 'First',
        });
        const first = state.samples[0]!;
        state.samples.push({ ...first, id: 'sample2', relativePath: 'Second.wav', displayName: 'Second' });
        mocks.libraryState = state;
        const onAddSample = vi.fn();

        render(<LibraryBrowser preview={mocks.preview} onAddSample={onAddSample} />);
        toggleSync();
        enterSourceBpm('120');

        fireEvent.click(screen.getByRole('button', { name: 'Add First to track' }));
        expect(onAddSample).toHaveBeenCalledTimes(1);
        expect(onAddSample).toHaveBeenLastCalledWith({
            id: 'sample1',
            name: 'First',
            path: 'First.wav',
            libraryRootId: 'root1',
            timing: { mode: 'sync', sourceBpm: 120 },
        });

        fireEvent.click(screen.getByRole('button', { name: 'Add Second to track' }));
        expect(onAddSample).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Enter a source BPM from 20 to 400, or turn off Sync to place the original audio.',
            'warning'
        );

        toggleSync();
        fireEvent.click(screen.getByRole('button', { name: 'Add Second to track' }));
        expect(onAddSample).toHaveBeenCalledTimes(2);
        expect(onAddSample).toHaveBeenLastCalledWith({
            id: 'sample2',
            name: 'Second',
            path: 'Second.wav',
            libraryRootId: 'root1',
            timing: { mode: 'raw' },
        });
    });
});

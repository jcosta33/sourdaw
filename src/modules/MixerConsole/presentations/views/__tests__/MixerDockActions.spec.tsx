import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    deleteMixerSnapshot,
    recallMixerSnapshot,
    renameMixerSnapshot,
    restoreMixerChannels,
    saveMixerSnapshot,
} from '#/modules/Arrangement/useCases';
import { executeUserAppAction, pushUndoEntry } from '#/modules/Command/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { MixerDockActions } from '../MixerDockActions';

const snapshotList = vi.hoisted(() => ({ current: [] as { id: string; name: string }[] }));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getMixerSnapshots: vi.fn(() => [...snapshotList.current]),
    saveMixerSnapshot: vi.fn(),
    recallMixerSnapshot: vi.fn(),
    restoreMixerChannels: vi.fn(),
    renameMixerSnapshot: vi.fn((id: string, name: string) => {
        snapshotList.current = snapshotList.current.map((entry) => (entry.id === id ? { id, name } : entry));
    }),
    deleteMixerSnapshot: vi.fn((id: string) => {
        snapshotList.current = snapshotList.current.filter((entry) => entry.id !== id);
    }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
}));

const setTracks = (soloed: boolean): void => {
    const keys = createTrack({ id: 'keys', name: 'Keys', kind: 'audio', withoutDefaultDevice: true });
    const bass = createTrack({ id: 'bass', name: 'Bass', kind: 'audio', withoutDefaultDevice: true });
    trackStore.set({ tracks: [{ ...keys, soloed }, bass], selectedTrackId: null, ghostClips: [] });
};

const options = (): HTMLElement => screen.getByRole('button', { name: 'Mixer options' });
const openMenu = (): void => {
    fireEvent.pointerDown(options(), { pointerId: 1 });
};
const item = (name: string | RegExp): HTMLElement => screen.getByRole('menuitem', { name });
const openRecall = (): void => {
    openMenu();
    fireEvent.click(screen.getByTestId('mixer-recall-snapshot'));
};
const startRename = (): HTMLElement => {
    openRecall();
    fireEvent.click(item('Rename Verse'));
    return screen.getByRole('textbox', { name: 'New name for Verse' });
};

beforeEach(() => {
    vi.clearAllMocks();
    snapshotList.current = [
        { id: 'verse', name: 'Verse' },
        { id: 'chorus', name: 'Chorus' },
    ];
    setTracks(false);
});

afterEach(() => {
    cleanup();
    workspaceStore.set(defaultWorkspaceState);
    trackStore.set(null);
});

describe('mixer solo readout', () => {
    it('shows the count and Clear only while a track is soloed', () => {
        render(<MixerDockActions />);
        expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();

        act(() => setTracks(true));

        expect(screen.getByText('1 soloed')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
    });

    it('clears the solos and leaves the focus on the mixer options key', () => {
        setTracks(true);
        render(<MixerDockActions />);

        fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'clearSolos' });
        expect(options()).toHaveFocus();
    });
});

describe('mixer menu', () => {
    it.each([
        ['Inserts', 'mixerInsertsShown'],
        ['Sends', 'mixerSendsShown'],
        ['Inputs and Outputs', 'mixerRoutingShown'],
    ] as const)('checks %s on and off and stays open', (label, key) => {
        render(<MixerDockActions />);
        openMenu();
        const entry = screen.getByRole('menuitemcheckbox', { name: label });

        fireEvent.click(entry);
        expect(entry).toHaveAttribute('aria-checked', 'true');
        expect(workspaceStore.value?.[key]).toBe(true);

        fireEvent.click(entry);
        expect(entry).toHaveAttribute('aria-checked', 'false');
        expect(workspaceStore.value?.[key]).toBe(false);
    });

    it('sets the strip width and stays open', () => {
        render(<MixerDockActions />);
        openMenu();

        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Wide' }));

        expect(workspaceStore.value?.channelStripWidth).toBe('wide');
        expect(screen.getByRole('menuitemradio', { name: 'Wide' })).toHaveAttribute('aria-checked', 'true');
    });

    it('offers Clear All Solos only while a track is soloed', () => {
        render(<MixerDockActions />);
        openMenu();
        expect(item(/^Clear All Solos/)).toHaveAttribute('aria-disabled', 'true');

        act(() => setTracks(true));
        fireEvent.click(item(/^Clear All Solos/));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'clearSolos' });
    });

    it('adds a VCA track', () => {
        render(<MixerDockActions />);
        openMenu();

        fireEvent.click(item('New VCA Track'));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'addTrack', payload: { kind: 'vca' } });
    });

    it('saves a snapshot under the next number', () => {
        render(<MixerDockActions />);
        openMenu();

        fireEvent.click(item('Save Snapshot'));

        expect(saveMixerSnapshot).toHaveBeenCalledWith('Snapshot 3');
    });

    it('opens Mix Health and gives the focus back to the mixer options key when it closes', async () => {
        render(<MixerDockActions />);
        openMenu();

        fireEvent.click(item('Mix Health'));
        const dialog = await screen.findByRole('dialog');
        fireEvent.keyDown(dialog, { key: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        await waitFor(() => expect(options()).toHaveFocus());
    });
});

describe('mixer snapshots', () => {
    it('cannot be recalled while there are none', () => {
        snapshotList.current = [];
        render(<MixerDockActions />);
        openMenu();

        expect(screen.getByTestId('mixer-recall-snapshot')).toHaveAttribute('aria-disabled', 'true');
    });

    it('recalls with one undo entry whose callbacks restore and recall again', () => {
        const previous = [{ trackId: 'keys', gain: 0.8, pan: 0, muted: false, soloed: false }];
        vi.mocked(recallMixerSnapshot).mockReturnValueOnce(previous);
        render(<MixerDockActions />);
        openRecall();

        fireEvent.click(item('Verse'));

        expect(recallMixerSnapshot).toHaveBeenCalledWith('verse');
        expect(pushUndoEntry).toHaveBeenCalledWith('Recall mixer snapshot', expect.any(Function), expect.any(Function));
        const [, undo, redo] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        void undo();
        expect(restoreMixerChannels).toHaveBeenCalledWith(previous);
        void redo?.();
        expect(recallMixerSnapshot).toHaveBeenCalledTimes(2);
    });

    it('commits a trimmed name on Enter and returns the focus to its row', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: '  Drum bus ' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(renameMixerSnapshot).toHaveBeenCalledWith('verse', 'Drum bus');
        expect(item('Drum bus')).toHaveFocus();
    });

    it('commits the typed name when the input loses the focus', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: 'Drum bus' } });
        fireEvent.blur(input);

        expect(renameMixerSnapshot).toHaveBeenCalledWith('verse', 'Drum bus');
    });

    it('drops a blank name', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.blur(input);

        expect(renameMixerSnapshot).not.toHaveBeenCalled();
        expect(item('Verse')).toBeInTheDocument();
    });

    it('keeps the menu away from typing and from an Enter that ends a composition', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'c' });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

        expect(input).toHaveFocus();
        expect(renameMixerSnapshot).not.toHaveBeenCalled();
    });

    it('cancels the rename alone on Escape', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: 'Drum bus' } });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(renameMixerSnapshot).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(item('Verse')).toHaveFocus();
    });

    it('moves the focus to the next snapshot when one is deleted, then to the mixer options key', async () => {
        render(<MixerDockActions />);
        openRecall();

        fireEvent.click(item('Delete Verse'));
        expect(deleteMixerSnapshot).toHaveBeenCalledWith('verse');
        expect(item('Chorus')).toHaveFocus();

        fireEvent.click(item('Delete Chorus'));
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        await waitFor(() => expect(options()).toHaveFocus());
    });

    // The global shortcut layer gates Delete / Backspace on closest('[role="menu"]') (#3618):
    // outside one, a Delete from the list deletes the arrangement clips behind it.
    it('lists the snapshots inside a menu', () => {
        render(<MixerDockActions />);
        openRecall();

        expect(item('Verse').closest('[role="menu"]')).not.toBeNull();
    });
});

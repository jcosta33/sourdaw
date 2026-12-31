import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mixerSnapshotStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { MixerDockActions } from '../MixerDockActions';

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const stores = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    const { createStore } = await import('#/infra/store/createStore');
    return { ...stores, mixerSnapshotStore: createStore<NonNullable<typeof stores.mixerSnapshotStore.value>>() };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

/** Three tracks, the first `soloCount` of them soloed. */
const setTracks = (soloCount: number): void => {
    const tracks = ['Keys', 'Bass', 'Pad'].map((name, index) => ({
        ...createTrack({ id: name.toLowerCase(), name, kind: 'audio', withoutDefaultDevice: true }),
        soloed: index < soloCount,
    }));
    trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
};

const setSnapshots = (entries: { id: string; name: string }[]): void => {
    mixerSnapshotStore.set({
        snapshots: entries.map(({ id, name }) => ({ id, name, createdAt: 0, channels: [] })),
    });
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
    setSnapshots([
        { id: 'verse', name: 'Verse' },
        { id: 'chorus', name: 'Chorus' },
    ]);
    setTracks(0);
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

        act(() => setTracks(2));

        expect(screen.getByText('2 soloed')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
    });

    it('moves the focus to the mixer options key when the last solo ends while Clear holds it', () => {
        setTracks(1);
        render(<MixerDockActions />);
        screen.getByRole('button', { name: 'Clear' }).focus();

        act(() => setTracks(0));

        expect(options()).toHaveFocus();
    });

    it('leaves the focus alone when the last solo ends while it is elsewhere', () => {
        setTracks(1);
        render(
            <>
                <button type="button">Elsewhere</button>
                <MixerDockActions />
            </>
        );
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();

        act(() => setTracks(0));

        expect(elsewhere).toHaveFocus();
    });

    it('clears the solos and leaves the focus on the mixer options key', () => {
        setTracks(1);
        render(<MixerDockActions />);

        fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'clearSolos' });
        expect(options()).toHaveFocus();
    });
});

describe('mixer menu', () => {
    it('starts every row at the shared edge, with no left padding of its own', () => {
        render(<MixerDockActions />);
        openMenu();

        const rows = [...screen.getAllByRole('menuitem'), ...screen.getAllByRole('menuitemcheckbox')];

        for (const row of rows) {
            expect(row.className.split(' ').filter((name) => name.startsWith('pl-'))).toEqual(['pl-[26px]']);
        }
        expect(screen.getByTestId('mixer-channel-width')).toHaveClass('pl-[26px]');
    });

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

        act(() => setTracks(1));
        fireEvent.click(item(/^Clear All Solos/));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'clearSolos' });
    });

    it('adds a VCA track', () => {
        render(<MixerDockActions />);
        openMenu();

        fireEvent.click(item('New VCA Track'));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'addTrack', payload: { kind: 'vca' } });
    });

    it('saves a snapshot through the edit action', () => {
        render(<MixerDockActions />);
        openMenu();

        fireEvent.click(item('Save Snapshot'));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'save' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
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
        setSnapshots([]);
        render(<MixerDockActions />);
        openMenu();

        expect(screen.getByTestId('mixer-recall-snapshot')).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByTestId('mixer-recall-snapshot')).toHaveClass('data-[disabled]:text-label-unavailable');
        expect(screen.getByTestId('mixer-recall-snapshot').className).not.toMatch(/opacity-(?!100)/u);
    });

    it('recalls the snapshot through the apply action', () => {
        render(<MixerDockActions />);
        openRecall();

        fireEvent.click(item('Verse'));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'applyMixerSnapshot', payload: { kind: 'recall', snapshotId: 'verse' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('commits a trimmed name on Enter and returns the focus to its row', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: '  Drum bus ' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'verse', name: 'Drum bus' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
        act(() => {
            setSnapshots([
                { id: 'verse', name: 'Drum bus' },
                { id: 'chorus', name: 'Chorus' },
            ]);
        });
        expect(item('Drum bus')).toHaveFocus();
    });

    it('commits the typed name when the input loses the focus', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: 'Drum bus' } });
        fireEvent.blur(input);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'verse', name: 'Drum bus' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('commits the trimmed name once when the controls unmount while it is being typed', () => {
        const { unmount } = render(<MixerDockActions />);
        const input = startRename();
        fireEvent.change(input, { target: { value: '  Drum bus ' } });

        unmount();

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'verse', name: 'Drum bus' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('drops a blank name', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.blur(input);

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(item('Verse')).toBeInTheDocument();
    });

    it('keeps the menu away from typing and from an Enter that ends a composition', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'c' });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

        expect(input).toHaveFocus();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('cancels the rename alone on Escape', () => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: 'Drum bus' } });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(item('Verse')).toHaveFocus();

        fireEvent.keyDown(item('Verse'), { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each([
        { key: 'Tab', shiftKey: false },
        { key: 'Tab', shiftKey: true },
    ])('commits the name on Tab and stays in the menu (shift: $shiftKey)', ({ key, shiftKey }) => {
        render(<MixerDockActions />);
        const input = startRename();

        fireEvent.change(input, { target: { value: 'Drum bus' } });
        const leftToTheBrowser = fireEvent.keyDown(input, { key, shiftKey });

        expect(leftToTheBrowser).toBe(false);
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'verse', name: 'Drum bus' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
        act(() => {
            setSnapshots([
                { id: 'verse', name: 'Drum bus' },
                { id: 'chorus', name: 'Chorus' },
            ]);
        });
        expect(item('Drum bus')).toHaveFocus();
    });

    it.each([
        'Save Snapshot',
        'New VCA Track',
        'Recall Snapshot',
        'Mix Health',
        'Chorus',
        'Rename Chorus',
        'Delete Chorus',
        /^Clear All Solos/,
    ])('keeps the name field focused while the pointer crosses %s', (name) => {
        render(<MixerDockActions />);
        const input = startRename();
        const crossed = item(name);

        fireEvent.pointerMove(crossed, { pointerType: 'mouse' });
        fireEvent.pointerLeave(crossed, { pointerType: 'mouse' });

        expect(input).toHaveFocus();
    });

    it.each([
        { role: 'menuitemcheckbox', name: 'Sends' },
        { role: 'menuitemradio', name: 'Wide' },
    ])('keeps the name field focused while the pointer crosses $name', ({ role, name }) => {
        render(<MixerDockActions />);
        const input = startRename();
        const crossed = screen.getByRole(role, { name });

        fireEvent.pointerMove(crossed, { pointerType: 'mouse' });
        fireEvent.pointerLeave(crossed, { pointerType: 'mouse' });

        expect(input).toHaveFocus();
    });

    it('commits the trimmed name when the menu closes while it is being typed', () => {
        render(<MixerDockActions />);
        const input = startRename();
        fireEvent.change(input, { target: { value: '  Drum bus ' } });

        // The menu closes on window blur, which leaves the field itself untouched.
        act(() => {
            window.dispatchEvent(new Event('blur'));
        });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'verse', name: 'Drum bus' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('moves the focus to the next snapshot when one is deleted, then to the mixer options key', async () => {
        render(<MixerDockActions />);
        openRecall();

        fireEvent.click(item('Delete Verse'));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'editMixerSnapshot', payload: { kind: 'delete', snapshotId: 'verse' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
        act(() => {
            setSnapshots([{ id: 'chorus', name: 'Chorus' }]);
        });
        expect(screen.queryByRole('menuitem', { name: 'Verse' })).not.toBeInTheDocument();
        expect(item('Chorus')).toHaveFocus();

        fireEvent.click(item('Delete Chorus'));
        act(() => {
            setSnapshots([]);
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        await waitFor(() => expect(options()).toHaveFocus());

        openMenu();
        expect(screen.getByTestId('mixer-recall-snapshot')).toHaveAttribute('aria-disabled', 'true');
    });

    it('moves the focus to the snapshot above when the bottom one is deleted', () => {
        render(<MixerDockActions />);
        openRecall();

        fireEvent.click(item('Delete Chorus'));
        act(() => {
            setSnapshots([{ id: 'verse', name: 'Verse' }]);
        });

        expect(item('Verse')).toHaveFocus();
    });

    // The global shortcut layer gates Delete / Backspace on closest('[role="menu"]') (#3618):
    // outside one, a Delete from the list deletes the arrangement clips behind it.
    it('lists the snapshots inside a menu', () => {
        render(<MixerDockActions />);
        openRecall();

        expect(item('Verse').closest('[role="menu"]')).not.toBeNull();
    });
});

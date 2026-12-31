import { type ReactElement, useEffect, useState } from 'react';

import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Dialog, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { TooltipProvider } from '#/components/ui/tooltip';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { toggleVariationLanes } from '../../../useCases/toggleTrackState/toggleVariationLanes';
import { useTracks } from '../../hooks/useTracks';
import { TrackListView } from '../TrackListView';

// The real track header and the real header context menu render inside the real list; the dispatch is
// answered by removing or hiding the track from the list the view reads.
vi.unmock('#/components/ui/tooltip');

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(function useStoreMock<Value>(_store: unknown, defaultValue: Value): Value {
        return defaultValue;
    }),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [], selectedTrackId: null })),
}));

vi.mock('../../hooks/useAudioInputDevices', () => ({
    useAudioInputDevices: () => [{ id: 'mic', label: 'Desk mic', kind: 'audioinput' }],
}));
vi.mock('../../../useCases/setTrackGainPan/setInputMonitoring', () => ({ setInputMonitoring: vi.fn() }));
vi.mock('../../../useCases/setTrackInput', () => ({ setTrackInput: vi.fn() }));

vi.mock('../../hooks/useTrackMuteToggle', () => ({
    useTrackMuteToggle: () => vi.fn(() => Promise.resolve()),
}));

vi.mock('../TrackHeader/InlineTrackName', () => ({
    InlineTrackName: ({ track }: { track: Track }) => <span>{track.name}</span>,
}));
vi.mock('../TrackHeader/ResizeHandle', () => ({ ResizeHandle: () => null }));
vi.mock('../TrackHeader/TrackLevelIndicator', () => ({ TrackLevelIndicator: () => null }));
vi.mock('../TrackHeader/LevainLoadingSpinner', () => ({ LevainLoadingSpinner: () => null }));

vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({ selectTrack: vi.fn() }));
vi.mock('../../../useCases/toggleTrackState/toggleVariationLanes', () => ({ toggleVariationLanes: vi.fn() }));
vi.mock('../../../useCases/getTrackTemplates', () => ({ getTrackTemplates: vi.fn(() => []) }));

vi.mock('../../../stores/timelineViewStore', () => ({
    timelineViewStore: {
        getSnapshot: () => ({ scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportHeight: 0 }),
        subscribeReact: () => () => {},
    },
    setScrollY: vi.fn(),
    setTimelineViewportHeight: vi.fn(),
}));

vi.mock('#/modules/Preferences/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Preferences/useCases')>()),
    defaultPreferences: { trackHeight: 'normal' },
    onSoloModePreferenceApplied: vi.fn(),
    setTrackHeight: vi.fn(),
    updatePreferences: vi.fn(),
}));
vi.mock('#/modules/AiRuntime/useCases', () => ({ injectPromptDraft: vi.fn() }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));

const confirmDialogControl: { open: ((resolve: (confirmed: boolean) => void) => void) | null } = { open: null };

function ConfirmDialogHarness(): ReactElement {
    const [pending, setPending] = useState<((confirmed: boolean) => void) | null>(null);

    useEffect(() => {
        confirmDialogControl.open = (resolve) => setPending(() => resolve);
        return () => {
            confirmDialogControl.open = null;
        };
    }, []);

    const settle = (confirmed: boolean) => {
        pending?.(confirmed);
        setPending(null);
    };

    return (
        <Dialog
            open={pending !== null}
            onOpenChange={(open) => {
                if (!open) {
                    settle(false);
                }
            }}
        >
            <DialogContent showCloseButton={false} aria-describedby={undefined}>
                <DialogTitle>Confirm track action</DialogTitle>
                <button type="button" onClick={() => settle(true)}>
                    Confirm
                </button>
                <button type="button" onClick={() => settle(false)}>
                    Cancel
                </button>
            </DialogContent>
        </Dialog>
    );
}

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track =>
    TrackDummy.create({ id, name: `Track ${id}`, kind: 'audio', height: 64, ...overrides });

let currentTracks: Track[] = [];

const renderList = (
    tracks: Track[],
    options: {
        confirmDialog?: boolean;
        swapToLandmarkWhenEmpty?: boolean;
        outsideControl?: boolean;
        selectedTrackId?: string;
    } = {}
): { rerender: () => void } => {
    currentTracks = tracks;
    vi.mocked(useTracks).mockImplementation(() => ({
        tracks: currentTracks,
        selectedTrackId: options.selectedTrackId ?? null,
    }));
    const renderUi = () => (
        <TooltipProvider>
            <main data-focus-landmark="" tabIndex={-1}>
                {options.swapToLandmarkWhenEmpty && currentTracks.length === 0 ? null : <TrackListView />}
                {options.outsideControl ? <button type="button">Outside control</button> : null}
            </main>
            {options.confirmDialog ? <ConfirmDialogHarness /> : null}
        </TooltipProvider>
    );
    const view = render(renderUi());
    return { rerender: () => view.rerender(renderUi()) };
};

const answerConfirmWithDialog = (): void => {
    vi.mocked(confirmUser).mockImplementation(() => {
        const open = confirmDialogControl.open;
        if (!open) {
            return Promise.reject(new Error('The confirmation dialog harness is not mounted'));
        }
        return new Promise<boolean>((resolve) => open(resolve));
    });
};

type AnimationFrameControl = {
    pendingCount: () => number;
    runAll: () => void;
    restore: () => void;
};

const controlAnimationFrames = (): AnimationFrameControl => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextHandle = 1;
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        const handle = nextHandle;
        nextHandle += 1;
        frames.set(handle, callback);
        return handle;
    });
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((handle) => {
        frames.delete(handle);
    });
    return {
        pendingCount: () => frames.size,
        runAll: () => {
            const callbacks = Array.from(frames.values());
            frames.clear();
            for (const callback of callbacks) {
                callback(performance.now());
            }
        },
        restore: () => {
            requestFrame.mockRestore();
            cancelFrame.mockRestore();
        },
    };
};

const getRow = (trackId: string): HTMLElement => {
    const row = document.querySelector<HTMLElement>(`[data-track-id="${trackId}"]`);
    if (!row) {
        throw new Error(`no row for ${trackId}`);
    }
    return row;
};

const chooseFromMenu = (trackId: string, item: string): void => {
    const row = getRow(trackId);
    row.focus();
    fireEvent.contextMenu(within(row).getByText(`Track ${trackId}`));
    fireEvent.click(screen.getByRole('menuitem', { name: item }));
};

describe('TrackListView focus after a header menu removes its row', () => {
    let finishRemoval: (rerender: () => void, drop: (tracks: Track[]) => Track[]) => void;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(confirmUser).mockResolvedValue(true);
        finishRemoval = (rerender, drop) => {
            currentTracks = drop(currentTracks);
            act(rerender);
        };
    });

    const threeTracks = (): Track[] => [makeTrack('a'), makeTrack('b'), makeTrack('c')];

    it('focuses the next row after Delete Track removes the focused row', async () => {
        const { rerender } = renderList(threeTracks());
        chooseFromMenu('b', 'Delete Track');
        await waitFor(() => {
            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'removeTrack', payload: { trackId: 'b' } });
        });
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
        expect(document.activeElement).toBe(getRow('c'));
    });

    it('focuses the previous row after Delete Track removes the last row of several', async () => {
        const { rerender } = renderList(threeTracks());
        chooseFromMenu('c', 'Delete Track');
        await waitFor(() => {
            expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        });
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'c'));
        expect(document.activeElement).toBe(getRow('b'));
    });

    it('focuses the next row after Hide Track hides the focused row', () => {
        const { rerender } = renderList(threeTracks());
        chooseFromMenu('b', 'Hide Track');
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'hideTrack',
            payload: { trackId: 'b', hidden: true },
        });
        finishRemoval(rerender, (tracks) =>
            tracks.map((track) => (track.id === 'b' ? { ...track, hidden: true } : track))
        );
        expect(document.activeElement).toBe(getRow('c'));
    });

    it('focuses the track list when the last remaining row is deleted', async () => {
        const { rerender } = renderList([makeTrack('only')]);
        chooseFromMenu('only', 'Delete Track');
        await waitFor(() => {
            expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        });
        finishRemoval(rerender, () => []);
        expect(document.activeElement).toBe(screen.getByRole('grid', { name: 'Track list' }));
    });

    it('focuses the workspace landmark when Delete removes the last track and the list swaps to empty', async () => {
        const frames = controlAnimationFrames();
        try {
            const { rerender } = renderList([makeTrack('only')], {
                confirmDialog: true,
                swapToLandmarkWhenEmpty: true,
            });
            answerConfirmWithDialog();
            chooseFromMenu('only', 'Delete Track');
            const dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });

            fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));

            await waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'removeTrack',
                    payload: { trackId: 'only' },
                });
            });
            await act(async () => {});
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await waitFor(() => expect(getRow('only')).toHaveFocus());
            const landmark = screen.getByRole('main');
            expect(landmark).not.toHaveFocus();

            finishRemoval(rerender, () => []);

            expect(screen.queryByRole('grid', { name: 'Track list' })).not.toBeInTheDocument();
            expect(document.activeElement).toBe(document.body);
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));
            act(() => frames.runAll());
            expect(landmark).toHaveFocus();
        } finally {
            frames.restore();
        }
    });

    it('keeps focus on the body when Delete resolves while the target row remains', async () => {
        const frames = controlAnimationFrames();
        try {
            vi.mocked(executeUserAppAction).mockResolvedValueOnce(undefined);
            renderList(threeTracks(), { confirmDialog: true });
            answerConfirmWithDialog();
            chooseFromMenu('b', 'Delete Track');
            const dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });
            const confirm = within(dialog).getByRole('button', { name: 'Confirm' });
            confirm.focus();
            expect(confirm).toHaveFocus();

            // Consume the menu-close frame while the dialog owns focus.
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));
            act(() => frames.runAll());
            expect(confirm).toHaveFocus();

            fireEvent.click(confirm);

            await waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'removeTrack',
                    payload: { trackId: 'b' },
                });
            });
            await act(async () => {});
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await waitFor(() => expect(getRow('b')).toHaveFocus());
            const landmark = screen.getByRole('main');
            expect(landmark).not.toHaveFocus();
            expect(getRow('b')).toBeInTheDocument();

            getRow('b').blur();
            expect(document.activeElement).toBe(document.body);
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));
            act(() => frames.runAll());

            expect(document.activeElement).toBe(document.body);
            expect(getRow('a')).not.toHaveFocus();
            expect(getRow('b')).not.toHaveFocus();
            expect(getRow('c')).not.toHaveFocus();
            expect(landmark).not.toHaveFocus();
        } finally {
            frames.restore();
        }
    });

    it('keeps focus on an outside control after a successful removal and the last-track swap', async () => {
        const frames = controlAnimationFrames();
        try {
            const { rerender } = renderList([makeTrack('a'), makeTrack('b')], {
                confirmDialog: true,
                swapToLandmarkWhenEmpty: true,
                outsideControl: true,
            });
            answerConfirmWithDialog();
            chooseFromMenu('b', 'Delete Track');
            let dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });

            fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));

            await waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'removeTrack',
                    payload: { trackId: 'b' },
                });
            });
            await act(async () => {});
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await waitFor(() => expect(getRow('b')).toHaveFocus());

            finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));

            const outside = screen.getByRole('button', { name: 'Outside control' });
            expect(getRow('a')).toBeInTheDocument();
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));

            outside.focus();
            expect(outside).toHaveFocus();
            act(() => frames.runAll());

            expect(outside).toHaveFocus();

            chooseFromMenu('a', 'Delete Track');
            dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });

            fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));

            await waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'removeTrack',
                    payload: { trackId: 'a' },
                });
            });
            await act(async () => {});
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await waitFor(() => expect(getRow('a')).toHaveFocus());

            finishRemoval(rerender, () => []);

            const landmark = screen.getByRole('main');
            const outsideAfterSwap = screen.getByRole('button', { name: 'Outside control' });
            expect(screen.queryByRole('grid', { name: 'Track list' })).not.toBeInTheDocument();
            expect(document.activeElement).toBe(document.body);
            // The list unmounted, so the remaining frame is the post-removal handoff.
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));

            outsideAfterSwap.focus();
            expect(outsideAfterSwap).toHaveFocus();
            act(() => frames.runAll());

            expect(outsideAfterSwap).toHaveFocus();
            expect(landmark).not.toHaveFocus();
        } finally {
            frames.restore();
        }
    });

    it('focuses the next row when the row disappears while its own menu still holds focus', () => {
        const { rerender } = renderList(threeTracks());
        const row = getRow('b');
        row.focus();
        fireEvent.contextMenu(within(row).getByText('Track b'));
        expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
        finishRemoval(rerender, (tracks) =>
            tracks.map((track) => (track.id === 'b' ? { ...track, hidden: true } : track))
        );
        expect(document.activeElement).toBe(getRow('c'));
    });

    it('focuses the next row when the browser blurs the focused row as it is removed (Chromium)', () => {
        const { rerender } = renderList(threeTracks());
        const row = getRow('b');
        row.focus();
        act(() => {
            // Chromium blurs the element (focus on body, relatedTarget null) as it removes it.
            row.blur();
            currentTracks = currentTracks.filter((track) => track.id !== 'b');
            rerender();
        });
        expect(document.activeElement).toBe(getRow('c'));
    });

    it('leaves focus on the body when a row is removed after focus left the list for the page', async () => {
        const { rerender } = renderList(threeTracks());
        getRow('b').focus();
        getRow('b').blur();
        await act(async () => {});
        expect(document.activeElement).toBe(document.body);
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
        expect(document.activeElement).toBe(document.body);
    });

    it('lands on the first surviving row after the removed one when its neighbour goes too', () => {
        const { rerender } = renderList(['a', 'b', 'c', 'd', 'e'].map((id) => makeTrack(id)));
        getRow('c').focus();
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'a' && track.id !== 'c'));
        expect(document.activeElement).toBe(getRow('d'));
    });

    const openDialogHoldingFocus = (): HTMLElement => {
        const dialog = document.body.appendChild(document.createElement('div'));
        dialog.setAttribute('role', 'dialog');
        const cancel = dialog.appendChild(document.createElement('button'));
        cancel.textContent = 'Cancel';
        cancel.focus();
        return dialog;
    };

    it('focuses the next row when the confirm dialog that held focus is gone before the row is removed', async () => {
        const { rerender } = renderList(threeTracks());
        getRow('b').focus();
        const dialog = openDialogHoldingFocus();
        await act(async () => {});
        dialog.remove();
        expect(document.activeElement).toBe(document.body);
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
        expect(document.activeElement).toBe(getRow('c'));
    });

    it('leaves focus inside an open dialog when the row is removed under it', async () => {
        const { rerender } = renderList(threeTracks());
        getRow('b').focus();
        const dialog = openDialogHoldingFocus();
        await act(async () => {});
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
        expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
        dialog.remove();
    });

    it('focuses the next row when a control inside the removed row held focus', () => {
        const { rerender } = renderList(threeTracks());
        within(getRow('b')).getAllByRole('button')[0]!.focus();
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
        expect(document.activeElement).toBe(getRow('c'));
    });

    it.each([
        ['Shift+F10', { key: 'F10', shiftKey: true }],
        ['the menu key', { key: 'ContextMenu' }],
    ])('opens the row menu on the row from %s, and hands focus back when it closes', (_case, press) => {
        renderList(threeTracks());
        const row = getRow('b');
        const anchor = row.querySelector<HTMLElement>('[data-track-menu-anchor]')!;
        vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 40, 200, 40));
        row.focus();

        fireEvent.keyDown(row, press);

        const menu = screen.getByRole('menu');
        expect([menu.style.left, menu.style.top]).toEqual(['8px', '80px']);
        expect(menu).toContainElement(document.activeElement as HTMLElement);
        fireEvent.keyDown(menu, { key: 'Escape' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(row);
        fireEvent.keyDown(row, { key: 'ArrowDown' });
        expect(selectTrack).toHaveBeenCalledWith('a');
    });

    it('opens the track menu from a folder row, without selecting the folder', () => {
        renderList([makeTrack('f', { kind: 'folder' })]);

        fireEvent.click(within(getRow('f')).getByRole('button', { name: 'More actions for Track f' }));

        expect(screen.getByRole('menuitem', { name: 'Delete Track' })).toBeInTheDocument();
        expect(selectTrack).not.toHaveBeenCalled();
    });

    it('hands focus back to the More button that opened the menu', () => {
        renderList(threeTracks());
        const more = within(getRow('b')).getByRole('button', { name: 'More actions for Track b' });
        more.focus();

        fireEvent.click(more);

        const menu = screen.getByRole('menu');
        expect(menu).toContainElement(document.activeElement as HTMLElement);
        fireEvent.keyDown(menu, { key: 'Escape' });
        expect(document.activeElement).toBe(more);
    });

    it('leaves focus alone when a row is removed while focus rests outside the list', async () => {
        const { rerender } = renderList(threeTracks());
        getRow('b').focus();
        const outside = document.body.appendChild(document.createElement('button'));
        outside.focus();
        finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
        expect(document.activeElement).toBe(outside);
        outside.remove();
    });

    it('focuses the first row-menu entry on open and moves among entries with the arrows without selecting the list behind', () => {
        renderList(threeTracks());
        press(moreOf('b'));
        const menu = screen.getByRole('menu');
        expect(menu).toContainElement(document.activeElement as HTMLElement);

        const addClip = screen.getByRole('menuitem', { name: 'Add Clip' });
        expect(addClip).toHaveFocus();

        fireEvent.keyDown(addClip, { key: 'ArrowDown' });
        const importAudio = screen.getByRole('menuitem', { name: 'Import Audio…' });
        expect(importAudio).toHaveFocus();

        fireEvent.keyDown(importAudio, { key: 'ArrowUp' });
        expect(addClip).toHaveFocus();

        fireEvent.keyDown(addClip, { key: 'ArrowUp' });
        const deleteTrack = screen.getByRole('menuitem', { name: 'Delete Track' });
        expect(deleteTrack).toHaveFocus();

        fireEvent.keyDown(deleteTrack, { key: 'ArrowDown' });
        expect(addClip).toHaveFocus();
        expect(selectTrack).not.toHaveBeenCalled();
    });

    it('leaves the menu rename field its arrow keys', () => {
        renderList(threeTracks());
        press(moreOf('b'));
        press(screen.getByRole('menuitem', { name: 'Rename…' }));
        const input = screen.getByRole('textbox', { name: 'Rename Track' });
        expect(input).toHaveFocus();

        fireEvent.keyDown(input, { key: 'ArrowDown' });

        expect(input).toHaveFocus();
        expect(selectTrack).not.toHaveBeenCalled();
    });

    it('focuses the row when an outside press closes a row menu with focus adrift on the body', () => {
        const frames = controlAnimationFrames();
        try {
            renderList(threeTracks());
            const row = getRow('b');
            const more = moreOf('b');
            press(more);
            expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
            expect(document.activeElement).not.toBe(more);

            fireEvent.mouseDown(screen.getByRole('button', { name: 'Close context menu' }));

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            // A pointer press focuses the row before opening, so the surface restores the row.
            expect(document.activeElement).toBe(row);
            // The pressed backdrop is unmounted; the browser's mousedown default then drops focus to body.
            row.blur();
            expect(document.activeElement).toBe(document.body);
            expect(frames.pendingCount()).toBeGreaterThan(0);

            act(() => frames.runAll());

            expect(document.activeElement).toBe(row);
        } finally {
            frames.restore();
        }
    });

    it('focuses the More button when an outside press closes a keyboard-opened row menu with focus adrift on the body', () => {
        const frames = controlAnimationFrames();
        try {
            renderList(threeTracks());
            const row = getRow('b');
            const more = moreOf('b');
            press(more, 0);
            expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
            expect(document.activeElement).not.toBe(more);

            fireEvent.mouseDown(screen.getByRole('button', { name: 'Close context menu' }));

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(document.activeElement).toBe(more);
            // The pressed backdrop is unmounted; the browser's mousedown default then drops focus to body.
            more.blur();
            expect(document.activeElement).toBe(document.body);
            expect(frames.pendingCount()).toBeGreaterThan(0);

            act(() => frames.runAll());

            expect(document.activeElement).toBe(more);
            expect(row).not.toHaveFocus();
        } finally {
            frames.restore();
        }
    });

    it('returns focus to the row after closing the Bounce dialog, and the next arrow changes tracks', async () => {
        renderList(threeTracks());
        chooseFromMenu('b', 'Bounce…');
        const dialog = await screen.findByRole('dialog', { name: 'Bounce Track b' });

        fireEvent.keyDown(dialog, { key: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        await waitFor(() => expect(getRow('b')).toHaveFocus());
        expect(screen.getByRole('main')).not.toHaveFocus();
        fireEvent.keyDown(getRow('b'), { key: 'ArrowDown' });
        expect(selectTrack).toHaveBeenCalledWith('a');
    });

    it('focuses the surviving row after confirming Delete, before the next key', async () => {
        const frames = controlAnimationFrames();
        try {
            const { rerender } = renderList(threeTracks(), { confirmDialog: true });
            answerConfirmWithDialog();
            chooseFromMenu('b', 'Delete Track');
            const dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });

            fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));

            await waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'removeTrack',
                    payload: { trackId: 'b' },
                });
            });
            await act(async () => {});
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await waitFor(() => expect(getRow('b')).toHaveFocus());
            finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));
            expect(document.activeElement).toBe(getRow('c'));
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));
            act(() => frames.runAll());
            expect(document.activeElement).toBe(getRow('c'));
            fireEvent.keyDown(getRow('c'), { key: 'ArrowDown' });
            expect(selectTrack).toHaveBeenCalledWith('a');
        } finally {
            frames.restore();
        }
    });

    it('focuses the first surviving row after a removal when focus was already on the body', async () => {
        const frames = controlAnimationFrames();
        try {
            const { rerender } = renderList(threeTracks(), { confirmDialog: true });
            answerConfirmWithDialog();
            chooseFromMenu('b', 'Delete Track');
            const dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });
            const confirm = within(dialog).getByRole('button', { name: 'Confirm' });
            confirm.focus();
            expect(confirm).toHaveFocus();

            // Consume the menu-close frame while the dialog owns focus, leaving only Delete's frame.
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));
            act(() => frames.runAll());
            expect(confirm).toHaveFocus();

            fireEvent.click(confirm);

            await waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'removeTrack',
                    payload: { trackId: 'b' },
                });
            });
            await act(async () => {});
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await waitFor(() => expect(getRow('b')).toHaveFocus());

            getRow('b').blur();
            await act(async () => {});
            expect(document.activeElement).toBe(document.body);

            finishRemoval(rerender, (tracks) => tracks.filter((track) => track.id !== 'b'));

            expect(document.activeElement).toBe(document.body);
            await waitFor(() => expect(frames.pendingCount()).toBeGreaterThan(0));
            act(() => frames.runAll());

            expect(getRow('a')).toHaveFocus();
            expect(getRow('c')).not.toHaveFocus();
            expect(selectTrack).not.toHaveBeenCalled();
            fireEvent.keyDown(getRow('a'), { key: 'ArrowDown' });
            expect(selectTrack).toHaveBeenCalledWith('a');
        } finally {
            frames.restore();
        }
    });

    it('returns focus to the row when the Flatten confirmation is dismissed', async () => {
        renderList(
            [
                makeTrack('a'),
                makeTrack('b', {
                    frozen: true,
                    freezeState: { status: 'frozen', freezeId: 'take', frozenBufferId: 'buffer', renderedAt: 1 },
                }),
                makeTrack('c'),
            ],
            { confirmDialog: true }
        );
        answerConfirmWithDialog();
        chooseFromMenu('b', 'Flatten Track');
        const dialog = await screen.findByRole('dialog', { name: 'Confirm track action' });

        fireEvent.keyDown(dialog, { key: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        await waitFor(() => expect(getRow('b')).toHaveFocus());
        expect(screen.getByRole('main')).not.toHaveFocus();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});

describe('TrackListView keys pressed in what a row opens outside the list', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(confirmUser).mockResolvedValue(false);
    });

    const renderSelected = (): void => {
        renderList([makeTrack('a'), makeTrack('b'), makeTrack('c')], { selectedTrackId: 'b' });
    };

    const openBounceDialog = async (): Promise<HTMLElement> => {
        renderSelected();
        chooseFromMenu('b', 'Bounce…');
        const dialog = await screen.findByRole('dialog', { name: 'Bounce Track b' });
        const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
        act(() => cancel.focus());
        return cancel;
    };

    it.each(['Delete', 'Backspace'])('asks to delete no track on %s in the Bounce dialog', async (key) => {
        const cancel = await openBounceDialog();

        fireEvent.keyDown(cancel, { key });

        expect(confirmUser).not.toHaveBeenCalled();
    });

    it.each(['ArrowDown', 'ArrowUp'])('leaves the selection and %s to the Bounce dialog', async (key) => {
        const cancel = await openBounceDialog();
        const event = createEvent.keyDown(cancel, { key });

        fireEvent(cancel, event);

        expect(selectTrack).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
        expect(cancel).toHaveFocus();
    });

    it('asks to delete no track on Delete in a row menu', () => {
        renderSelected();
        fireEvent.contextMenu(within(getRow('b')).getByText('Track b'));

        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Duplicate Track' }), { key: 'Delete' });

        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('leaves the selected track alone on Cmd+ArrowDown on a row menu entry', () => {
        renderSelected();
        fireEvent.contextMenu(within(getRow('b')).getByText('Track b'));

        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Duplicate Track' }), {
            key: 'ArrowDown',
            metaKey: true,
        });

        expect(selectTrack).not.toHaveBeenCalled();
    });

    it('still moves the selection and asks before deleting on keys from a row', () => {
        renderSelected();

        fireEvent.keyDown(getRow('b'), { key: 'ArrowDown' });
        fireEvent.keyDown(getRow('b'), { key: 'Delete' });

        expect(selectTrack).toHaveBeenCalledExactlyOnceWith('c');
        expect(confirmUser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Delete "Track b"?' }));
    });
});

describe('TrackListView pointer use of what a row opens outside the list', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    const openBounceDialog = async (): Promise<HTMLElement> => {
        renderList([makeTrack('a'), makeTrack('b'), makeTrack('c')]);
        chooseFromMenu('b', 'Bounce…');
        const dialog = await screen.findByRole('dialog', { name: 'Bounce Track b' });
        return within(dialog).getByText('Render this track to a high-quality audio clip.');
    };

    const getGrid = (): HTMLElement => screen.getByRole('grid', { name: 'Track list', hidden: true });

    it('opens no track menu on a right-click in the Bounce dialog', async () => {
        const inDialog = await openBounceDialog();
        const event = createEvent.contextMenu(inDialog);

        fireEvent(inDialog, event);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(event.defaultPrevented).toBe(false);
    });

    it('still opens the track menu on a right-click on the row', () => {
        renderList([makeTrack('a'), makeTrack('b')]);
        const name = within(getRow('b')).getByText('Track b');
        const event = createEvent.contextMenu(name);

        fireEvent(name, event);

        expect(screen.getByRole('menu')).toBeInTheDocument();
        expect(event.defaultPrevented).toBe(true);
    });

    it.each(['Mute Track b', 'Solo Track b', 'Arm Track b', 'Input monitoring for Track b: Auto'])(
        'opens the track menu on a right-click on the tooltip of %s, as on the row',
        async (keyName) => {
            renderList([makeTrack('a'), makeTrack('b', { inputMonitoring: 'auto' })]);
            const key = within(getRow('b')).getByRole('button', { name: keyName });
            // Hovered, not focused: a dialog closed by an earlier case hands focus on a task later, and a
            // tooltip opened by focus closes with it.
            fireEvent.pointerMove(key, { pointerType: 'mouse' });
            const tooltip = await screen.findByRole('tooltip');
            expect(key).toHaveAttribute('aria-describedby', tooltip.id);
            const event = createEvent.contextMenu(tooltip);

            fireEvent(tooltip, event);

            expect(screen.getByRole('menu')).toHaveTextContent('Track b');
            expect(event.defaultPrevented).toBe(true);
        }
    );

    it('leaves the row menu in place on a right-click inside it', () => {
        renderList([makeTrack('a'), makeTrack('b')]);
        fireEvent.contextMenu(within(getRow('b')).getByText('Track b'), { clientX: 20, clientY: 30 });
        const menu = screen.getByRole('menu');
        const { left, top } = menu.style;
        const item = screen.getByRole('menuitem', { name: 'Duplicate Track' });
        const event = createEvent.contextMenu(item, { clientX: 120, clientY: 130 });

        fireEvent(item, event);

        expect(event.defaultPrevented).toBe(true);
        expect(menu.style.left).toBe(left);
        expect(menu.style.top).toBe(top);
    });

    it('keeps the browser’s own menu for the rename field in the row menu', () => {
        renderList([makeTrack('a'), makeTrack('b')]);
        chooseFromMenu('b', 'Rename…');
        const field = screen.getByRole('textbox', { name: 'Rename Track' });
        const event = createEvent.contextMenu(field);

        fireEvent(field, event);

        expect(event.defaultPrevented).toBe(false);
    });

    it('does not mark the list for a touch press in the Bounce dialog', async () => {
        const inDialog = await openBounceDialog();

        fireEvent.pointerDown(inDialog, { pointerType: 'touch' });

        expect(getGrid()).not.toHaveAttribute('data-touch-pointer');
    });

    it.each([
        ['a click', (target: HTMLElement) => fireEvent.click(target)],
        ['a cancelled press', (target: HTMLElement) => fireEvent.pointerCancel(target, { pointerType: 'touch' })],
        ['a mouse move', (target: HTMLElement) => fireEvent.pointerMove(target, { pointerType: 'mouse' })],
        ['a mouse entering', (target: HTMLElement) => fireEvent.pointerEnter(target, { pointerType: 'mouse' })],
    ])('keeps the touch mark of a press on a row through %s in the Bounce dialog', async (_case, pointAt) => {
        const inDialog = await openBounceDialog();
        fireEvent.pointerDown(getRow('a'), { pointerType: 'touch' });

        pointAt(inDialog);

        expect(getGrid()).toHaveAttribute('data-touch-pointer', 'pressing');
    });

    it('starts no track drag from the Bounce dialog', async () => {
        const inDialog = await openBounceDialog();
        const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };

        fireEvent.dragStart(inDialog, { dataTransfer });

        expect(dataTransfer.setData).not.toHaveBeenCalled();
    });

    it.each([
        ['dragged over', createEvent.dragOver],
        ['dropped on', createEvent.drop],
    ])('prevents the default of what is %s the Bounce dialog, moving no track', async (_case, createDragEvent) => {
        const inDialog = await openBounceDialog();
        fireEvent.dragStart(getRow('a'), { dataTransfer: { setData: vi.fn(), effectAllowed: '' } });
        const event = createDragEvent(inDialog, { dataTransfer: { types: ['text/plain'], dropEffect: '' } });

        fireEvent(inDialog, event);

        expect(event.defaultPrevented).toBe(true);
        expect(getRow('b')).not.toHaveAttribute('data-drop-target');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each([
        ['dragged over', createEvent.dragOver],
        ['dropped on', createEvent.drop],
    ])('leaves text %s the rename field in the row menu to the browser', (_case, createDragEvent) => {
        renderList([makeTrack('a'), makeTrack('b')]);
        chooseFromMenu('b', 'Rename…');
        const field = screen.getByRole('textbox', { name: 'Rename Track' });
        const event = createDragEvent(field, { dataTransfer: { types: ['text/plain'], dropEffect: '' } });

        fireEvent(field, event);

        expect(event.defaultPrevented).toBe(false);
    });

    it('prevents the default of a file dropped on the rename field in the row menu', () => {
        renderList([makeTrack('a'), makeTrack('b')]);
        chooseFromMenu('b', 'Rename…');
        const field = screen.getByRole('textbox', { name: 'Rename Track' });
        const event = createEvent.drop(field, { dataTransfer: { types: ['Files'], dropEffect: '' } });

        fireEvent(field, event);

        expect(event.defaultPrevented).toBe(true);
    });

    it('keeps the drop target when a drag ends in the Bounce dialog', async () => {
        const inDialog = await openBounceDialog();
        fireEvent.dragOver(getRow('b'), { dataTransfer: { dropEffect: '' } });

        fireEvent.dragEnd(inDialog);

        expect(getRow('b')).toHaveAttribute('data-drop-target');
    });
});

/** A browser names the pointer that asked for a menu; a menu key or Shift+F10 names none. */
const pressContextMenu = (target: Element, pointerType: string): void => {
    const event = createEvent.contextMenu(target);
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    fireEvent(target, event);
};

/** A real press focuses the button it lands on before the button acts. */
const press = (element: HTMLElement, detail = 1): void => {
    element.focus();
    fireEvent.click(element, { detail });
};

const moreOf = (trackId: string): HTMLElement =>
    within(getRow(trackId)).getByRole('button', { name: `More actions for Track ${trackId}` });
const muteOf = (trackId: string): HTMLElement =>
    within(getRow(trackId)).getByRole('button', { name: `Mute Track ${trackId}` });

describe.each([
    ['the More button', () => press(moreOf('b'))],
    [
        'the name',
        () => {
            const name = within(getRow('b')).getByText('Track b');
            muteOf('b').focus();
            pressContextMenu(name, 'mouse');
        },
    ],
    [
        'the M key',
        () => {
            muteOf('b').focus();
            pressContextMenu(muteOf('b'), 'mouse');
        },
    ],
])('TrackListView after the pointer opens a row menu from %s', (_opening, open) => {
    it.each([
        ['an item', () => press(screen.getByRole('menuitem', { name: 'Duplicate Track' }))],
        [
            'a colour',
            () => {
                press(screen.getByRole('menuitem', { name: 'Track Color' }));
                expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
                press(screen.getByRole('button', { name: 'Set color steel blue' }));
            },
        ],
        [
            'an audio input',
            () => {
                press(screen.getByRole('menuitem', { name: 'Audio Input' }));
                press(screen.getByRole('menuitemradio', { name: 'Desk mic' }));
            },
        ],
        [
            'a monitoring mode',
            () => {
                press(screen.getByRole('menuitem', { name: 'Input Monitor: Auto' }));
                press(screen.getByRole('menuitemradio', { name: 'On' }));
            },
        ],
        ['Escape', () => fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })],
    ])('leaves the keyboard on the row when %s closes it', (_closing, close) => {
        renderList([makeTrack('a'), makeTrack('b', { inputMonitoring: 'auto' })]);

        open();
        close();

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(getRow('b'));
    });
});

describe('TrackListView after the keyboard opens a row menu from a row button', () => {
    it.each([
        ['More', () => moreOf('b'), () => press(moreOf('b'), 0)],
        ['M, by the menu key', () => muteOf('b'), () => pressContextMenu(muteOf('b'), '')],
    ])('returns to %s when the menu closes', (_case, button, open) => {
        renderList([makeTrack('a'), makeTrack('b')]);
        button().focus();

        open();
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

        expect(document.activeElement).toBe(button());
    });

    it('lands on the row when the menu opened from the variation key hides the lanes', () => {
        const { rerender } = renderList([makeTrack('a'), makeTrack('b', { showVariationLanes: true })]);
        vi.mocked(toggleVariationLanes).mockImplementation(() => {
            currentTracks = currentTracks.map((track) =>
                track.id === 'b' ? { ...track, showVariationLanes: false } : track
            );
        });
        const key = within(getRow('b')).getByRole('button', { name: 'Variation lanes for Track b' });
        key.focus();

        pressContextMenu(key, '');
        // The app draws the lanes' removal and the menu's closing in one update.
        act(() => {
            fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Variation Lanes' }));
            rerender();
        });

        expect(screen.queryByTestId('variation-lanes-b')).not.toBeInTheDocument();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(getRow('b'));
    });
});

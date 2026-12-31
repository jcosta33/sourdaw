import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, getHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { pressOutside, pressWithMouse } from '#/utils/UI/__tests__/pressWithMouse';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { clipSelectionStore } from '../../../stores/clipSelectionStore';
import { markerStore } from '../../../stores/markerStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { setTrackStoreState } from '../../../useCases/setTrackStoreState';
import { BeatRulerBar } from '../BeatRulerBar';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const Host = () => {
    useGlobalKeyboardShortcuts();
    return <BeatRulerBar />;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const flag = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}, bar`) });
const markers = () => markerStore.value?.markers.map(({ name, beat }) => [name, beat]);
const clipIds = () => trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id));
const selectedClips = () => clipSelectionStore.value?.selectedClipIds;
const undoSteps = () => undoHistoryStore.value?.past.length;

async function press(target: Element, init: KeyboardEventInit): Promise<void> {
    await act(async () => {
        fireEvent.keyDown(target, init);
    });
}

function focusFlag(name: string): HTMLElement {
    const button = flag(name);
    act(() => button.focus());
    return button;
}

describe('marker flags against the real shortcut listener and action path', () => {
    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<Record<string, never>>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('marker flag keyboard integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 3, denominator: 4 }] });
        markerStore.set({
            markers: [
                { id: 'mk-1', beat: 4, name: 'Intro', color: '#aa0000' },
                { id: 'mk-2', beat: 23, name: 'Verse', color: '#00aa00' },
            ],
            sections: [],
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [TrackDummy.create({ clips: [ClipDummy.create({ id: 'clip-1' })] })],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({
            ...clipSelectionStore.value!,
            selectedClipId: 'clip-1',
            selectedClipIds: ['clip-1'],
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        markerStore.set({ markers: [], sections: [] });
        timeSignatureMapStore.set({ changes: [] });
        projectStore.set(structuredClone(defaultProjectStoreState));
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('keeps Enter on a focused flag from the stop shortcut, which would drop the clip selection', async () => {
        render(<Host />);

        await press(focusFlag('Intro'), { key: 'Enter', code: 'Enter' });

        expect(screen.getByRole('textbox')).toHaveValue('Intro');
        expect(selectedClips()).toEqual(['clip-1']);
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
        expect(flag('Intro')).toHaveFocus();

        // The same key away from the flags does reach the shortcut.
        await press(document.body, { key: 'Enter', code: 'Enter' });
        expect(selectedClips()).toEqual([]);
    });

    describe('pointer presses', () => {
        const togglePlayback = () => vi.spyOn(getHandlerMap().togglePlayback!, 'execute').mockReturnValue(undefined);

        /** Space as typed now, at whatever holds the focus. */
        const pressSpace = async (): Promise<void> => {
            await press(document.activeElement!, { key: ' ', code: 'Space' });
        };

        const rightClick = async (name: string): Promise<void> => {
            const target = flag(name);
            pressWithMouse(target, { button: 2 });
            await act(async () => {
                fireEvent.contextMenu(target, { clientX: 40, clientY: 10 });
            });
            expect(screen.getByRole('menu')).toHaveTextContent('Rename Marker…');
        };

        it('takes no focus, and makes the pressed flag the tab stop', () => {
            render(<Host />);

            pressWithMouse(flag('Verse'), { clientX: 230 });

            expect(document.body).toHaveFocus();
            expect(flag('Verse')).toHaveAttribute('tabindex', '0');
            expect(flag('Intro')).toHaveAttribute('tabindex', '-1');
        });

        it('leaves Delete to the selected clips', async () => {
            render(<Host />);
            // The seeds reach project truth now, as they would have by the next frame.
            flushAutomergeStorageWrites();
            pressWithMouse(flag('Verse'), { clientX: 230 });

            await press(document.activeElement!, { key: 'Delete', code: 'Delete' });

            await expect.poll(clipIds).toEqual([]);
            expect(markers()).toHaveLength(2);
        });

        it('leaves Space to the transport', async () => {
            render(<Host />);
            const toggled = togglePlayback();
            pressWithMouse(flag('Verse'), { clientX: 230 });

            await pressSpace();

            await expect.poll(() => toggled.mock.calls.length).toBe(1);
        });

        it.each([
            ['Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape', code: 'Escape' })],
            ['a press outside', () => pressOutside()],
            ['a choice', () => fireEvent.click(screen.getAllByRole('button', { name: /^Set color/ })[0]!)],
        ])('leaves Space to the transport after a right-click menu closes by %s', async (_name, close) => {
            render(<Host />);
            const toggled = togglePlayback();
            await rightClick('Verse');

            await act(async () => {
                close();
            });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(document.body).toHaveFocus();
            await pressSpace();
            await expect.poll(() => toggled.mock.calls.length).toBe(1);
        });

        it.each(['double-click', 'right-click menu'])(
            'leaves Space to the transport after a rename started by %s',
            async (way) => {
                render(<Host />);
                const toggled = togglePlayback();
                if (way === 'double-click') {
                    pressWithMouse(flag('Verse'), { clientX: 230 });
                    act(() => {
                        fireEvent.doubleClick(flag('Verse'));
                    });
                } else {
                    await rightClick('Verse');
                    await act(async () => {
                        fireEvent.click(screen.getByRole('button', { name: 'Rename Marker…' }));
                    });
                }

                await press(screen.getByRole('textbox', { name: 'Marker name' }), { key: 'Enter', code: 'Enter' });

                expect(document.body).toHaveFocus();
                await pressSpace();
                await expect.poll(() => toggled.mock.calls.length).toBe(1);
            }
        );

        it('ends a rename when another flag is pressed, without taking the focus', async () => {
            render(<Host />);
            await press(focusFlag('Verse'), { key: 'Enter', code: 'Enter' });

            await act(async () => {
                pressWithMouse(flag('Intro'), { clientX: 40 });
            });

            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            expect(flag('Intro')).not.toHaveFocus();
        });

        it('releases the focused flag, which then leaves with the view, when another is pressed', () => {
            vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
            render(<Host />);
            const intro = focusFlag('Intro');
            pressWithMouse(flag('Verse'), { clientX: 230 });
            expect(document.body).toHaveFocus();

            act(() => {
                timelineViewStore.set({ ...timelineViewStore.value!, scrollX: 5000 });
            });

            expect(intro).not.toBeInTheDocument();
            expect(flag('Verse')).toHaveAttribute('tabindex', '0');
        });
    });

    it('deletes the focused marker and leaves the selected clip, in one undo step', async () => {
        render(<Host />);

        await press(focusFlag('Verse'), { key: 'Delete', code: 'Delete' });

        await expect.poll(markers).toEqual([['Intro', 4]]);
        expect(screen.getByRole('status')).toHaveTextContent('Verse deleted');
        expect(flag('Intro')).toHaveFocus();
        // Actions commit in order, so a clip delete the key had also queued is in once this one is.
        await act(async () => {
            await executeAppAction({ type: 'renameMarker', payload: { markerId: 'mk-1', name: 'Opening' } });
        });
        expect(clipIds()).toEqual(['clip-1']);
        expect(selectedClips()).toEqual(['clip-1']);
        expect(undoSteps()).toBe(2);

        await act(async () => {
            await undo();
            await undo();
        });
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 23],
        ]);

        // The same key away from the flags does delete the selected clip.
        await press(document.body, { key: 'Delete', code: 'Delete' });
        await expect.poll(clipIds).toEqual([]);
    });

    it('adds up presses that arrive before the ruler renders again, each its own undo step', async () => {
        render(<Host />);
        const button = focusFlag('Verse');
        const right = { key: 'ArrowRight', code: 'ArrowRight', altKey: true };

        // One act: no render between the presses, and no move has committed yet.
        await act(async () => {
            fireEvent.keyDown(button, right);
            fireEvent.keyDown(button, right);
            fireEvent.keyDown(button, right);
        });

        await expect.poll(undoSteps).toBe(3);
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 26],
        ]);
        expect(screen.getByRole('status')).toHaveTextContent('Verse moved to bar 9, beat 3');

        await act(async () => {
            await undo();
        });
        expect(markers()?.[1]).toEqual(['Verse', 25]);
    });

    describe('Escape during a flag drag', () => {
        const dragIntro = async (): Promise<void> => {
            await act(async () => {
                fireEvent.mouseDown(flag('Intro'), { button: 0, clientX: 40 });
                fireEvent.mouseMove(window, { clientX: 90 });
            });
        };
        const release = async (): Promise<void> => {
            await act(async () => {
                fireEvent.mouseUp(window);
            });
        };
        const escape = { key: 'Escape', code: 'Escape' };

        it('drops the drag and leaves an open name field for the next press', async () => {
            render(<Host />);
            focusFlag('Verse');
            // A press ends a rename, so the field can only open once the drag is running.
            await dragIntro();
            await press(flag('Verse'), { key: 'Enter', code: 'Enter' });
            const field = screen.getByRole('textbox', { name: 'Marker name' });

            await press(field, escape);
            await release();

            expect(field).toBeInTheDocument();
            expect(markers()?.[0]).toEqual(['Intro', 4]);
            expect(undoSteps()).toBe(0);

            await press(field, escape);
            expect(field).not.toBeInTheDocument();
        });

        it('drops the drag and leaves an open menu for the next press', async () => {
            render(<Host />);
            focusFlag('Verse');
            await dragIntro();
            await press(flag('Verse'), { key: 'F10', code: 'F10', shiftKey: true });
            expect(screen.getByRole('menu')).toBeInTheDocument();

            await press(document.activeElement!, escape);
            await release();

            expect(screen.getByRole('menu')).toBeInTheDocument();
            expect(markers()?.[0]).toEqual(['Intro', 4]);
            expect(undoSteps()).toBe(0);

            await press(document.activeElement!, escape);
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });
    });

    describe('a marker undone under its drag, name field or menu', () => {
        const addHit = async (): Promise<void> => {
            await act(async () => {
                await executeAppAction({ type: 'addMarker', payload: { beat: 30, name: 'Hit' } });
            });
        };
        const undoAdd = async (): Promise<void> => {
            await act(async () => {
                await undo();
            });
            expect(screen.queryByRole('button', { name: /^Hit, bar/ })).not.toBeInTheDocument();
        };
        const redoAdd = async (): Promise<void> => {
            await act(async () => {
                await redo();
            });
            expect(flag('Hit')).toBeInTheDocument();
        };

        it('writes nothing on release, so the add can still be redone', async () => {
            render(<Host />);
            await addHit();

            fireEvent.mouseDown(flag('Hit'), { button: 0, clientX: 300 });
            fireEvent.mouseMove(window, { clientX: 350 });
            await undoAdd();
            await act(async () => {
                fireEvent.mouseUp(window);
            });

            expect(undoHistoryStore.value?.future).toHaveLength(1);
            await redoAdd();
        });

        it('does not reopen the name field or take the focus on redo', async () => {
            render(<Host />);
            await addHit();
            fireEvent.doubleClick(flag('Hit'));
            expect(screen.getByRole('textbox', { name: 'Marker name' })).toHaveFocus();

            await undoAdd();
            // Hit was the last flag, so the focus its name field held goes to the one before it.
            expect(flag('Verse')).toHaveFocus();
            await redoAdd();

            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            expect(flag('Verse')).toHaveFocus();
        });

        it('does not reopen its menu on redo', async () => {
            render(<Host />);
            await addHit();
            fireEvent.contextMenu(flag('Hit'), { clientX: 300, clientY: 10 });
            expect(screen.getByRole('menu')).toHaveTextContent('Rename Marker…');

            await undoAdd();
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            await redoAdd();

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });
    });

    describe('a marker removed from outside while its flag holds the focus', () => {
        /** As undo, a collaborator or the assistant removes it: no key or press on the ruler asks. */
        const removeFromOutside = async (markerId: string): Promise<void> => {
            await act(async () => {
                await executeAppAction({ type: 'removeMarker', payload: { markerId } });
            });
        };
        const addMiddle = async (): Promise<void> => {
            await act(async () => {
                await executeAppAction({ type: 'addMarker', payload: { beat: 12, name: 'Hit' } });
            });
        };
        const markerId = (name: string): string =>
            markerStore.value!.markers.find((marker) => marker.name === name)!.id;
        const ruler = () => screen.getByLabelText('Beat ruler');

        it('puts the focus on the ruler when undo takes the only marker', async () => {
            markerStore.set({ markers: [], sections: [] });
            render(<Host />);
            await addMiddle();
            focusFlag('Hit');

            await act(async () => {
                await undo();
            });

            expect(screen.queryByRole('button', { name: /^Hit, bar/ })).not.toBeInTheDocument();
            expect(ruler()).toHaveFocus();
        });

        it.each([
            ['first', 'Intro', 'Hit'],
            ['middle', 'Hit', 'Verse'],
            ['last', 'Verse', 'Hit'],
        ])('moves on from the %s of three flags, and Delete then takes no clip', async (_place, gone, next) => {
            render(<Host />);
            await addMiddle();
            focusFlag(gone);

            await removeFromOutside(markerId(gone));

            expect(flag(next)).toHaveFocus();
            await press(document.activeElement!, { key: 'Delete', code: 'Delete' });
            await expect.poll(() => markers()?.length).toBe(1);
            expect(clipIds()).toEqual(['clip-1']);
        });

        it.each([
            ['its menu a key opened', () => press(focusFlag('Intro'), { key: 'F10', code: 'F10', shiftKey: true })],
            [
                'its menu the pointer opened',
                async () => {
                    await act(async () => {
                        fireEvent.contextMenu(flag('Intro'), { clientX: 40, clientY: 10 });
                    });
                },
            ],
            ['its name field', () => press(focusFlag('Intro'), { key: 'Enter', code: 'Enter' })],
        ])('moves on to the next flag when the marker goes from under %s', async (_name, open) => {
            render(<Host />);
            await open();
            expect(document.body).not.toHaveFocus();

            await removeFromOutside('mk-1');

            expect(flag('Verse')).toHaveFocus();
        });

        it('moves no focus when a flag that does not hold it is removed', async () => {
            render(<Host />);

            await removeFromOutside('mk-1');

            expect(document.body).toHaveFocus();
        });

        it.each([
            ['another control', () => act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus())],
            ['the page', () => act(() => (document.activeElement as HTMLElement).blur())],
        ])('leaves the focus on %s once it has gone there', async (_name, leave) => {
            render(
                <>
                    <Host />
                    <button type="button">Elsewhere</button>
                </>
            );
            focusFlag('Intro');
            leave();
            const left = document.activeElement;

            await removeFromOutside('mk-1');

            expect(document.activeElement).toBe(left);
        });

        it('forgets the flag once the menu the pointer opened on it has closed', async () => {
            render(<Host />);
            await act(async () => {
                fireEvent.contextMenu(flag('Intro'), { clientX: 40, clientY: 10 });
            });
            await press(document.activeElement!, { key: 'Escape', code: 'Escape' });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();

            await removeFromOutside('mk-1');

            expect(document.body).toHaveFocus();
        });

        it('moves the focus nowhere when the pointer deletes the marker', async () => {
            render(<Host />);
            await act(async () => {
                fireEvent.contextMenu(flag('Intro'), { clientX: 40, clientY: 10 });
            });

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: 'Delete Marker' }));
            });

            await expect.poll(() => markers()).toEqual([['Verse', 23]]);
            expect(document.body).toHaveFocus();
        });
    });

    it('adds no undo step when the name field closes on the name the marker has', async () => {
        render(<Host />);
        fireEvent.doubleClick(flag('Intro'));

        await press(screen.getByRole('textbox', { name: 'Marker name' }), { key: 'Enter', code: 'Enter' });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(undoSteps()).toBe(0);
    });

    it('moves by a beat in one undo step and announces the bar through the meter map', async () => {
        render(<Host />);

        await press(focusFlag('Verse'), { key: 'ArrowRight', code: 'ArrowRight', altKey: true });

        await expect.poll(() => screen.getByRole('status').textContent).toBe('Verse moved to bar 9, beat 1');
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 24],
        ]);
        expect(flag('Verse')).toHaveFocus();
        expect(undoSteps()).toBe(1);

        await act(async () => {
            await undo();
        });
        expect(markers()).toEqual([
            ['Intro', 4],
            ['Verse', 23],
        ]);
    });
});

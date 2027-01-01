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
import { useStore } from '#/infra/store/useStore';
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
import { ArrangementBar } from '../ArrangementBar';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const focusAfterCollapse = vi.fn();

const Host = ({ collapses = false }: { collapses?: boolean }) => {
    useGlobalKeyboardShortcuts();
    const view = useStore(timelineViewStore, { scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
    return (
        <ArrangementBar
            pixelsPerBeat={view.pixelsPerBeat}
            scrollX={view.scrollX}
            focusAfterCollapse={collapses ? focusAfterCollapse : undefined}
        />
    );
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const section = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}, bar`) });
const sections = () => markerStore.value?.sections.map(({ name, startBeat }) => [name, startBeat]);
const clipIds = () => trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id));
const selectedClips = () => clipSelectionStore.value?.selectedClipIds;
const undoSteps = () => undoHistoryStore.value?.past.length;
const status = () => screen.getByRole('status');

async function press(target: Element, key: string, init: KeyboardEventInit = {}): Promise<boolean> {
    let unclaimed = true;
    await act(async () => {
        unclaimed = fireEvent.keyDown(target, { key, code: key, ...init });
    });
    return unclaimed;
}

function focusSection(name: string): HTMLElement {
    const button = section(name);
    act(() => button.focus());
    return button;
}

const AS_STARTED = [
    ['Intro', 0],
    ['Verse', 16],
    ['Chorus', 32],
];

describe('section bar against the real shortcut listener and action path', () => {
    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<Record<string, never>>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('section bar keyboard integration');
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
        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 4, denominator: 4 }] });
        // Held out of order, so that the keys must go by start.
        markerStore.set({
            markers: [],
            sections: [
                { id: 'sec-3', startBeat: 32, endBeat: 48, name: 'Chorus', color: '#0000aa' },
                { id: 'sec-1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#aa0000' },
                { id: 'sec-2', startBeat: 16, endBeat: 32, name: 'Verse', color: '#00aa00' },
            ],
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
        // The seeds reach project truth now, as they would have by the next frame. Without it a clip
        // delete is refused, and a test that expects the clip to stay would prove nothing.
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        focusAfterCollapse.mockReset();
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

    describe('a pointer drag in flight', () => {
        const drag = async (name: string, fromX: number, toX: number): Promise<void> => {
            await act(async () => {
                fireEvent.mouseDown(section(name), { button: 0, clientX: fromX });
            });
            await act(async () => {
                fireEvent.mouseMove(window, { clientX: toX });
            });
        };
        const release = async (): Promise<void> => {
            await act(async () => {
                fireEvent.mouseUp(window);
            });
        };

        it.each([
            { way: 'Escape', cancel: () => fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' }) },
            { way: 'a window blur', cancel: () => window.dispatchEvent(new Event('blur')) },
            {
                way: 'a hidden page',
                cancel: () => {
                    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                    document.dispatchEvent(new Event('visibilitychange'));
                },
            },
        ])('is cancelled by $way without a write', async ({ cancel }) => {
            render(<Host />);

            await drag('Verse', 200, 260);
            await act(async () => {
                cancel();
            });
            await release();

            expect(sections()).toEqual(expect.arrayContaining(AS_STARTED));
            expect(undoSteps()).toBe(0);
        });

        it('writes nothing on release for a section undone mid-drag, so it can still be redone', async () => {
            render(<Host />);
            await act(async () => {
                await executeAppAction({
                    type: 'addSection',
                    payload: { startBeat: 48, endBeat: 64, name: 'Outro' },
                });
            });

            await drag('Outro', 500, 560);
            await act(async () => {
                await undo();
            });
            await release();

            expect(undoHistoryStore.value?.future).toHaveLength(1);
            await act(async () => {
                await redo();
            });
            expect(sections()).toContainEqual(['Outro', 48]);
        });

        it('writes nothing over an edit made to the section while the drag was held', async () => {
            render(<Host />);

            await drag('Verse', 200, 260);
            await act(async () => {
                await executeAppAction({
                    type: 'resizeSection',
                    payload: { sectionId: 'sec-2', startBeat: 16, endBeat: 28 },
                });
            });
            await release();

            expect(markerStore.value?.sections.find(({ id }) => id === 'sec-2')).toMatchObject({
                startBeat: 16,
                endBeat: 28,
            });
            expect(undoSteps()).toBe(1);
        });
    });

    it('opens the menu of the section that was right-clicked where two overlap', async () => {
        const state = markerStore.value!;
        const fill = { id: 'sec-4', startBeat: 20, endBeat: 28, name: 'Fill', color: '#aaaa00' };
        markerStore.set({ ...state, sections: [...state.sections, fill] });
        flushAutomergeStorageWrites();
        render(<Host />);

        await act(async () => {
            fireEvent.contextMenu(section('Fill'), { clientX: 220, clientY: 10 });
        });
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        });

        await expect.poll(() => sections()?.length).toBe(3);
        expect(sections()).toEqual(expect.arrayContaining(AS_STARTED));
    });

    it('opens the menu of the section the Menu key is pressed on where two overlap', async () => {
        const state = markerStore.value!;
        const fill = { id: 'sec-4', startBeat: 20, endBeat: 28, name: 'Fill', color: '#aaaa00' };
        markerStore.set({ ...state, sections: [...state.sections, fill] });
        flushAutomergeStorageWrites();
        render(<Host />);

        await press(focusSection('Fill'), 'ContextMenu');
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        });

        await expect.poll(() => sections()?.length).toBe(3);
        expect(sections()).toEqual(expect.arrayContaining(AS_STARTED));
    });

    it('keeps the one menu for a right-click inside it', async () => {
        render(<Host />);
        await act(async () => {
            fireEvent.contextMenu(section('Verse'), { clientX: 200, clientY: 10 });
        });
        const menu = screen.getByRole('menu');

        await act(async () => {
            fireEvent.contextMenu(screen.getByRole('button', { name: 'Rename…' }), { clientX: 400, clientY: 60 });
        });

        expect(screen.getAllByRole('menu')).toEqual([menu]);
        expect(menu).toHaveStyle({ left: '200px' });
    });

    it('moves a section a beat to the left by key, in one undo step, and announces it', async () => {
        render(<Host />);

        await press(focusSection('Verse'), 'ArrowLeft', { altKey: true });

        await expect.poll(undoSteps).toBe(1);
        expect(sections()).toContainEqual(['Verse', 15]);
        expect(status()).toHaveTextContent('Verse moved to bar 4, beat 4');
        expect(section('Verse')).toHaveFocus();
    });

    it('opens the name field on Space, as on Enter', async () => {
        render(<Host />);

        expect(await press(focusSection('Verse'), ' ')).toBe(false);

        expect(screen.getByRole('textbox', { name: 'Section name' })).toHaveValue('Verse');
    });

    it('speaks the same announcement again when a move repeats after an undo', async () => {
        render(<Host />);
        focusSection('Verse');
        await press(section('Verse'), 'ArrowRight', { altKey: true });
        const first = screen.getByText('Verse moved to bar 5, beat 2');
        await act(async () => {
            await undo();
        });

        await press(section('Verse'), 'ArrowRight', { altKey: true });

        const second = screen.getByText('Verse moved to bar 5, beat 2');
        expect(second).not.toBe(first);
        expect(status()).toContainElement(second);
    });

    it('is one tab stop, each section a button named with its place and announced once', () => {
        render(<Host />);
        const buttons = screen.getAllByRole('button');

        expect(buttons.filter((button) => button.tabIndex === 0)).toEqual([section('Intro')]);
        expect(buttons.filter((button) => button.tabIndex === -1)).toHaveLength(2);
        expect(section('Verse')).toHaveAccessibleName('Verse, bar 5, beat 1');
        expect(screen.queryByRole('group')).not.toBeInTheDocument();
    });

    it('walks the sections by start and stays put at either end', async () => {
        render(<Host />);
        focusSection('Intro');

        await press(section('Intro'), 'ArrowLeft');
        expect(section('Intro')).toHaveFocus();
        await press(section('Intro'), 'ArrowRight');
        expect(section('Verse')).toHaveFocus();
        expect(section('Verse')).toHaveAttribute('tabindex', '0');
        await press(section('Verse'), 'End');
        expect(section('Chorus')).toHaveFocus();
        await press(section('Chorus'), 'ArrowRight');
        expect(section('Chorus')).toHaveFocus();
        await press(section('Chorus'), 'Home');
        expect(section('Intro')).toHaveFocus();
    });

    it('leaves the keys it does not handle to the global shortcuts', async () => {
        render(<Host />);
        const button = focusSection('Verse');

        expect(await press(button, 'ArrowLeft', { ctrlKey: true })).toBe(true);
        expect(await press(button, 'x')).toBe(true);
        expect(button).toHaveFocus();
    });

    it('claims Enter for the name field, keeps the name on Escape and returns focus', async () => {
        render(<Host />);

        expect(await press(focusSection('Verse'), 'Enter')).toBe(false);

        const field = screen.getByRole('textbox', { name: 'Section name' });
        expect(field).toHaveValue('Verse');
        expect(field.closest('button')).toBeNull();
        expect(selectedClips()).toEqual(['clip-1']);
        fireEvent.change(field, { target: { value: 'Bridge' } });
        await press(field, 'Escape');
        expect(section('Verse')).toHaveFocus();
        expect(undoSteps()).toBe(0);

        // The same key away from the bar does reach the shortcut.
        await press(document.body, 'Enter');
        expect(selectedClips()).toEqual([]);
    });

    it('writes nothing for an untouched name field, though the section was renamed meanwhile', async () => {
        render(<Host />);
        await press(focusSection('Verse'), 'Enter');
        const field = screen.getByRole('textbox', { name: 'Section name' });
        const state = markerStore.value!;
        const sections = state.sections.map((candidate) =>
            candidate.id === 'sec-2' ? { ...candidate, name: 'Bridge' } : candidate
        );
        await act(async () => markerStore.set({ ...state, sections }));
        expect(field).toHaveValue('Bridge');

        await press(field, 'Enter');

        expect(section('Bridge')).toHaveFocus();
        expect(undoSteps()).toBe(0);
    });

    it('keeps a naming started by key through a double-click that selects a word in the field', async () => {
        render(<Host />);
        await press(focusSection('Verse'), 'Enter');
        const field = screen.getByRole('textbox', { name: 'Section name' });

        fireEvent.doubleClick(field);
        await press(field, 'Enter');

        await expect.poll(() => section('Verse')).toHaveFocus();
    });

    it('renames on Enter in the field and returns focus to the section', async () => {
        render(<Host />);
        await press(focusSection('Verse'), 'Enter');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Bridge' } });

        await press(screen.getByRole('textbox'), 'Enter');

        await expect.poll(() => section('Bridge')).toHaveFocus();
        expect(undoSteps()).toBe(1);
    });

    it('deletes the focused section, not the selected clip, in one undo step and goes to the next', async () => {
        render(<Host />);

        await press(focusSection('Verse'), 'Delete');

        await expect.poll(sections).toEqual([
            ['Chorus', 32],
            ['Intro', 0],
        ]);
        expect(section('Chorus')).toHaveFocus();
        expect(status()).toHaveTextContent('Verse deleted');
        expect(clipIds()).toEqual(['clip-1']);
        // An unclaimed Delete reaches the clip shortcut, which empties the selection at once.
        expect(selectedClips()).toEqual(['clip-1']);
        expect(undoSteps()).toBe(1);

        await act(async () => {
            await undo();
        });
        expect(sections()).toHaveLength(3);
    });

    it('goes to the previous section after the last one is deleted, and ignores a held key', async () => {
        render(<Host />);
        const button = focusSection('Chorus');

        await press(button, 'Backspace', { repeat: true });
        expect(sections()).toHaveLength(3);
        await press(button, 'Backspace');

        await expect.poll(() => sections()?.length).toBe(2);
        expect(section('Verse')).toHaveFocus();
    });

    it('puts focus on the bar when the only section goes and the row stays', async () => {
        markerStore.set({
            markers: [],
            sections: [{ id: 'sec-1', startBeat: 0, endBeat: 16, name: 'Intro', color: '' }],
        });
        render(<Host />);

        await press(focusSection('Intro'), 'Delete');

        const bar = screen.getByRole('region', { name: 'Arrangement sections' });
        await expect.poll(() => document.activeElement).toBe(bar);
        expect(status()).toHaveTextContent('Intro deleted');
    });

    it('hands focus on and still announces when the only section takes the row with it', async () => {
        markerStore.set({
            markers: [],
            sections: [{ id: 'sec-1', startBeat: 0, endBeat: 16, name: 'Intro', color: '' }],
        });
        render(<Host collapses />);

        await press(focusSection('Intro'), 'Delete');

        await expect.poll(() => focusAfterCollapse.mock.calls.length).toBe(1);
        expect(screen.queryByRole('region', { name: 'Arrangement sections' })).not.toBeInTheDocument();
        expect(status()).toHaveTextContent('Intro deleted');
    });

    it('adds up quick moves by a beat, each one undo step, and announces the last', async () => {
        render(<Host />);
        const button = focusSection('Verse');
        const right = { key: 'ArrowRight', code: 'ArrowRight', altKey: true };

        // One act: no render between the presses, and no move has committed yet.
        await act(async () => {
            fireEvent.keyDown(button, right);
            fireEvent.keyDown(button, right);
            fireEvent.keyDown(button, right);
        });

        await expect.poll(undoSteps).toBe(3);
        expect(sections()?.[2]).toEqual(['Verse', 19]);
        expect(status()).toHaveTextContent('Verse moved to bar 5, beat 4');
        expect(section('Verse')).toHaveFocus();

        await act(async () => {
            await undo();
        });
        expect(sections()?.[2]).toEqual(['Verse', 18]);
    });

    it('does not move the first section left of the start', async () => {
        render(<Host />);

        await press(focusSection('Intro'), 'ArrowLeft', { altKey: true });

        expect(sections()?.[1]).toEqual(['Intro', 0]);
        expect(undoSteps()).toBe(0);
    });

    it.each([
        ['the Menu key', 'ContextMenu', {}],
        ['Shift+F10', 'F10', { shiftKey: true }],
    ])('opens the section menu on %s and returns focus when it closes', async (_name, key, init) => {
        render(<Host />);

        await press(focusSection('Verse'), key, init);
        expect(screen.getByRole('menu')).toHaveTextContent('Loop Section');
        await act(async () => {
            fireEvent.keyDown(document, { key: 'Escape' });
        });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(section('Verse')).toHaveFocus();
    });

    it('goes to the next section after deleting through the menu opened by key', async () => {
        render(<Host />);
        await press(focusSection('Verse'), 'ContextMenu');

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        });

        await expect.poll(() => sections()?.length).toBe(2);
        expect(section('Chorus')).toHaveFocus();
    });

    it('moves focus on when an undo takes the focused section away', async () => {
        render(<Host />);
        await act(async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { startBeat: 48, endBeat: 64, name: 'Outro' },
            });
        });
        focusSection('Outro');

        await act(async () => {
            await undo();
        });

        expect(section('Chorus')).toHaveFocus();
    });

    it('closes the menu of a section removed elsewhere, keeps focus in the bar and reopens nothing', async () => {
        render(<Host />);
        await press(focusSection('Verse'), 'ContextMenu');
        const before = markerStore.value!;

        act(() => {
            markerStore.set({ ...before, sections: before.sections.filter(({ id }) => id !== 'sec-2') });
        });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(section('Chorus')).toHaveFocus();
        act(() => {
            markerStore.set(before);
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([
        ['a press elsewhere ends the rename', 'blur'],
        ['the menu opened over the rename field closes on a press outside', 'menu'],
    ])('takes no focus to a neighbour of a section removed after %s', async (_name, way) => {
        render(<Host />);
        await press(focusSection('Verse'), 'Enter');
        const field = screen.getByRole('textbox', { name: 'Section name' });

        if (way === 'menu') {
            await act(async () => {
                fireEvent.contextMenu(field, { clientX: 200, clientY: 10 });
            });
            act(() => pressOutside());
        } else {
            await act(async () => {
                field.blur();
            });
        }
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.body).toHaveFocus();
        const before = markerStore.value!;
        act(() => {
            markerStore.set({ ...before, sections: before.sections.filter(({ id }) => id !== 'sec-2') });
        });

        expect(document.body).toHaveFocus();
    });

    it('keeps the focused section mounted when it is scrolled away, and scrolls to one out of view', async () => {
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
        render(<Host />);
        const intro = focusSection('Intro');

        act(() => {
            timelineViewStore.set({ ...timelineViewStore.value!, scrollX: 5000 });
        });
        expect(section('Intro')).toBe(intro);
        expect(intro).toHaveFocus();

        // Left of the view: brought to its left edge.
        await press(intro, 'End');
        expect(timelineViewStore.value?.scrollX).toBe(32 * 10 - 24);
        expect(section('Chorus')).toHaveFocus();

        // Right of the view: brought in from the right.
        await press(section('Chorus'), 'Home');
        expect(timelineViewStore.value?.scrollX).toBe(0);
        await press(section('Intro'), 'End');
        expect(timelineViewStore.value?.scrollX).toBe(48 * 10 + 24 - 300);
        expect(sections()).toHaveLength(AS_STARTED.length);
    });

    describe('pointer presses', () => {
        const togglePlayback = () => vi.spyOn(getHandlerMap().togglePlayback!, 'execute').mockReturnValue(undefined);

        /** Space as typed now, at whatever holds the focus. */
        const pressSpace = async (): Promise<void> => {
            await press(document.activeElement!, ' ', { code: 'Space' });
        };

        const rightClick = async (name: string): Promise<void> => {
            const target = section(name);
            pressWithMouse(target, { button: 2 });
            await act(async () => {
                fireEvent.contextMenu(target, { clientX: 200, clientY: 10 });
            });
            expect(screen.getByRole('menu')).toHaveTextContent('Loop Section');
        };

        it('takes no focus, and makes the pressed section the tab stop', () => {
            render(<Host />);

            pressWithMouse(section('Verse'), { clientX: 200 });

            expect(document.body).toHaveFocus();
            expect(section('Verse')).toHaveAttribute('tabindex', '0');
            expect(section('Intro')).toHaveAttribute('tabindex', '-1');
        });

        it('leaves Delete to the selected clips', async () => {
            render(<Host />);
            pressWithMouse(section('Verse'), { clientX: 200 });

            await press(document.activeElement!, 'Delete');

            await expect.poll(clipIds).toEqual([]);
            expect(sections()).toHaveLength(3);
        });

        it('leaves Space to the transport', async () => {
            render(<Host />);
            const toggled = togglePlayback();
            pressWithMouse(section('Verse'), { clientX: 200 });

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
                    pressWithMouse(section('Verse'), { clientX: 200 });
                    act(() => {
                        fireEvent.doubleClick(section('Verse'));
                    });
                } else {
                    await rightClick('Verse');
                    await act(async () => {
                        fireEvent.click(screen.getByRole('button', { name: 'Rename…' }));
                    });
                }

                await press(screen.getByRole('textbox', { name: 'Section name' }), 'Enter');

                expect(document.body).toHaveFocus();
                await pressSpace();
                await expect.poll(() => toggled.mock.calls.length).toBe(1);
            }
        );

        it('takes no focus to a neighbour after Delete in a menu opened by pointer', async () => {
            render(<Host />);
            focusSection('Verse');
            await rightClick('Verse');

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
            });

            await expect.poll(() => sections()?.length).toBe(2);
            expect(document.body).toHaveFocus();
        });

        it('ends a rename when another section is pressed, without taking the focus', async () => {
            render(<Host />);
            await press(focusSection('Verse'), 'Enter');
            fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Bridge' } });

            await act(async () => {
                pressWithMouse(section('Chorus'), { clientX: 400 });
            });

            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            expect(section('Bridge')).not.toHaveFocus();
            expect(section('Chorus')).not.toHaveFocus();
        });

        it('releases the focused section, which then leaves with the view, when another is pressed', () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
            render(<Host />);
            const intro = focusSection('Intro');
            pressWithMouse(section('Verse'), { clientX: 200 });
            expect(document.body).toHaveFocus();

            act(() => {
                timelineViewStore.set({ ...timelineViewStore.value!, scrollX: 5000 });
            });

            expect(intro).not.toBeInTheDocument();
            expect(section('Verse')).toHaveAttribute('tabindex', '0');
        });
    });
});

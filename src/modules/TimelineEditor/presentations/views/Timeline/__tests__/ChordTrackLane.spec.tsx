import { type ReactElement } from 'react';

import { act, render as renderBare, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { TooltipProvider } from '#/components/ui/tooltip';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { createAppActionCommittedError } from '#/modules/Command/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { projectStore } from '#/modules/Project/stores';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';

import { findChordEventAtLocalX, resolveChordBlockWidth } from '../chordTrack/chordTrackModel';
import { ChordTrackLane } from '../ChordTrackLane';
import { ChordTrackRow } from '../ChordTrackRow';

// The suite stubs tooltips out; the key's own is asserted here.
vi.unmock('#/components/ui/tooltip');

/** The options key carries a tooltip, which the app provides for at its root. */
const render = (ui: ReactElement) => renderBare(ui, { wrapper: TooltipProvider });

let mockChordState: { enabled: boolean; events: Array<Record<string, unknown>> } = { enabled: false, events: [] };
let mockProjectState: { keyRoot: number; scaleName: string } = { keyRoot: 0, scaleName: 'chromatic' };

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: unknown) => (store === projectStore ? mockProjectState : mockChordState)),
}));

const { executeAppAction } = vi.hoisted(() => ({
    executeAppAction: vi.fn<typeof import('#/modules/Command/useCases').executeAppAction>(),
}));

vi.mock('#/modules/Command/useCases', async () => ({
    ...(await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases')),
    executeAppAction: (
        action: Parameters<typeof executeAppAction>[0],
        options?: Parameters<typeof executeAppAction>[1]
    ) => executeAppAction(action, options),
    executeUserAppAction: vi.fn(),
}));

const oneEvent = { id: 'c1', beat: 4, duration: 4, root: 0, quality: 'major' as const };

function renderChordLane() {
    mockChordState = { enabled: false, events: [oneEvent] };
    // A released drag asks the store itself where its chord stands.
    configureAutomergeStoragePort(null);
    chordTrackStore.set({ enabled: false, events: [oneEvent] });
    return render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
}

function getChordBlock(): HTMLElement {
    const block = screen.getByRole('button', { name: 'C chord at beat 4' });
    Object.defineProperties(block, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
    return block;
}

function expectAction(action: Parameters<typeof executeAppAction>[0]): void {
    expect(executeAppAction).toHaveBeenCalledWith(action, { onCommitted: expect.any(Function) });
}

function mockCommittedActionOnce(): void {
    executeAppAction.mockImplementationOnce(async (_action, options) => {
        options?.onCommitted?.();
    });
}

function mockCommittedAction(): void {
    executeAppAction.mockImplementation(async (_action, options) => {
        options?.onCommitted?.();
    });
}

async function runAndSettle(interaction: () => void): Promise<void> {
    await act(async () => {
        interaction();
        await Promise.resolve();
    });
}

const FOLLOWING_KEY_NAME = 'Chord track options: harmonic following is on';

function getOptionsKey(): HTMLElement {
    const name = mockChordState.enabled ? FOLLOWING_KEY_NAME : 'Chord track options';
    return screen.getByRole('button', { name });
}

function openOptions(): void {
    fireEvent.keyDown(getOptionsKey(), { key: 'Enter' });
}

function chooseOption(role: 'menuitem' | 'menuitemcheckbox', name: string): void {
    openOptions();
    fireEvent.click(screen.getByRole(role, { name }));
}

function openEmptySpotMenu(): HTMLElement {
    const region = screen.getByRole('region', { name: 'Chord track' });
    region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);
    fireEvent.contextMenu(region, { clientX: 500, clientY: 10 });
    return screen.getByRole('menu', { name: 'Add chord' });
}

describe('ChordTrackLane', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        executeAppAction.mockReturnValue(new Promise<void>(() => {}));
        mockChordState = { enabled: false, events: [] };
        mockProjectState = { keyRoot: 0, scaleName: 'chromatic' };
    });

    afterEach(() => {
        document.documentElement.removeAttribute('data-drag-gesture-active');
    });

    it('shows the empty-state hint and disables clearing when there are no chords', () => {
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        expect(screen.getByText(/Right-click to add chords/)).toBeInTheDocument();
        openOptions();
        expect(screen.getByRole('menuitem', { name: 'Clear All Chords' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('keeps an edge on a chord block under forced colours', () => {
        renderChordLane();

        expect(getChordBlock()).toHaveClass(...FILLED_SHAPE_EDGE_CLASS_NAME.split(' '));
    });

    it('shows a dashed box on a chord block focused by key under forced colours', () => {
        renderChordLane();

        expect(getChordBlock()).toHaveClass('forced-colors:focus-visible:daw-forced-focus');
    });

    it('renders a chord block with its formatted name and title, and offers clearing', () => {
        mockChordState = { enabled: false, events: [oneEvent] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        expect(screen.getByText('C')).toBeInTheDocument();
        expect(screen.getByTitle('C — 4 beats')).toBeInTheDocument();
        openOptions();
        expect(screen.getByRole('menuitem', { name: 'Clear All Chords' })).not.toHaveAttribute('aria-disabled');
    });

    it('shows no part of a name on a chip too narrow for it, and keeps the chord named', () => {
        mockChordState = { enabled: false, events: [{ ...oneEvent, duration: 0.25 }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

        const chip = screen.getByRole('button', { name: 'C chord at beat 4' });
        expect(chip).toHaveTextContent(/^$/);
        expect(chip).toHaveAttribute('title', 'C — 0.25 beats');
    });

    it('shows a minor chord in its short form, and names it and its menu the same way', () => {
        mockChordState = { enabled: false, events: [{ ...oneEvent, root: 5, quality: 'min7' }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

        const chip = screen.getByRole('button', { name: 'Fm7 chord at beat 4' });
        expect(chip).toHaveTextContent('Fm7');
        expect(chip).toHaveAttribute('title', 'Fm7 — 4 beats');
        fireEvent.keyDown(chip, { key: 'Enter' });
        expect(screen.getByRole('menu')).toHaveAccessibleName('Chord actions for Fm7');
    });

    it.each([
        { key: 'ArrowRight', said: 'Moved Fm7 chord to beat 4.25.' },
        { key: 'Delete', said: 'Removed Fm7 chord at beat 4.' },
    ])('says the shown name after $key', async ({ key, said }) => {
        mockCommittedAction();
        mockChordState = { enabled: false, events: [{ ...oneEvent, root: 5, quality: 'min7' }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const chip = screen.getByRole('button', { name: /chord at beat 4/ });

        await runAndSettle(() => fireEvent.keyDown(chip, { key }));

        expect(screen.getByRole('status')).toHaveTextContent(said);
    });

    it('rings a focused chord inside its chip, which clips what reaches past it', () => {
        renderChordLane();

        expect(getChordBlock()).toHaveClass(
            'outline-hidden',
            'focus-visible:ring-1',
            'focus-visible:ring-inset',
            'focus-visible:ring-ring',
            'forced-colors:-outline-offset-1'
        );
    });

    it('gives the options key a tooltip, and keeps the open menu marked on the key', async () => {
        renderChordLane();
        const key = getOptionsKey();

        fireEvent.focus(key);

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Chord track options');

        openOptions();

        // The lane shows the key by this state while its menu is open.
        expect(key).toHaveAttribute('aria-expanded', 'true');
    });

    it.each([
        [true, FOLLOWING_KEY_NAME],
        [false, 'Chord track options'],
    ])('names the key and its tooltip for following %s', async (enabled, name) => {
        mockChordState = { enabled, events: [] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const key = screen.getByRole('button', { name });

        fireEvent.focus(key);

        expect((await screen.findByRole('tooltip')).textContent).toBe(name);
    });

    it('fits a chip again once a font has finished loading', async () => {
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const context = document.createElement('canvas').getContext('2d')!;
        let measuredWidth = 1000;
        const measureSpy = vi
            .spyOn(context, 'measureText')
            .mockImplementation(() => ({ width: measuredWidth }) as TextMetrics);
        try {
            mockChordState = { enabled: false, events: [{ ...oneEvent, root: 6, quality: 'dim' }] };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const chip = screen.getByRole('button', { name: 'F#dim chord at beat 4' });
            expect(chip).toHaveTextContent(/^$/);

            measuredWidth = 10;
            await act(async () => {
                fonts.dispatchEvent(new Event('loadingdone'));
                await Promise.resolve();
            });

            expect(chip).toHaveTextContent('F#dim');
        } finally {
            measureSpy.mockRestore();
            Reflect.deleteProperty(document, 'fonts');
        }
    });

    it('culls chord blocks that scroll off-screen', () => {
        mockChordState = {
            enabled: false,
            events: [
                oneEvent,
                { id: 'shown', beat: 60, duration: 4, root: 7, quality: 'major' },
                { id: 'c2', beat: 1000, duration: 1, root: 2, quality: 'min7' },
            ],
        };
        // The view starts at beat 50, so `oneEvent` is past its left edge and `c2` past its right.
        const { container } = render(<ChordTrackLane pixelsPerBeat={16} scrollX={800} viewportWidth={1000} />);
        // By the attribute: a chip outside the view draws no name whether it is mounted or not.
        const mounted = [...container.querySelectorAll('[data-chord-event-id]')];
        expect(mounted.map((chip) => chip.getAttribute('data-chord-event-id'))).toEqual(['shown']);
    });

    it('culls against the real viewport width instead of a fixed guess', () => {
        // Beat 300 at pixelsPerBeat=16 → x=4800: past a hard-coded 4000px cull,
        // but well inside a 6000px-wide viewport (#2039).
        mockChordState = {
            enabled: false,
            events: [{ id: 'wide', beat: 300, duration: 1, root: 0, quality: 'major' }],
        };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={6000} />);
        expect(screen.getByText('C')).toBeInTheDocument();
    });

    it('reflects the enabled flag on the harmonic following check item', () => {
        mockChordState = { enabled: true, events: [] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        expect(getOptionsKey()).not.toHaveAttribute('title');
        openOptions();
        const following = screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' });
        expect(following).toHaveAttribute('aria-checked', 'true');
        expect(following).not.toHaveAttribute('title');
    });

    it.each([
        [true, 'Harmonic following on'],
        [false, 'Harmonic following off'],
    ])('describes the lane when following is %s', (enabled, description) => {
        mockChordState = { enabled, events: [] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        expect(screen.getByRole('region', { name: 'Chord track' })).toHaveAccessibleDescription(description);
    });

    it('dispatches toggle and clear actions through Command', () => {
        const empty = render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        chooseOption('menuitemcheckbox', 'Harmonic Following');
        expect(executeAppAction).toHaveBeenCalledWith(
            { type: 'toggleChordTrack', payload: { enabled: true } },
            { onCommitted: expect.any(Function) }
        );
        empty.unmount();

        renderChordLane();
        chooseOption('menuitem', 'Clear All Chords');
        expect(executeAppAction).toHaveBeenCalledWith(
            { type: 'clearChordTrack' },
            { onCommitted: expect.any(Function) }
        );
    });

    it('lists following and clearing after all 12 chord root choices for an empty spot', () => {
        renderChordLane();

        const menu = openEmptySpotMenu();
        const items = Array.from(menu.querySelectorAll('[role^="menuitem"]'), (item) => item.textContent.trim());

        expect(items).toEqual([
            'Add C',
            'Add C#',
            'Add D',
            'Add D#',
            'Add E',
            'Add F',
            'Add F#',
            'Add G',
            'Add G#',
            'Add A',
            'Add A#',
            'Add B',
            'Harmonic Following',
            'Clear All Chords',
        ]);

        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Add G' }));
        expectAction({ type: 'addChordEvent', payload: { beat: 31, root: 7, quality: 'major', duration: 4 } });
    });

    it('turns following off from the empty-spot menu, closes it and moves focus to nothing new', async () => {
        executeAppAction.mockResolvedValueOnce(undefined);
        mockChordState = { enabled: true, events: [oneEvent] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const following = within(openEmptySpotMenu()).getByRole('menuitemcheckbox', { name: 'Harmonic Following' });
        expect(following).toHaveAttribute('aria-checked', 'true');

        await runAndSettle(() => fireEvent.click(following));

        expectAction({ type: 'toggleChordTrack', payload: { enabled: false } });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.body).toHaveFocus();
    });

    it('clears the chords from the empty-spot menu, closes it and moves focus to nothing new', async () => {
        executeAppAction.mockResolvedValueOnce(undefined);
        renderChordLane();
        const clear = within(openEmptySpotMenu()).getByRole('menuitem', { name: 'Clear All Chords' });

        await runAndSettle(() => fireEvent.click(clear));

        expectAction({ type: 'clearChordTrack' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.body).toHaveFocus();
    });

    it('disables clearing in the empty-spot menu when there are no chords', () => {
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        expect(within(openEmptySpotMenu()).getByRole('menuitem', { name: 'Clear All Chords' })).toBeDisabled();
    });

    it('opens the add-chord popover and quick-adds after the last event', () => {
        mockChordState = { enabled: false, events: [oneEvent] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        chooseOption('menuitem', 'Add Chord');

        fireEvent.click(screen.getByRole('button', { name: 'C' }));

        expect(executeAppAction).toHaveBeenCalledWith(
            { type: 'addChordEvent', payload: { beat: 8, root: 0, quality: 'major', duration: 4 } },
            { onCommitted: expect.any(Function) }
        );
    });

    it('quick-adds at beat 0 when there are no existing events', () => {
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        chooseOption('menuitem', 'Add Chord');
        fireEvent.click(screen.getByRole('button', { name: 'C' }));
        expect(executeAppAction).toHaveBeenCalledWith(
            { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', duration: 4 } },
            { onCommitted: expect.any(Function) }
        );
    });

    it('right-clicking empty space opens the quick-add root menu at the clicked beat', () => {
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });

        expect(screen.getByText('Beat 12')).toBeInTheDocument();
        fireEvent.click(screen.getByText('Add C'));
        expectAction({ type: 'addChordEvent', payload: { beat: 12, root: 0, quality: 'major', duration: 4 } });
    });

    it('draws the chord menu outside the contained lane, so it opens at the pointer', () => {
        // The lane sits in a contain: strict ancestor, which would place a fixed menu from that ancestor's corner.
        renderBare(
            <div className="contain-strict">
                <ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />
            </div>,
            { wrapper: TooltipProvider }
        );
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });

        expect(screen.getByRole('menu', { name: 'Add chord' }).closest('.contain-strict')).toBeNull();
    });

    it('keeps the chord menu inside the window at the lower and right edge', () => {
        const menuWidth = 160;
        const menuHeight = 300;
        const windowWidth = 800;
        const windowHeight = 600;
        const originalWidth = window.innerWidth;
        const originalHeight = window.innerHeight;
        window.innerWidth = windowWidth;
        window.innerHeight = windowHeight;
        try {
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const region = screen.getByRole('region', { name: 'Chord track' });
            region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

            fireEvent.contextMenu(region, { clientX: 790, clientY: 590 });

            const menu = screen.getByRole('menu', { name: 'Add chord' });
            expect(menu.style.left).toBe('600px');
            expect(menu.style.top).toBe('');
            expect(menu.style.bottom).toBe('10px');
            expect(menu.style.maxHeight).toBe('calc(-18px + 100vh)');
            expect(menu.style.overflowY).toBe('auto');
            expect(Number.parseFloat(menu.style.left) + menuWidth).toBeLessThanOrEqual(windowWidth);
            expect(Number.parseFloat(menu.style.bottom) + menuHeight).toBeLessThanOrEqual(windowHeight);
        } finally {
            window.innerWidth = originalWidth;
            window.innerHeight = originalHeight;
        }
    });

    it('keeps the chord-event menu inside the window at the lower and right edge', () => {
        const originalWidth = window.innerWidth;
        const originalHeight = window.innerHeight;
        window.innerWidth = 800;
        window.innerHeight = 600;
        try {
            executeAppAction.mockResolvedValue(undefined);
            mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 48 }] };
            chordTrackStore.set({ enabled: false, events: [{ ...oneEvent, beat: 48 }] });
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const region = screen.getByRole('region', { name: 'Chord track' });
            region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

            fireEvent.contextMenu(region, { clientX: 790, clientY: 590 });

            const menu = screen.getByRole('menu', { name: /^Chord actions for/ });
            expect(menu).not.toHaveClass('w-max');
            expect(menu).toHaveClass('w-60', 'max-w-[calc(100vw-16px)]');
            // 800, less the menu's 240 and 8px of margin.
            expect(menu.style.left).toBe('552px');
            expect(menu.style.top).toBe('');
            expect(menu.style.bottom).toBe('10px');
            expect(menu.style.maxHeight).toBe('calc(-18px + 100vh)');
            expect(menu.style.overflowY).toBe('auto');
        } finally {
            window.innerWidth = originalWidth;
            window.innerHeight = originalHeight;
        }
    });

    it('right-clicking an existing chord opens its quality/root/delete menu', async () => {
        executeAppAction.mockResolvedValue(undefined);
        mockChordState = { enabled: false, events: [oneEvent] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });

        expect(screen.getByText('Quality')).toBeInTheDocument();
        expect(screen.getByText('Root')).toBeInTheDocument();

        await runAndSettle(() => fireEvent.click(screen.getByText('min7')));
        expectAction({ type: 'updateChordEvent', payload: { eventId: 'c1', quality: 'min7' } });
        expect(screen.queryByText('Delete Chord')).not.toBeInTheDocument();

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        await runAndSettle(() => fireEvent.click(screen.getByRole('menuitemradio', { name: 'D' })));
        expectAction({ type: 'updateChordEvent', payload: { eventId: 'c1', root: 2 } });
        expect(screen.queryByText('Delete Chord')).not.toBeInTheDocument();

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        await runAndSettle(() => fireEvent.click(screen.getByText('Delete Chord')));
        expectAction({ type: 'removeChordEvent', payload: { eventId: 'c1' } });
    });

    it('keeps a stable drag preview on lane exit without committing', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 7 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 7 });
        fireEvent.pointerLeave(block, { clientX: 120, pointerId: 7 });

        expect(block).toHaveStyle({ left: '96px' });
        expect(block.setPointerCapture).toHaveBeenCalledWith(7);
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('follows the pointer back to two pixels from the press once the drag has started', async () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 8 });
        fireEvent.pointerMove(block, { clientX: 104, pointerId: 8 });
        fireEvent.pointerMove(block, { clientX: 66, pointerId: 8 });
        // A quarter beat is four pixels here, and two of them round up to it.
        expect(block).toHaveStyle({ left: '68px' });
        fireEvent.pointerUp(block, { clientX: 66, pointerId: 8 });

        await waitFor(() => {
            expect(executeAppAction).toHaveBeenCalledExactlyOnceWith(
                {
                    type: 'moveChordEvent',
                    payload: { eventId: 'c1', beat: 4.25 },
                },
                { onCommitted: expect.any(Function) }
            );
        });
    });

    it('commits once when captured pointer-up occurs outside the lane', async () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 8 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 8 });
        fireEvent.pointerLeave(block, { clientX: 120, pointerId: 8 });
        fireEvent.pointerUp(block, { clientX: 120, pointerId: 8 });

        await waitFor(() => {
            expect(executeAppAction).toHaveBeenCalledTimes(1);
        });
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });
    });

    it('commits the previewed beat once when the pointer is cancelled mid-drag', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 9 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 9 });
        fireEvent.pointerCancel(block, { pointerId: 9 });

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });

        fireEvent.pointerUp(block, { clientX: 96, pointerId: 9 });
        expect(executeAppAction).toHaveBeenCalledTimes(1);
    });

    it('commits the previewed beat once when pointer capture is lost mid-drag', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 10 });
        expect(block.setPointerCapture).toHaveBeenCalledWith(10);
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 10 });
        expect(block).toHaveStyle({ left: '96px' });
        fireEvent.lostPointerCapture(block, { pointerId: 10 });

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });

        fireEvent.pointerUp(block, { clientX: 96, pointerId: 10 });
        expect(executeAppAction).toHaveBeenCalledTimes(1);
    });

    it('keeps the dragged chord mounted past the cull edge and commits only where it is released', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 41 });
        // Beat 64.5 puts the block at 1032px, past the 1000px viewport plus its 20px cull margin.
        fireEvent.pointerMove(block, { clientX: 1030, pointerId: 41 });

        expect(block).toBeInTheDocument();
        expect(block).toHaveStyle({ left: '1032px' });
        expect(executeAppAction).not.toHaveBeenCalled();

        fireEvent.pointerMove(block, { clientX: 400, pointerId: 41 });
        fireEvent.pointerUp(block, { clientX: 400, pointerId: 41 });

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 25 } });
    });

    it('ends the drag when the dragged chord is deleted mid-drag, and dispatches nothing for it', async () => {
        const otherEvent = { id: 'c2', beat: 12, duration: 4, root: 7, quality: 'major' };
        mockChordState = { enabled: false, events: [oneEvent, otherEvent] };
        const view = render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const block = getChordBlock();
        executeAppAction.mockResolvedValueOnce(undefined);
        const mark = 'data-drag-gesture-active';

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 31 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 31 });
        await runAndSettle(() => fireEvent.keyDown(block, { key: 'Delete' }));
        mockChordState = { enabled: false, events: [otherEvent] };
        chordTrackStore.set({ enabled: false, events: [{ ...otherEvent, quality: 'major' }] });
        view.rerender(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        expect(block).not.toBeInTheDocument();
        expect(document.documentElement).toHaveAttribute(mark);

        // The browser fires the release of a removed capture target at the Document.
        fireEvent.lostPointerCapture(document, { pointerId: 31 });

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'removeChordEvent', payload: { eventId: 'c1' } });
        expect(document.documentElement).not.toHaveAttribute(mark);

        const other = screen.getByRole('button', { name: 'G chord at beat 12' });
        Object.defineProperty(other, 'setPointerCapture', { configurable: true, value: vi.fn() });
        fireEvent.pointerDown(other, { button: 0, clientX: 192, pointerId: 32 });
        expect(other.setPointerCapture).toHaveBeenCalledWith(32);
        fireEvent.pointerMove(other, { clientX: 224, pointerId: 32 });
        expect(other).toHaveStyle({ left: '224px' });
    });

    it('commits the previewed beat once when the window blurs mid-drag', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 17 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 17 });
        fireEvent.blur(window);

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });

        fireEvent.pointerUp(block, { clientX: 96, pointerId: 17 });
        expect(executeAppAction).toHaveBeenCalledTimes(1);
    });

    it('leaves a chord between two beats where it is for a pixel of jitter in a click', () => {
        mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 4.1 }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const block = screen.getByRole('button', { name: 'C chord at beat 4.1' });
        Object.defineProperty(block, 'setPointerCapture', { configurable: true, value: vi.fn() });

        fireEvent.pointerDown(block, { button: 0, clientX: 66, pointerId: 23 });
        fireEvent.pointerMove(block, { clientX: 67, pointerId: 23 });
        fireEvent.pointerUp(block, { clientX: 67, pointerId: 23 });

        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('drops the drag of a chord that was moved elsewhere while it was held', () => {
        const { rerender } = renderChordLane();
        const block = getChordBlock();
        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 24 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 24 });
        mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 8 }] };
        chordTrackStore.set({ enabled: false, events: [{ ...oneEvent, beat: 8, quality: 'major' }] });
        rerender(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

        fireEvent.pointerUp(block, { clientX: 96, pointerId: 24 });

        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('converts pointer travel at the zoom in effect when the pointer moves', () => {
        const { rerender } = renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 22 });
        rerender(<ChordTrackLane pixelsPerBeat={32} scrollX={0} viewportWidth={1000} />);
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 22 });
        expect(block).toHaveStyle({ left: '160px' });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 22 });

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 5 } });
    });

    it('cancels an active mouse drag and opens no menu on right-click', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 25 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 25 });
        expect(block).toHaveStyle({ left: '96px' });

        fireEvent.contextMenu(block, { clientX: 96, clientY: 10 });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(block).toHaveStyle({ left: '64px' });
        expect(executeAppAction).not.toHaveBeenCalled();

        fireEvent.pointerUp(block, { clientX: 96, pointerId: 25 });
        expect(block).toHaveStyle({ left: '64px' });
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('abandons the drag on Escape: the preview snaps back and nothing is dispatched', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 18 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 18 });
        expect(block).toHaveStyle({ left: '96px' });
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(block).toHaveStyle({ left: '64px' });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 18 });

        expect(block).toHaveStyle({ left: '64px' });
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('marks the drag for other Escape owners from pointerdown until it ends', () => {
        renderChordLane();
        const block = getChordBlock();
        const mark = 'data-drag-gesture-active';

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 19 });
        expect(document.documentElement).toHaveAttribute(mark);
        fireEvent.pointerUp(block, { clientX: 64, pointerId: 19 });
        expect(document.documentElement).not.toHaveAttribute(mark);

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 20 });
        expect(document.documentElement).toHaveAttribute(mark);
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(document.documentElement).not.toHaveAttribute(mark);
    });

    it.each([
        ['an auto-repeat Escape', { key: 'Escape', repeat: true }],
        ['Shift+Escape', { key: 'Escape', shiftKey: true }],
    ])('keeps the drag alive through %s and commits the previewed beat on release', (_name, keyInit) => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 21 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 21 });
        fireEvent.keyDown(window, keyInit);
        expect(block).toHaveStyle({ left: '96px' });
        expect(executeAppAction).not.toHaveBeenCalled();
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 21 });

        expect(executeAppAction).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });
    });

    it('starts capture before an unmount and never commits the abandoned drag', () => {
        const view = renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 11 });
        expect(block.setPointerCapture).toHaveBeenCalledWith(11);
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 11 });
        expect(block).toHaveStyle({ left: '96px' });
        view.unmount();

        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('ignores a secondary-button drag without capture, preview, or dispatch', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 2, clientX: 64, pointerId: 16 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 16 });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 16 });

        expect(block.setPointerCapture).not.toHaveBeenCalled();
        expect(block).toHaveStyle({ left: '64px' });
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('rejects a second pointer without losing the original drag', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 13 });
        fireEvent.pointerDown(block, { button: 0, clientX: 80, pointerId: 14 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 13 });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 13 });

        expect(block.setPointerCapture).toHaveBeenCalledTimes(1);
        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });
    });

    it('clears a drag when pointer-up finds another action pending', () => {
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 15 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 15 });
        fireEvent.keyDown(block, { key: 'ArrowRight' });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 15 });

        expect(block).toHaveStyle({ left: '64px' });
        expect(executeAppAction).toHaveBeenCalledTimes(1);
    });

    it('shows pending then rolls back preview with an alert when drag dispatch rejects', async () => {
        let rejectAction: (reason: unknown) => void = () => {};
        executeAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectAction = reject;
                })
        );
        renderChordLane();
        const block = getChordBlock();
        const status = screen.getByRole('status');
        const alert = screen.getByRole('alert');
        expect(status).toBeEmptyDOMElement();
        expect(alert).toBeEmptyDOMElement();
        expect(status).toHaveAttribute('aria-atomic', 'true');
        expect(alert).toHaveAttribute('aria-atomic', 'true');

        fireEvent.pointerDown(block, { button: 0, clientX: 64, pointerId: 12 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 12 });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 12 });
        expect(status).toHaveTextContent('Applying chord change');

        rejectAction(new Error('move failed'));
        await waitFor(() => expect(alert).toHaveTextContent('Chord change failed'));
        expect(block).toHaveStyle({ left: '64px' });
    });

    it('treats a committed action error as applied and closes the add popover', async () => {
        executeAppAction.mockRejectedValueOnce(
            createAppActionCommittedError({ actionType: 'addChordEvent', cause: new Error('history failed') })
        );
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        chooseOption('menuitem', 'Add Chord');
        fireEvent.click(screen.getByRole('button', { name: 'C' }));

        const alert = screen.getByRole('alert');
        await waitFor(() => expect(alert).toHaveTextContent(/applied/i));
        expect(alert).not.toHaveTextContent(/try again/i);
        expect(screen.queryByRole('button', { name: 'C' })).not.toBeInTheDocument();
    });

    it('gates a newer menu while an older menu action is pending', async () => {
        let resolveAction: () => void = () => {};
        executeAppAction.mockImplementationOnce(() => new Promise<void>((resolve) => (resolveAction = resolve)));
        renderChordLane();
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        fireEvent.click(screen.getByText('min7'));
        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });

        expect(screen.queryByText('Beat 12')).not.toBeInTheDocument();
        resolveAction();
        await waitFor(() => expect(screen.queryByText('Delete Chord')).not.toBeInTheDocument());
    });

    it('quiets pending chord choices and marks only the chosen values', () => {
        renderChordLane();
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        fireEvent.click(screen.getByText('min7'));

        for (const name of ['Quality', 'Root']) {
            const options = within(screen.getByRole('group', { name })).getAllByRole('menuitemradio');
            const chosen = options.filter((option) => option.getAttribute('aria-checked') === 'true');
            const chosenWithQuietClass = chosen.filter((option) => option.classList.contains('daw-quiet-chosen'));
            const unchosenWithQuietClass = options
                .filter((option) => option.getAttribute('aria-checked') !== 'true')
                .filter((option) => option.classList.contains('daw-quiet-chosen'));

            expect(options.length).toBeGreaterThan(0);
            expect(chosen).toHaveLength(1);
            expect(chosenWithQuietClass).toHaveLength(1);
            expect(unchosenWithQuietClass).toHaveLength(0);
            for (const option of options) {
                expect(option).toBeDisabled();
                expect(option).toHaveClass('daw-key-quiet', 'disabled:opacity-100');
                expect(option).not.toHaveClass('disabled:opacity-50');
            }
        }
    });

    it.each([
        [true, 'text-text-primary', 'text-text-secondary'],
        [false, 'text-text-secondary', 'text-text-primary'],
    ])('writes the track rows quietly and Harmonic following when %s in %s', (enabled, tone, otherTone) => {
        mockChordState = { enabled, events: [] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });

        const following = screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' });
        expect(following).toHaveClass(tone);
        expect(following).not.toHaveClass(otherTone);
        expect(screen.getByRole('menuitem', { name: 'Add C' })).toHaveClass(
            'text-text-secondary',
            'focus-visible:text-text-primary'
        );
    });

    it('keeps the Delete Chord row destructive', () => {
        mockChordState = { enabled: false, events: [oneEvent] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });

        const remove = screen.getByRole('menuitem', { name: 'Delete Chord' });
        expect(remove).toHaveClass('text-destructive');
        expect(remove).not.toHaveClass('text-text-secondary', 'focus-visible:text-text-primary');
    });

    it('keeps a chosen Harmonic following quiet while pending and an unchosen disabled entry unavailable', () => {
        mockChordState = { enabled: true, events: [] };
        chordTrackStore.set({ enabled: true, events: [] });
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add C' }));

        const following = screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' });
        expect(following).toHaveAttribute('aria-checked', 'true');
        expect(following).toBeDisabled();
        expect(following).toHaveClass('daw-key-quiet', 'daw-quiet-chosen');
        expect(following.className).not.toMatch(/disabled:opacity-50/u);

        const clear = screen.getByRole('menuitem', { name: 'Clear All Chords' });
        expect(clear).toBeDisabled();
        expect(clear).toHaveClass('disabled:text-label-unavailable', 'disabled:opacity-100');
        expect(clear).not.toHaveClass('daw-key-quiet', 'daw-quiet-chosen');
    });

    it('implements APG menu navigation, dismissal, and opener focus restoration', () => {
        renderChordLane();
        const block = getChordBlock();
        block.focus();
        expect(block).toHaveAttribute('aria-haspopup', 'menu');
        expect(block).toHaveAttribute('aria-expanded', 'false');

        fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
        const menu = screen.getByRole('menu', { name: 'Chord actions for C' });
        expect(block).toHaveAttribute('aria-expanded', 'true');
        expect(within(menu).getByRole('menuitemradio', { name: 'major' })).toHaveFocus();
        fireEvent.keyDown(menu, { key: 'ArrowDown' });
        expect(within(menu).getByRole('menuitemradio', { name: 'minor' })).toHaveFocus();
        fireEvent.keyDown(menu, { key: 'End' });
        expect(within(menu).getByRole('menuitem', { name: 'Delete Chord' })).toHaveFocus();
        fireEvent.keyDown(menu, { key: 'Home' });
        expect(within(menu).getByRole('menuitemradio', { name: 'major' })).toHaveFocus();
        fireEvent.keyDown(menu, { key: 'Escape' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(block).toHaveFocus();
    });

    it('keeps menu items out of the tab sequence and traverses the page in either direction', () => {
        mockChordState = { enabled: false, events: [oneEvent] };
        render(
            <div>
                <button type="button">Before lane</button>
                <ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />
                <button type="button">After lane</button>
            </div>
        );
        const block = getChordBlock();

        block.focus();
        fireEvent.keyDown(block, { key: 'Enter' });
        let menu = screen.getByRole('menu');
        expect(menu.querySelectorAll('[role^="menuitem"][tabindex="-1"]')).toHaveLength(
            menu.querySelectorAll('[role^="menuitem"]').length
        );
        fireEvent.keyDown(menu, { key: 'Tab' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'After lane' })).toHaveFocus();

        block.focus();
        fireEvent.keyDown(block, { key: 'Enter' });
        menu = screen.getByRole('menu');
        fireEvent.keyDown(menu, { key: 'Tab', shiftKey: true });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(getOptionsKey()).toHaveFocus();
    });

    it('contains chord opener and menu keys before global shortcuts observe them', () => {
        const globalShortcutEffect = vi.fn();
        window.addEventListener('keydown', globalShortcutEffect);
        renderChordLane();
        const block = getChordBlock();

        block.focus();
        fireEvent.keyDown(block, { key: 'Enter' });
        let menu = screen.getByRole('menu');
        fireEvent.keyDown(menu, { key: 'Home' });
        fireEvent.keyDown(menu, { key: 'End' });
        fireEvent.keyDown(document.activeElement!, { key: ' ' });
        fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
        fireEvent.keyDown(menu, { key: 'Tab' });

        block.focus();
        fireEvent.keyDown(block, { key: ' ' });
        menu = screen.getByRole('menu');
        fireEvent.keyDown(menu, { key: 'Escape' });
        window.removeEventListener('keydown', globalShortcutEffect);

        expect(globalShortcutEffect).not.toHaveBeenCalled();
    });

    it('contains handled chord keys while a chord change is pending and resumes once it settles', async () => {
        let resolveAction: () => void = () => {};
        executeAppAction.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveAction = resolve;
                })
        );
        const globalShortcutEffect = vi.fn();
        window.addEventListener('keydown', globalShortcutEffect);

        try {
            renderChordLane();
            const block = getChordBlock();
            block.focus();

            fireEvent.keyDown(block, { key: 'ArrowRight' });
            expect(executeAppAction).toHaveBeenCalledTimes(1);

            const handledKeys: Array<KeyboardEventInit> = [
                { key: 'ArrowLeft' },
                { key: 'ArrowRight' },
                { key: 'Delete' },
                { key: 'Backspace' },
                { key: 'Enter' },
                { key: ' ' },
                { key: 'ContextMenu' },
                { key: 'F10', shiftKey: true },
            ];
            for (const keyInit of handledKeys) {
                globalShortcutEffect.mockClear();
                const notCancelled = fireEvent.keyDown(block, keyInit);
                expect(notCancelled).toBe(false);
                expect(globalShortcutEffect).not.toHaveBeenCalled();
                expect(executeAppAction).toHaveBeenCalledTimes(1);
                expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            }

            const unrelatedKeys: Array<KeyboardEventInit> = [
                { key: 'Tab' },
                { key: 'Escape' },
                { key: 'F10' },
                { key: 'a' },
            ];
            for (const keyInit of unrelatedKeys) {
                globalShortcutEffect.mockClear();
                const notCancelled = fireEvent.keyDown(block, keyInit);
                expect(notCancelled).toBe(true);
                expect(globalShortcutEffect).toHaveBeenCalledTimes(1);
            }

            act(() => {
                resolveAction();
            });
            await waitFor(() =>
                expect(screen.getByRole('region', { name: 'Chord track' })).toHaveAttribute('aria-busy', 'false')
            );

            fireEvent.keyDown(block, { key: 'Enter' });
            const menu = screen.getByRole('menu');
            expect(menu).toBeInTheDocument();

            fireEvent.keyDown(menu, { key: 'Escape' });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(block).toHaveFocus();

            fireEvent.keyDown(block, { key: 'Delete' });
            expectAction({ type: 'removeChordEvent', payload: { eventId: 'c1' } });
        } finally {
            window.removeEventListener('keydown', globalShortcutEffect);
        }
    });

    it('contains a second Delete and ArrowLeft at beat 0 while a removal is pending', () => {
        executeAppAction.mockImplementationOnce(() => new Promise<void>(() => {}));
        const globalShortcutEffect = vi.fn();
        window.addEventListener('keydown', globalShortcutEffect);

        try {
            mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 0 }] };
            configureAutomergeStoragePort(null);
            chordTrackStore.set({ enabled: false, events: [{ ...oneEvent, beat: 0 }] });
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const block = screen.getByRole('button', { name: 'C chord at beat 0' });
            block.focus();

            fireEvent.keyDown(block, { key: 'Delete' });
            expect(executeAppAction).toHaveBeenCalledTimes(1);

            for (const keyInit of [{ key: 'Delete' }, { key: 'ArrowLeft' }]) {
                globalShortcutEffect.mockClear();
                const notCancelled = fireEvent.keyDown(block, keyInit);
                expect(notCancelled).toBe(false);
                expect(globalShortcutEffect).not.toHaveBeenCalled();
                expect(executeAppAction).toHaveBeenCalledTimes(1);
            }
        } finally {
            window.removeEventListener('keydown', globalShortcutEffect);
        }
    });

    it('takes no focus to a chord right-clicked on its label when Escape closes the menu', () => {
        renderChordLane();
        const block = getChordBlock();
        const label = within(block).getByText('C');

        fireEvent.contextMenu(label, { clientX: 64, clientY: 10 });
        const menu = screen.getByRole('menu');
        expect(within(menu).getByRole('menuitemradio', { name: 'major' })).toHaveFocus();
        fireEvent.keyDown(menu, { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.body).toHaveFocus();
    });

    it('owns fallback focus for body-active empty-space Tab dismissal', () => {
        render(
            <div>
                <button type="button">Before lane</button>
                <ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />
                <button type="button">After lane</button>
            </div>
        );
        const region = screen.getByRole('region', { name: 'Chord track' });
        const optionsKey = getOptionsKey();

        expect(document.activeElement).toBe(document.body);
        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
        expect(screen.getByRole('button', { name: 'After lane' })).toHaveFocus();

        screen.getByRole('button', { name: 'After lane' }).blur();
        expect(document.activeElement).toBe(document.body);
        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab', shiftKey: true });
        expect(screen.getByRole('button', { name: 'Before lane' })).toHaveFocus();

        optionsKey.focus();
        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        expect(optionsKey).toHaveFocus();

        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' });
        expect(screen.getByRole('button', { name: 'After lane' })).toHaveFocus();

        optionsKey.focus();
        fireEvent.contextMenu(region, { clientX: 200, clientY: 10 });
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab', shiftKey: true });
        expect(screen.getByRole('button', { name: 'Before lane' })).toHaveFocus();
    });

    it('labels root and quality as checked radio groups', () => {
        renderChordLane();
        fireEvent.contextMenu(screen.getByRole('region', { name: 'Chord track' }), { clientX: 64, clientY: 10 });

        const quality = screen.getByRole('group', { name: 'Quality' });
        expect(within(quality).getByRole('menuitemradio', { name: 'major' })).toHaveAttribute('aria-checked', 'true');
        expect(within(quality).getByRole('menuitemradio', { name: 'minor' })).toHaveAttribute('aria-checked', 'false');
        const root = screen.getByRole('group', { name: 'Root' });
        expect(within(root).getByRole('menuitemradio', { name: 'C' })).toHaveAttribute('aria-checked', 'true');
        const groupLine = KEY_GROUP_LINE_CLASS_NAME.split(' ');
        expect(quality).toHaveClass(...groupLine, 'grid', 'grid-cols-4');
        expect(root).toHaveClass(...groupLine, 'grid', 'grid-cols-6');
    });

    it('lays the chosen quality and root flat and fills an idle one only under the pointer', () => {
        renderChordLane();
        fireEvent.contextMenu(screen.getByRole('region', { name: 'Chord track' }), { clientX: 64, clientY: 10 });
        const quality = within(screen.getByRole('group', { name: 'Quality' }));
        const root = within(screen.getByRole('group', { name: 'Root' }));
        const chosenClasses = PICK_ONE_ROW_CLASS_NAMES.selected.split(' ');
        const idleClasses = [...PICK_ONE_ROW_CLASS_NAMES.idle.split(' '), ...CHOICE_HOVER_CLASS_NAME.split(' ')];
        const hoverClasses = CHOICE_HOVER_CLASS_NAME.split(' ');

        const chosen = [
            quality.getByRole('menuitemradio', { name: 'major' }),
            root.getByRole('menuitemradio', { name: 'C' }),
        ];
        const idle = [
            quality.getByRole('menuitemradio', { name: 'minor' }),
            root.getByRole('menuitemradio', { name: 'D' }),
        ];

        for (const option of chosen) {
            expect(option).toHaveClass(...chosenClasses);
            for (const hoverClass of hoverClasses) {
                expect(option).not.toHaveClass(hoverClass);
            }
        }
        for (const option of idle) {
            expect(option).toHaveClass(...idleClasses);
            expect(option).not.toHaveClass('bg-choice-fill');
        }
    });

    it.each(['9', 'min9'] as const)('checks a persisted %s quality outside the quick-add shortlist', (quality) => {
        mockChordState = { enabled: false, events: [{ ...oneEvent, quality }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        fireEvent.contextMenu(screen.getByRole('region', { name: 'Chord track' }), { clientX: 64, clientY: 10 });

        const qualityGroup = screen.getByRole('group', { name: 'Quality' });
        expect(within(qualityGroup).getByRole('menuitemradio', { name: quality })).toHaveAttribute(
            'aria-checked',
            'true'
        );
    });

    describe('a chord name at each zoom', () => {
        beforeEach(() => {
            // A family of its own, so no width another case measured stands in for these.
            document.documentElement.style.setProperty('--font-sans', 'six-px-a-character');
            const context = document.createElement('canvas').getContext('2d')!;
            vi.spyOn(context, 'measureText').mockImplementation(
                (text: string) => ({ width: text.length * 6 }) as TextMetrics
            );
        });

        afterEach(() => {
            document.documentElement.style.removeProperty('--font-sans');
            vi.restoreAllMocks();
        });

        it('renders contiguous chords at their beat positions without overlap at song zoom', () => {
            mockChordState = {
                enabled: false,
                events: [
                    { id: 'c1', beat: 0, duration: 4, root: 0, quality: 'major' },
                    { id: 'c2', beat: 4, duration: 4, root: 7, quality: 'major' },
                    { id: 'c3', beat: 8, duration: 4, root: 9, quality: 'major' },
                ],
            };
            render(<ChordTrackLane pixelsPerBeat={2} scrollX={0} viewportWidth={1000} />);

            const blockC = screen.getByRole('button', { name: 'C chord at beat 0' });
            const blockG = screen.getByRole('button', { name: 'G chord at beat 4' });
            const blockA = screen.getByRole('button', { name: 'A chord at beat 8' });

            // Each chip is 8px of chord less the pixel that parts it from the next.
            expect(blockC).toHaveStyle({ left: '0px', width: '7px' });
            expect(blockG).toHaveStyle({ left: '8px', width: '7px' });
            expect(blockA).toHaveStyle({ left: '16px', width: '7px' });

            expect(blockC).toHaveTextContent(/^$/);
            expect(blockG).toHaveTextContent(/^$/);
            expect(blockA).toHaveTextContent(/^$/);

            expect(blockC).toHaveAttribute('title', 'C — 4 beats');
            expect(blockG).toHaveAttribute('title', 'G — 4 beats');
            expect(blockA).toHaveAttribute('title', 'A — 4 beats');
        });

        it.each([
            { pixelsPerBeat: 16, width: '63px' },
            { pixelsPerBeat: 5, width: '19px' },
        ])('shows a chord’s name on its chip at $pixelsPerBeat px a beat', ({ pixelsPerBeat, width }) => {
            mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 0 }] };
            render(<ChordTrackLane pixelsPerBeat={pixelsPerBeat} scrollX={0} viewportWidth={1000} />);

            const chip = screen.getByRole('button', { name: 'C chord at beat 0' });

            expect(chip).toHaveStyle({ width });
            expect(chip).toHaveTextContent(/^C$/);
        });

        it('gives the dragged chip its full width for its name past a later chord’s start', () => {
            const events = [
                { id: 'c1', beat: 4, duration: 4, root: 6, quality: 'dim' },
                { id: 'c2', beat: 11, duration: 4, root: 7, quality: 'major' },
            ];
            mockChordState = { enabled: false, events };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const chip = screen.getByRole('button', { name: 'F#dim chord at beat 4' });
            Object.defineProperties(chip, {
                setPointerCapture: { configurable: true, value: vi.fn() },
                releasePointerCapture: { configurable: true, value: vi.fn() },
            });

            fireEvent.pointerDown(chip, { button: 0, clientX: 64, pointerId: 51 });
            fireEvent.pointerMove(chip, { clientX: 160, pointerId: 51 });

            // At beat 10 the chord at beat 11 starts one beat, 15px, into the dragged chip.
            expect(chip).toHaveStyle({ left: '160px' });
            expect(chip).toHaveTextContent(/^F#dim$/);
        });
    });

    it('draws the dragged chip above the other chips, and only while it is dragged', () => {
        mockChordState = { enabled: false, events: [oneEvent, { ...oneEvent, id: 'c2', beat: 8, root: 7 }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const dragged = getChordBlock();
        const later = screen.getByRole('button', { name: 'G chord at beat 8' });

        fireEvent.pointerDown(dragged, { button: 0, clientX: 64, pointerId: 52 });
        fireEvent.pointerMove(dragged, { clientX: 160, pointerId: 52 });

        expect(dragged).toHaveClass('z-10');
        expect(later).not.toHaveClass('z-10');
        // The chips' own stacking context keeps that order from reaching what stands around the lane.
        expect(dragged.parentElement).toHaveClass('isolate');

        fireEvent.keyDown(window, { key: 'Escape' });

        expect(dragged).toHaveStyle({ left: '64px' });
        expect(dragged).not.toHaveClass('z-10');
    });

    it('keeps an ultra-narrow chip one pixel wide, with its focus ring inset', () => {
        mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 0, duration: 1 }] };
        const { rerender } = render(<ChordTrackLane pixelsPerBeat={0.4} scrollX={0} viewportWidth={1000} />);

        const chip = screen.getByRole('button', { name: 'C chord at beat 0' });
        expect(chip).toHaveStyle({ width: '1px' });
        expect(chip).toHaveClass('focus-visible:ring-inset');
        expect(chip).toHaveTextContent(/^$/);

        mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 0 }] };
        rerender(<ChordTrackLane pixelsPerBeat={2} scrollX={0} viewportWidth={1000} />);

        const songZoomChip = screen.getByRole('button', { name: 'C chord at beat 0' });
        expect(songZoomChip).toHaveStyle({ width: '7px' });
        expect(songZoomChip).toHaveClass('focus-visible:ring-inset');
    });

    it('aligns scrolled chord chips with the ruler at song zoom', () => {
        mockChordState = { enabled: false, events: [{ ...oneEvent, root: 7 }] };
        render(<ChordTrackLane pixelsPerBeat={2} scrollX={8} viewportWidth={1000} />);

        expect(screen.getByRole('button', { name: 'G chord at beat 4' })).toHaveStyle({ left: '0px', width: '7px' });
    });

    it('draws no width for a non-positive or non-finite duration, and at least a pixel for any other', () => {
        expect(resolveChordBlockWidth(0, 16)).toBe(0);
        expect(resolveChordBlockWidth(-4, 16)).toBe(0);
        expect(resolveChordBlockWidth(Number.NaN, 16)).toBe(0);
        expect(resolveChordBlockWidth(Number.POSITIVE_INFINITY, 16)).toBe(0);
        expect(resolveChordBlockWidth(1, 0.4)).toBe(1);
        expect(resolveChordBlockWidth(4, 2)).toBe(7);
        expect(resolveChordBlockWidth(4, 16)).toBe(63);
    });

    it('takes a chord only on the pixels its chip is drawn on', () => {
        const narrow = [{ ...oneEvent, beat: 0, duration: 1 }];
        expect(findChordEventAtLocalX(narrow, 0.8, 0.4, 0)?.id).toBe('c1');
        expect(findChordEventAtLocalX(narrow, 1, 0.4, 0)).toBeUndefined();
        expect(findChordEventAtLocalX(narrow, 1.2, 0.4, 0)).toBeUndefined();

        // At 16px a beat the chips are drawn from 0 to 63 and from 64 to 127.
        const contiguous = [
            { ...oneEvent, beat: 0 },
            { ...oneEvent, id: 'c2', beat: 4 },
        ];
        expect(findChordEventAtLocalX(contiguous, 62.5, 16, 0)?.id).toBe('c1');
        expect(findChordEventAtLocalX(contiguous, 63.5, 16, 0)).toBeUndefined();
        expect(findChordEventAtLocalX(contiguous, 64, 16, 0)?.id).toBe('c2');

        expect(findChordEventAtLocalX([{ ...oneEvent, duration: 0 }], 64, 16, 0)).toBeUndefined();
    });

    it('opens no chord menu for a right-click on the options key', () => {
        renderChordLane();

        fireEvent.contextMenu(getOptionsKey(), { clientX: 100, clientY: 10 });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    describe('the picker from the options key', () => {
        /** The closing menu gives its focus back on a later task, which must not win. */
        const openPicker = async (): Promise<HTMLElement> => {
            renderChordLane();
            openOptions();
            const menuGivesFocusBack = new Promise((resolve) => {
                // The menu's focus scope says so itself, on the menu that is closing.
                screen.getByRole('menu').addEventListener('focusScope.autoFocusOnUnmount', resolve, { once: true });
            });
            fireEvent.click(screen.getByRole('menuitem', { name: 'Add Chord' }));
            await act(async () => {
                await menuGivesFocusBack;
            });
            return screen.getByRole('button', { name: 'C' });
        };

        it('takes the focus to its first chord', async () => {
            const firstChord = await openPicker();

            expect(firstChord).toHaveFocus();
        });

        it('closes on Escape without adding, and hands the focus back to the options key', async () => {
            const firstChord = await openPicker();

            fireEvent.keyDown(firstChord, { key: 'Escape' });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(executeAppAction).not.toHaveBeenCalled();
            expect(getOptionsKey()).toHaveFocus();
        });

        it('hands the focus back to the options key after a choice', async () => {
            executeAppAction.mockResolvedValue(undefined);
            const firstChord = await openPicker();

            await runAndSettle(() => fireEvent.click(firstChord));

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(getOptionsKey()).toHaveFocus();
        });

        /** A mouse press: unless the target refuses it, the focus leaves whatever held it. */
        const pressOn = (target: Element): void => {
            fireEvent.pointerDown(target, { pointerType: 'mouse', pointerId: 1, button: 0 });
            const isAllowed = fireEvent.mouseDown(target, { button: 0 });
            const focused = document.activeElement;
            if (isAllowed && focused instanceof HTMLElement) {
                act(() => focused.blur());
            }
            fireEvent.pointerUp(target, { pointerType: 'mouse', pointerId: 1, button: 0 });
            fireEvent.mouseUp(target, { button: 0 });
        };

        it.each([
            ['a chord', getChordBlock],
            ['the empty lane', () => screen.getByRole('region', { name: 'Chord track' })],
        ])('leaves the focus to an outside press on %s, so Space is the transport again', async (_name, target) => {
            await openPicker();

            pressOn(target());

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(document.body).toHaveFocus();
        });

        it('leaves the focus to an outside press after a choice the project refused', async () => {
            executeAppAction.mockRejectedValue(new Error('refused'));
            const firstChord = await openPicker();
            await runAndSettle(() => fireEvent.click(firstChord));

            pressOn(getChordBlock());

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(document.body).toHaveFocus();
        });

        it.each(['Enter', ' '])('keeps "%s" on a chord from the shortcuts', async (key) => {
            const firstChord = await openPicker();
            const shortcut = vi.fn();
            window.addEventListener('keydown', shortcut);

            fireEvent.keyDown(firstChord, { key });

            expect(shortcut).not.toHaveBeenCalled();
            window.removeEventListener('keydown', shortcut);
        });
    });

    it('opens the menu of the chord drawn on top where two overlap', () => {
        mockChordState = {
            enabled: false,
            events: [oneEvent, { id: 'c2', beat: 6, duration: 4, root: 2, quality: 'major' }],
        };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        // Beat 7, which both cover.
        fireEvent.contextMenu(region, { clientX: 112, clientY: 10 });

        expect(screen.getByRole('menu', { name: 'Chord actions for D' })).toBeInTheDocument();
        // The later chip in the document is the one painted over the other.
        const chips = screen.getAllByRole('button', { name: /chord at beat/ });
        expect(chips.map((chip) => chip.getAttribute('aria-label'))).toEqual([
            'C chord at beat 4',
            'D chord at beat 6',
        ]);
    });

    it('moves and announces nothing for ArrowLeft on a chord at beat 0', async () => {
        executeAppAction.mockResolvedValue(undefined);
        mockChordState = { enabled: false, events: [{ ...oneEvent, beat: 0 }] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

        await runAndSettle(() =>
            fireEvent.keyDown(screen.getByRole('button', { name: 'C chord at beat 0' }), { key: 'ArrowLeft' })
        );

        expect(executeAppAction).not.toHaveBeenCalled();
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('clips the lane without making it a scroll container, so that focus cannot slide its chords', () => {
        renderChordLane();

        const lane = screen.getByRole('region', { name: 'Chord track' });
        expect(lane).toHaveClass('overflow-clip');
        expect(lane).not.toHaveClass('overflow-hidden');
    });

    it('announces the destination beat after a successful keyboard move', async () => {
        executeAppAction.mockResolvedValueOnce(undefined);
        renderChordLane();
        const block = getChordBlock();
        const status = screen.getByRole('status');
        const alert = screen.getByRole('alert');
        expect(status).toBeEmptyDOMElement();
        expect(alert).toBeEmptyDOMElement();
        block.focus();

        await runAndSettle(() => fireEvent.keyDown(block, { key: 'ArrowRight' }));

        expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 4.25 } });
        expect(status).toHaveTextContent('Moved C chord to beat 4.25');
        expect(alert).toBeEmptyDOMElement();
        expect(block).toHaveFocus();
    });

    it('shows only the committed-error alert after a keyboard move', async () => {
        executeAppAction.mockRejectedValueOnce(
            createAppActionCommittedError({ actionType: 'moveChordEvent', cause: new Error('history failed') })
        );
        renderChordLane();
        const block = getChordBlock();
        const status = screen.getByRole('status');
        const alert = screen.getByRole('alert');

        await runAndSettle(() => fireEvent.keyDown(block, { key: 'ArrowRight' }));

        await waitFor(() => expect(alert).toHaveTextContent(/applied/i));
        expect(status).toBeEmptyDOMElement();
    });

    it('shows only the committed-error alert and restores focus after keyboard delete', async () => {
        executeAppAction.mockRejectedValueOnce(
            createAppActionCommittedError({ actionType: 'removeChordEvent', cause: new Error('history failed') })
        );
        const view = renderChordLane();
        const block = getChordBlock();
        const status = screen.getByRole('status');
        const alert = screen.getByRole('alert');

        await runAndSettle(() => fireEvent.keyDown(block, { key: 'Delete' }));
        mockChordState = { enabled: false, events: [] };
        view.rerender(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

        await waitFor(() => expect(alert).toHaveTextContent(/applied/i));
        expect(status).toBeEmptyDOMElement();
        expect(getOptionsKey()).toHaveFocus();
    });

    it('restores focus and announces a keyboard deletion after rerender', async () => {
        mockCommittedActionOnce();
        const view = renderChordLane();
        const block = getChordBlock();
        block.focus();

        await runAndSettle(() => fireEvent.keyDown(block, { key: 'Delete' }));
        mockChordState = { enabled: false, events: [] };
        view.rerender(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

        expect(getOptionsKey()).toHaveFocus();
        expect(screen.getByRole('status')).toHaveTextContent('Removed C chord at beat 4');
    });

    it('announces no removal and passes no removal text on keyboard Delete when executeAppAction is a no-op', async () => {
        const onRowGone = vi.fn(() => screen.getByRole('button', { name: 'Beat ruler' }).focus());
        executeAppAction.mockImplementationOnce(async () => {
            chordTrackStore.set({ enabled: false, events: [] });
        });
        mockChordState = { enabled: false, events: [oneEvent] };
        configureAutomergeStoragePort(null);
        chordTrackStore.set({ enabled: false, events: [oneEvent] });
        const lane = () => (
            <>
                <button type="button">Beat ruler</button>
                <ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} onRowGone={onRowGone} />
            </>
        );
        const view = render(lane());
        const block = getChordBlock();
        block.focus();

        await runAndSettle(() => fireEvent.keyDown(block, { key: 'Delete' }));
        mockChordState = { enabled: false, events: [] };
        view.rerender(lane());

        expect(onRowGone).toHaveBeenCalledWith(true, undefined);
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
        expect(screen.getByRole('button', { name: 'Beat ruler' })).toHaveFocus();
    });

    it('announces no removal, closes the menu, and passes no removal text on menu Delete Chord when executeAppAction is a no-op', async () => {
        const onRowGone = vi.fn();
        executeAppAction.mockImplementationOnce(async () => {
            chordTrackStore.set({ enabled: false, events: [] });
        });
        mockChordState = { enabled: false, events: [oneEvent] };
        configureAutomergeStoragePort(null);
        chordTrackStore.set({ enabled: false, events: [oneEvent] });
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} onRowGone={onRowGone} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        await runAndSettle(() => fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' })));

        expect(onRowGone).toHaveBeenCalledWith(false, undefined);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('clamps the context menu inside the viewport near the right and bottom edges', () => {
        vi.stubGlobal('innerWidth', 800);
        vi.stubGlobal('innerHeight', 400);
        try {
            renderChordLane();
            const region = screen.getByRole('region', { name: 'Chord track' });
            region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

            fireEvent.contextMenu(region, { clientX: 790, clientY: 380 });
            const menu = screen.getByRole('menu', { name: 'Add chord' });

            expect(menu.parentElement).toBe(document.body);
            expect(region).not.toContainElement(menu);
            expect(menu.style.left).toBe('600px');
            expect(menu.style.top).toBe('');
            expect(menu.style.bottom).toBe('20px');
            expect(menu.style.maxHeight).toBe('calc(-28px + 100vh)');
            expect(menu.style.overflowY).toBe('auto');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('closes an open context menu on an outside click', () => {
        mockChordState = { enabled: false, events: [oneEvent] };
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        const region = screen.getByRole('region', { name: 'Chord track' });
        region.getBoundingClientRect = vi.fn(() => ({ left: 0, top: 0, width: 1000, height: 26 }) as DOMRect);

        fireEvent.contextMenu(region, { clientX: 100, clientY: 10 });
        expect(screen.getByText('Delete Chord')).toBeInTheDocument();

        fireEvent.mouseDown(document.body);
        expect(screen.queryByText('Delete Chord')).not.toBeInTheDocument();
    });

    it('closes the add-chord popover on an outside click', () => {
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        chooseOption('menuitem', 'Add Chord');
        expect(screen.getByRole('button', { name: 'C' })).toBeInTheDocument();

        fireEvent.mouseDown(document.body);
        expect(screen.queryByRole('button', { name: 'C' })).not.toBeInTheDocument();
    });

    // The global shortcut layer gates Delete / Backspace on
    // closest('[role="menu"]') (#3618): without a menu-role ancestor a Delete
    // from inside the open popover deletes the arrangement clips behind it.
    it('chord picker options sit inside a [role="menu"] surface', () => {
        render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
        chooseOption('menuitem', 'Add Chord');

        expect(screen.getByRole('button', { name: 'C' }).closest('[role="menu"]')).not.toBeNull();
    });

    it('cancels a mouse drag on a secondary press and suppresses its delayed menu only', () => {
        renderChordLane();
        const block = getChordBlock();
        const lane = screen.getByRole('region', { name: 'Chord track' });

        fireEvent.pointerDown(block, { pointerType: 'mouse', button: 0, buttons: 1, clientX: 64, pointerId: 7 });
        fireEvent.pointerMove(block, { pointerType: 'mouse', buttons: 1, clientX: 96, pointerId: 7 });
        expect(fireEvent.mouseDown(block, { button: 2, buttons: 3, clientX: 96 })).toBe(false);
        fireEvent.keyDown(window, { key: 'Shift' });
        fireEvent.pointerUp(block, { pointerType: 'mouse', button: 2, buttons: 0, clientX: 96, pointerId: 7 });
        fireEvent.contextMenu(block, { button: 2, clientX: 96 });

        expect(executeAppAction).not.toHaveBeenCalled();
        expect(block).toHaveStyle({ left: '64px' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        fireEvent.pointerDown(lane, { pointerType: 'mouse', button: 2, buttons: 2, pointerId: 7 });
        fireEvent.contextMenu(lane, { button: 2, clientX: 500 });
        expect(screen.getByRole('menu', { name: 'Add chord' })).toBeInTheDocument();
    });

    it.each([true, false])('announces a committed-error last-row removal (keyboard: %s)', async (byKey) => {
        const onRemovedByKey = vi.fn(() => screen.getByRole('button', { name: 'Beat ruler' }).focus());
        mockChordState = { enabled: false, events: [oneEvent] };
        configureAutomergeStoragePort(null);
        chordTrackStore.set({ enabled: false, events: [oneEvent] });
        executeAppAction.mockImplementationOnce(async () => {
            chordTrackStore.set({ enabled: false, events: [] });
            throw createAppActionCommittedError({ actionType: 'removeChordEvent', cause: new Error('history failed') });
        });
        const row = (hasChords: boolean) => (
            <>
                <button type="button">Beat ruler</button>
                <ChordTrackRow
                    hasChords={hasChords}
                    pixelsPerBeat={16}
                    scrollX={0}
                    viewportWidth={1000}
                    onRemovedByKey={onRemovedByKey}
                />
            </>
        );
        const view = render(row(true));
        const block = getChordBlock();
        if (byKey) {
            act(() => block.focus());
            await runAndSettle(() => fireEvent.keyDown(block, { key: 'Delete' }));
        } else {
            fireEvent.contextMenu(block, { clientX: 70, clientY: 10 });
            await runAndSettle(() => fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' })));
        }
        mockChordState = { enabled: false, events: [] };
        view.rerender(row(false));

        expect(screen.queryByRole('region', { name: 'Chord track' })).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Removed C chord at beat 4.');
        expect(onRemovedByKey).toHaveBeenCalledTimes(byKey ? 1 : 0);
        expect(byKey ? screen.getByRole('button', { name: 'Beat ruler' }) : document.body).toHaveFocus();
    });

    it('leaves the row announcement empty when a remote removal makes the action a no-op', async () => {
        const onRemovedByKey = vi.fn(() => screen.getByRole('button', { name: 'Beat ruler' }).focus());
        mockChordState = { enabled: false, events: [oneEvent] };
        configureAutomergeStoragePort(null);
        chordTrackStore.set({ enabled: false, events: [oneEvent] });
        executeAppAction.mockImplementationOnce(async () => {
            chordTrackStore.set({ enabled: false, events: [] });
        });
        const row = (hasChords: boolean) => (
            <>
                <button type="button">Beat ruler</button>
                <ChordTrackRow
                    hasChords={hasChords}
                    pixelsPerBeat={16}
                    scrollX={0}
                    viewportWidth={1000}
                    onRemovedByKey={onRemovedByKey}
                />
            </>
        );
        const view = render(row(true));
        const block = getChordBlock();
        act(() => block.focus());
        await runAndSettle(() => fireEvent.keyDown(block, { key: 'Delete' }));
        mockChordState = { enabled: false, events: [] };
        view.rerender(row(false));

        expect(screen.queryByRole('region', { name: 'Chord track' })).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent(/^$/);
        expect(onRemovedByKey).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Beat ruler' })).toHaveFocus();
    });

    it('clears a cancelled drag menu suppression when the window blurs', () => {
        renderChordLane();
        const block = getChordBlock();
        const lane = screen.getByRole('region', { name: 'Chord track' });
        fireEvent.pointerDown(block, { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 7 });
        fireEvent.mouseDown(block, { button: 2, buttons: 3 });
        fireEvent.blur(window);
        fireEvent.contextMenu(lane, { button: 2, clientX: 500 });
        expect(screen.getByRole('menu', { name: 'Add chord' })).toBeInTheDocument();
    });

    it('opens the chord’s menu for a Ctrl-press on macOS without starting a drag', () => {
        vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
        renderChordLane();
        const block = getChordBlock();

        fireEvent.pointerDown(block, { button: 0, ctrlKey: true, clientX: 64, pointerId: 7 });
        fireEvent.contextMenu(block, { button: 0, ctrlKey: true, clientX: 70, clientY: 10 });
        fireEvent.pointerMove(block, { clientX: 96, pointerId: 7 });
        fireEvent.pointerUp(block, { clientX: 96, pointerId: 7 });

        expect(screen.getByRole('menu')).toHaveTextContent('Delete');
        expect(block).toHaveStyle({ left: '64px' });
        expect(block.setPointerCapture).not.toHaveBeenCalled();
        expect(executeAppAction).not.toHaveBeenCalled();
        vi.restoreAllMocks();
    });

    describe('long press for touch and pen', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const touch = { pointerType: 'touch', pointerId: 7, button: 0 };

        const holdFor = (ms: number): void => {
            act(() => {
                vi.advanceTimersByTime(ms);
            });
        };

        const pressChord = (): HTMLElement => {
            renderChordLane();
            const block = getChordBlock();
            fireEvent.pointerDown(block, { ...touch, clientX: 70, clientY: 10 });
            return block;
        };

        it('opens the chord’s menu after a held press that jitters 8px, without moving the chord', () => {
            const block = pressChord();

            fireEvent.pointerMove(block, { ...touch, clientX: 78, clientY: 10 });
            expect(block).toHaveStyle({ left: '72px' });
            holdFor(500);

            expect(screen.getByRole('menu')).toHaveTextContent('Delete');
            expect(block).toHaveAttribute('aria-expanded', 'true');
            expect(block).toHaveStyle({ left: '64px' });
            fireEvent.pointerMove(block, { ...touch, clientX: 140, clientY: 10 });
            fireEvent.pointerUp(block, { ...touch, clientX: 140, clientY: 10 });
            expect(block).toHaveStyle({ left: '64px' });
            expect(executeAppAction).not.toHaveBeenCalled();
        });

        it('is cancelled by a drag, which moves the chord as before', () => {
            const block = pressChord();

            fireEvent.pointerMove(block, { ...touch, clientX: 102, clientY: 10 });
            holdFor(500);
            fireEvent.pointerUp(block, { ...touch, clientX: 102, clientY: 10 });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });
        });

        it('keeps the menu open and alone through the events the browser emulates afterwards', () => {
            const block = pressChord();
            holdFor(500);
            fireEvent.pointerUp(block, { ...touch, clientX: 70, clientY: 10 });
            const menu = screen.getByRole('menu');

            fireEvent.mouseDown(block, { button: 0, clientX: 70 });
            fireEvent.mouseUp(block, { button: 0, clientX: 70 });
            fireEvent.contextMenu(block, { clientX: 90, clientY: 12 });

            expect(screen.getAllByRole('menu')).toEqual([menu]);
            expect(menu).toHaveStyle({ left: '70px' });
        });

        const renderTwoChords = (): { first: HTMLElement; second: HTMLElement } => {
            const events = [oneEvent, { id: 'c2', beat: 12, duration: 4, root: 7, quality: 'major' as const }];
            mockChordState = { enabled: false, events };
            configureAutomergeStoragePort(null);
            chordTrackStore.set({ enabled: false, events });
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const second = screen.getByRole('button', { name: 'G chord at beat 12' });
            return { first: getChordBlock(), second };
        };

        it('leaves the menu of the chord it opened after a held press inside that menu, over another chord', () => {
            const { first } = renderTwoChords();
            fireEvent.contextMenu(first, { clientX: 70, clientY: 10 });
            const item = screen.getByRole('menuitem', { name: 'Delete Chord' });

            fireEvent.pointerDown(item, { ...touch, clientX: 200, clientY: 10 });
            holdFor(500);

            expect(screen.getByRole('menu')).toHaveAccessibleName('Chord actions for C');
        });

        it.each([
            { where: 'another chord', secondTarget: (second: HTMLElement) => second },
            { where: 'the empty lane', secondTarget: () => screen.getByRole('region', { name: 'Chord track' }) },
        ])('leaves a drag running under a second finger held on $where', ({ secondTarget }) => {
            const { first, second } = renderTwoChords();
            fireEvent.pointerDown(first, { ...touch, clientX: 70, clientY: 10 });
            fireEvent.pointerMove(first, { ...touch, clientX: 102, clientY: 10 });

            fireEvent.pointerDown(secondTarget(second), { ...touch, pointerId: 8, clientX: 200, clientY: 10 });
            holdFor(500);

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            fireEvent.pointerUp(first, { ...touch, clientX: 102, clientY: 10 });
            expectAction({ type: 'moveChordEvent', payload: { eventId: 'c1', beat: 6 } });
        });

        it('cancels a touch drag past the long-press tolerance and opens no menu on contextmenu', () => {
            const block = pressChord();
            fireEvent.pointerMove(block, { ...touch, clientX: 102, clientY: 10 });
            expect(block).toHaveStyle({ left: '96px' });

            fireEvent.contextMenu(block, { clientX: 102, clientY: 10 });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(block).toHaveStyle({ left: '64px' });
            fireEvent.pointerUp(block, { ...touch, clientX: 102, clientY: 10 });
            expect(executeAppAction).not.toHaveBeenCalled();
        });

        it('opens one menu and drops the drag when the platform asks before the timer does', () => {
            const block = pressChord();
            fireEvent.pointerMove(block, { ...touch, clientX: 78, clientY: 10 });

            fireEvent.contextMenu(block, { clientX: 70, clientY: 10 });
            holdFor(500);
            fireEvent.pointerUp(block, { ...touch, clientX: 78, clientY: 10 });

            expect(screen.getAllByRole('menu')).toHaveLength(1);
            expect(block).toHaveStyle({ left: '64px' });
            expect(executeAppAction).not.toHaveBeenCalled();
        });

        it('takes no focus to the chord when the menu closes, as after a right-click', () => {
            const block = pressChord();
            holdFor(500);

            fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(block).not.toHaveFocus();
            expect(document.body).toHaveFocus();
        });

        it('opens the add menu at the pressed beat on the empty lane', () => {
            mockChordState = { enabled: false, events: [] };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const lane = screen.getByRole('region', { name: 'Chord track' });

            fireEvent.pointerDown(lane, { ...touch, clientX: 160, clientY: 10 });
            holdFor(500);
            fireEvent.click(
                within(screen.getByRole('menu', { name: 'Add chord' })).getByRole('menuitem', { name: 'Add C' })
            );

            expect(executeAppAction).toHaveBeenCalledWith(
                {
                    type: 'addChordEvent',
                    payload: { beat: 10, root: 0, quality: 'major', duration: 4 },
                },
                { onCommitted: expect.any(Function) }
            );
        });
    });

    describe('a chord name at the lane’s edges', () => {
        // A#maj7 is 36px and its short symbol A#M7 24px; at 16px a beat a 4-beat chip is 63px wide.
        const renderAt = (beat: number, { scrollX = 0, viewportWidth = 1000, duration = 4 } = {}) => {
            mockChordState = { enabled: false, events: [{ ...oneEvent, beat, duration, root: 10, quality: 'maj7' }] };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={scrollX} viewportWidth={viewportWidth} />);
            return screen.getByRole('button', { name: `A#maj7 chord at beat ${String(beat)}` });
        };

        const nameOf = (chip: HTMLElement): HTMLElement => {
            const name = chip.querySelector('span');
            if (!name) {
                throw new Error('Missing chord name');
            }
            return name;
        };

        beforeEach(() => {
            const context = document.createElement('canvas').getContext('2d')!;
            vi.spyOn(context, 'measureText').mockImplementation(
                (text: string) => ({ width: text.length * 6 }) as TextMetrics
            );
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        // The next chord's chip is drawn over the first from its start on.
        it.each([
            { nextBeat: 6, shown: 'A#M7', left: '-16px' },
            { nextBeat: 4.5, shown: '', left: '' },
        ])('fits a name before a chord that starts at beat $nextBeat', ({ nextBeat, shown, left }) => {
            const first = { ...oneEvent, root: 10, quality: 'maj7' as const };
            mockChordState = { enabled: false, events: [first, { ...first, id: 'c2', root: 0, beat: nextBeat }] };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

            const chip = screen.getByRole('button', { name: 'A#maj7 chord at beat 4' });

            expect(nameOf(chip).textContent).toBe(shown);
            expect(nameOf(chip).style.left).toBe(left);
            expect(chip).toHaveStyle({ width: '63px' });
        });

        it('leaves a name that is clear of the options key in the middle of its chip', () => {
            const chip = renderAt(4);

            expect(nameOf(chip)).toHaveTextContent('A#maj7');
            expect(nameOf(chip).style.left).toBe('');
        });

        it('moves a name out from under the options key', () => {
            // The chip runs from 928px; its centred name would end at 977.5px, past the 976px limit.
            const chip = renderAt(58);

            expect(nameOf(chip)).toHaveTextContent('A#maj7');
            expect(nameOf(chip).style.left).toBe('-3.5px');
            expect(chip).toHaveStyle({ left: '928px', width: '63px' });
        });

        it('shortens a name where only the short symbol is clear of the key', () => {
            const chip = renderAt(59);

            expect(nameOf(chip)).toHaveTextContent('A#M7');
            expect(nameOf(chip).style.left).toBe('-13.5px');
        });

        it('draws no name where no form has room', () => {
            const chip = renderAt(60);

            expect(nameOf(chip)).toHaveTextContent(/^$/);
        });

        it('moves a name into view on a chip scrolled past the left end', () => {
            // The chip runs from -60px to 67px; its centred name would start at -14.5px.
            const chip = renderAt(0, { scrollX: 60, duration: 8 });

            expect(nameOf(chip)).toHaveTextContent('A#maj7');
            expect(nameOf(chip).style.left).toBe('16.5px');
        });

        it('leaves the name centred while the lane is not measured', () => {
            const chip = renderAt(0, { scrollX: 60, duration: 8, viewportWidth: 0 });

            expect(nameOf(chip)).toHaveTextContent('A#maj7');
            expect(nameOf(chip).style.left).toBe('');
        });
    });

    describe('flat spelling in flat keys', () => {
        beforeEach(() => {
            mockProjectState = { keyRoot: 5, scaleName: 'minor' };
        });

        it('spells chord block labels, aria-labels, and titles with flats in F minor', () => {
            mockChordState = {
                enabled: false,
                events: [
                    { id: 'c1', beat: 0, duration: 4, root: 5, quality: 'min7' },
                    { id: 'c2', beat: 4, duration: 4, root: 1, quality: 'maj7' },
                    { id: 'c3', beat: 8, duration: 4, root: 8, quality: 'major' },
                    { id: 'c4', beat: 12, duration: 4, root: 3, quality: 'major' },
                ],
            };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

            expect(screen.getByRole('button', { name: 'Fm7 chord at beat 0' })).toHaveTextContent('Fm7');
            const dbChip = screen.getByRole('button', { name: 'D♭maj7 chord at beat 4' });
            expect(dbChip).toHaveTextContent('D♭maj7');
            expect(dbChip).toHaveAttribute('title', 'D♭maj7 — 4 beats');
            const abChip = screen.getByRole('button', { name: 'A♭ chord at beat 8' });
            expect(abChip).toHaveTextContent('A♭');
            expect(abChip).toHaveAttribute('title', 'A♭ — 4 beats');
            const ebChip = screen.getByRole('button', { name: 'E♭ chord at beat 12' });
            expect(ebChip).toHaveTextContent('E♭');
            expect(ebChip).toHaveAttribute('title', 'E♭ — 4 beats');
        });

        it('spells the chord context menu and dispatches numeric root when a flat root is chosen', () => {
            mockChordState = {
                enabled: false,
                events: [{ id: 'c1', beat: 4, duration: 4, root: 1, quality: 'maj7' }],
            };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);

            fireEvent.keyDown(screen.getByRole('button', { name: 'D♭maj7 chord at beat 4' }), { key: 'Enter' });
            const menu = screen.getByRole('menu', { name: 'Chord actions for D♭maj7' });
            expect(within(menu).getByText('D♭maj7')).toBeInTheDocument();

            const rootGroup = within(menu).getByRole('group', { name: 'Root' });
            const roots = within(rootGroup)
                .getAllByRole('menuitemradio')
                .map((item) => item.textContent);
            expect(roots).toEqual(['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B']);

            fireEvent.click(within(rootGroup).getByRole('menuitemradio', { name: 'A♭' }));
            expectAction({ type: 'updateChordEvent', payload: { eventId: 'c1', root: 8 } });
        });

        it('spells all 12 roots in the empty-lane add menu with flats and dispatches numeric root', () => {
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const menu = openEmptySpotMenu();

            const addLabels = within(menu)
                .getAllByRole('menuitem')
                .map((item) => item.textContent.trim())
                .filter((text) => text.startsWith('Add '));
            expect(addLabels).toEqual([
                'Add C',
                'Add D♭',
                'Add D',
                'Add E♭',
                'Add E',
                'Add F',
                'Add G♭',
                'Add G',
                'Add A♭',
                'Add A',
                'Add B♭',
                'Add B',
            ]);

            fireEvent.click(within(menu).getByRole('menuitem', { name: 'Add A♭' }));
            expectAction({
                type: 'addChordEvent',
                payload: { beat: 31, root: 8, quality: 'major', duration: 4 },
            });
        });

        it('spells the chord picker popover root groups and buttons with flats', () => {
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            chooseOption('menuitem', 'Add Chord');

            const picker = screen.getByRole('menu', { name: 'Choose a chord' });
            expect(within(picker).getByRole('button', { name: 'D♭maj7' })).toBeInTheDocument();
            expect(within(picker).getByRole('button', { name: 'A♭' })).toBeInTheDocument();
            expect(within(picker).getByRole('button', { name: 'E♭' })).toBeInTheDocument();
            expect(within(picker).getByRole('button', { name: 'G♭' })).toBeInTheDocument();
            expect(within(picker).getByRole('button', { name: 'B♭' })).toBeInTheDocument();
            for (const root of ['D♭', 'E♭', 'G♭', 'A♭', 'B♭']) {
                const group = within(picker).getByRole('group', { name: root });
                expect(within(group).getByRole('button', { name: root })).toBeInTheDocument();
                expect(within(group).getByRole('button', { name: `${root}maj7` })).toBeInTheDocument();
            }
        });

        it.each([
            { key: 'ArrowRight', said: 'Moved A♭ chord to beat 4.25.' },
            { key: 'Delete', said: 'Removed A♭ chord at beat 4.' },
        ])('announces the flat-spelled chord name after $key', async ({ key, said }) => {
            mockCommittedAction();
            mockChordState = {
                enabled: false,
                events: [{ id: 'c1', beat: 4, duration: 4, root: 8, quality: 'major' }],
            };
            render(<ChordTrackLane pixelsPerBeat={16} scrollX={0} viewportWidth={1000} />);
            const chip = screen.getByRole('button', { name: 'A♭ chord at beat 4' });

            await runAndSettle(() => fireEvent.keyDown(chip, { key }));

            expect(screen.getByRole('status')).toHaveTextContent(said);
        });
    });
});

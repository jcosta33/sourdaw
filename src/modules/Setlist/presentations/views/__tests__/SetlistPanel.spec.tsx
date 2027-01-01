import { type ReactElement } from 'react';

import { render as renderBare, screen, fireEvent, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_SETLIST_ITEM_END_STATE, setlistItemEndStore } from '../../../stores/setlistItemEndStore';
import { setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { addSetlistItem } from '../../../useCases/setlist/addSetlistItem';
import { getRemainingDuration } from '../../../useCases/setlist/getRemainingDuration';
import { getSetlistProgress } from '../../../useCases/setlist/getSetlistProgress';
import { goToItem } from '../../../useCases/setlist/goToItem';
import { nextItem } from '../../../useCases/setlist/nextItem';
import { previousItem } from '../../../useCases/setlist/previousItem';
import { removeSetlistItem } from '../../../useCases/setlist/removeSetlistItem';
import { renameSetlist } from '../../../useCases/setlist/renameSetlist';
import { reorderSetlistItems } from '../../../useCases/setlist/reorderSetlistItems';
import { setCountIn } from '../../../useCases/setlist/setCountIn';
import { toggleAutoAdvance } from '../../../useCases/setlist/toggleAutoAdvance';
import { updateSetlistItem } from '../../../useCases/setlist/updateSetlistItem';
import { SetlistPanel } from '../SetlistPanel';

// src/setupTests.ts stubs tooltips; this spec asserts the real tooltip behavior.
vi.unmock('#/components/ui/tooltip');

const render = (ui: ReactElement) => renderBare(ui, { wrapper: TooltipProvider });

// Mock the mutation use cases so we assert the panel wires callbacks to the
// correct handlers, without depending on DI/undo machinery. The read-side
// (getSetlistProgress / getRemainingDuration) stays real so computed labels
// are asserted against actual derived values. Vitest hoists vi.mock calls
// above the imports, so the imported references resolve to the mocked fns.
vi.mock('../../../useCases/setlist/addSetlistItem', () => ({
    addSetlistItem: vi.fn(),
}));
vi.mock('../../../useCases/setlist/removeSetlistItem', () => ({
    removeSetlistItem: vi.fn(),
}));
vi.mock('../../../useCases/setlist/reorderSetlistItems', () => ({
    reorderSetlistItems: vi.fn(),
}));
vi.mock('../../../useCases/setlist/updateSetlistItem', () => ({
    updateSetlistItem: vi.fn(),
}));
vi.mock('../../../useCases/setlist/renameSetlist', () => ({
    renameSetlist: vi.fn(),
}));
vi.mock('../../../useCases/setlist/setCountIn', () => ({
    setCountIn: vi.fn(),
}));
vi.mock('../../../useCases/setlist/toggleAutoAdvance', () => ({
    toggleAutoAdvance: vi.fn(),
}));
vi.mock('../../../useCases/setlist/nextItem', () => ({
    nextItem: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../useCases/setlist/previousItem', () => ({
    previousItem: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../useCases/setlist/goToItem', () => ({
    goToItem: vi.fn(() => Promise.resolve()),
}));
// Wrap (rather than replace) the real implementations so existing readout
// assertions keep exercising real computed values while F11's regression
// test can additionally assert these are never called during render.
vi.mock('../../../useCases/setlist/getSetlistProgress', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../useCases/setlist/getSetlistProgress')>();
    return { getSetlistProgress: vi.fn(actual.getSetlistProgress) };
});
vi.mock('../../../useCases/setlist/getRemainingDuration', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../useCases/setlist/getRemainingDuration')>();
    return { getRemainingDuration: vi.fn(actual.getRemainingDuration) };
});

function makeItem(overrides: Partial<SetlistItem> = {}): SetlistItem {
    return {
        id: `item-${Math.random().toString(36).slice(2)}`,
        name: 'Song',
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 0,
        notes: '',
        programChange: null,
        color: '#ff0000',
        autoStop: false,
        gapSeconds: 0,
        markers: [],
        ...overrides,
    };
}

// Whether a Space pressed now would act on this element, had a script focused it, and not reach the transport.
const wouldTakeSpace = (element: Element | null): boolean => element?.matches('button:enabled, [role="row"]') === true;

function seed(overrides: Partial<SetlistState> = {}): void {
    setlistStore.set({
        name: 'Untitled Setlist',
        items: [],
        currentIndex: 0,
        autoAdvance: false,
        countInBars: 1,
        ...overrides,
    });
}

describe('SetlistPanel', () => {
    beforeEach(() => {
        seed();
        setlistItemEndStore.set(DEFAULT_SETLIST_ITEM_END_STATE);
        vi.clearAllMocks();
    });

    it('does not render any session-only or not-saved notice in either empty or populated state', () => {
        render(<SetlistPanel />);
        expect(screen.queryByText(/session-only/i)).toBeNull();
        expect(screen.queryByText(/not saved/i)).toBeNull();
        expect(screen.queryByText(/lost on reload/i)).toBeNull();
        expect(screen.getByText('No songs yet')).toBeVisible();

        act(() => seed({ items: [makeItem({ id: 'a', name: 'Opener' })] }));
        expect(screen.getByRole('grid', { name: 'Setlist items' })).toBeVisible();
        expect(screen.queryByText(/session-only/i)).toBeNull();
        expect(screen.queryByText(/not saved/i)).toBeNull();
        expect(screen.queryByText(/lost on reload/i)).toBeNull();
    });

    describe('empty state', () => {
        it('renders the empty-state readout "0 of 0" and "0:00 remaining" when there are no items', () => {
            render(<SetlistPanel />);
            expect(screen.getByText('0 of 0')).toBeTruthy();
            expect(screen.getByText('0:00 remaining')).toBeTruthy();
        });

        it('shows its title, exactly one Add button on the whole panel and no item list', () => {
            render(<SetlistPanel />);
            expect(screen.getByText('No songs yet')).toBeTruthy();
            const addKeys = screen.getAllByRole('button', { name: /^Add/ });
            expect(addKeys).toHaveLength(1);
            expect(addKeys[0]).toHaveAccessibleName('Add setlist item');
            expect(addKeys[0]).toHaveTextContent(/^Add$/);
            expect(screen.getByRole('toolbar', { name: 'Setlist' })).not.toContainElement(addKeys[0]!);
            expect(screen.queryByRole('grid')).toBeNull();
        });

        it('keeps exactly one Add button, in the header, once the set has a song', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            const addKeys = screen.getAllByRole('button', { name: /^Add/ });
            expect(addKeys).toHaveLength(1);
            expect(screen.getByRole('toolbar', { name: 'Setlist' })).toContainElement(addKeys[0]!);
        });

        it('calls addSetlistItem with the lowest "Song N" not already in the set from the empty-state action', () => {
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Add setlist item' }));
            expect(addSetlistItem).toHaveBeenCalledWith('Song 1');
            expect(addSetlistItem).toHaveBeenCalledTimes(1);
        });

        it('moves focus to the new row after a key press, since the action leaves with the empty state', () => {
            vi.mocked(addSetlistItem).mockImplementationOnce((name) => seed({ items: [makeItem({ id: 'a', name })] }));
            render(<SetlistPanel />);
            const addFirst = screen.getByRole('button', { name: 'Add setlist item' });
            act(() => addFirst.focus());
            fireEvent.click(addFirst);
            expect(document.activeElement).toBe(screen.getByRole('row'));
        });

        it('moves no focus after a pointer press, so Space stays with the transport', () => {
            vi.mocked(addSetlistItem).mockImplementationOnce((name) => seed({ items: [makeItem({ id: 'a', name })] }));
            render(<SetlistPanel />);
            const addFirst = screen.getByRole('button', { name: 'Add setlist item' });
            act(() => addFirst.focus());
            fireEvent.click(addFirst, { detail: 1 });
            expect(screen.getByRole('row')).toBeTruthy();
            expect(document.activeElement).toBe(document.body);
        });
    });

    describe('previous and next keys', () => {
        const threeSongs = [
            makeItem({ id: 'a', name: 'Opener' }),
            makeItem({ id: 'b', name: 'Middle' }),
            makeItem({ id: 'c', name: 'Closer' }),
        ];

        it('draws no keys when there are no items', () => {
            render(<SetlistPanel />);
            expect(screen.queryByRole('button', { name: /^Previous song/ })).toBeNull();
            expect(screen.queryByRole('button', { name: /^Next/ })).toBeNull();
        });

        it('names each key after the song it goes to', () => {
            seed({ items: threeSongs, currentIndex: 1 });
            render(<SetlistPanel />);
            expect(screen.getByRole('button', { name: 'Previous song, Opener' })).toBeEnabled();
            // The name opens with the words on the key, so saying them reaches it.
            const next = screen.getByRole('button', { name: 'Next, Closer' });
            expect(next).not.toHaveAttribute('aria-disabled');
            expect(next).toHaveTextContent('NextCloser');
        });

        it('disables Previous on the first song', () => {
            seed({ items: threeSongs, currentIndex: 0 });
            render(<SetlistPanel />);
            const previous = screen.getByRole('button', { name: 'Previous song' });
            expect(previous).toHaveAttribute('aria-disabled', 'true');
            expect(previous).toHaveAttribute('data-unavailable', 'true');
            fireEvent.click(previous);
            expect(previousItem).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Next, Middle' })).not.toHaveAttribute('aria-disabled');
        });

        it('disables Next on the last song and says the set ends there', () => {
            seed({ items: threeSongs, currentIndex: 2 });
            render(<SetlistPanel />);
            const next = screen.getByRole('button', { name: 'Next, end of the set' });
            expect(next).toHaveAttribute('aria-disabled', 'true');
            expect(next).toHaveAttribute('data-unavailable', 'true');
            expect(next).toHaveTextContent('End of the set');
            fireEvent.click(next);
            expect(nextItem).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Previous song, Middle' })).not.toHaveAttribute('aria-disabled');
        });

        // Only the named step is stubbed: a queued stub that went unused would reach a later test.
        const stepTo = (stepUseCase: typeof nextItem, index: number): void => {
            vi.mocked(stepUseCase).mockImplementationOnce(() => {
                seed({ items: threeSongs, currentIndex: index });
                return Promise.resolve();
            });
        };

        const endPresses = [
            { key: 'Next, Closer', step: nextItem, to: 2 },
            { key: 'Previous song, Opener', step: previousItem, to: 0 },
        ];

        it.each(endPresses)('keeps focus on "$key" when a key press on it ends the set', ({ key, step, to }) => {
            seed({ items: threeSongs, currentIndex: 1 });
            stepTo(step, to);
            render(<SetlistPanel />);
            const button = screen.getByRole('button', { name: key });
            act(() => button.focus());
            fireEvent.click(button);
            // A natively disabled button would drop the focus it holds.
            expect(button).not.toBeDisabled();
            expect(button).toHaveAttribute('aria-disabled', 'true');
            expect(document.activeElement).toBe(button);
            fireEvent.click(button);
            expect(step).toHaveBeenCalledTimes(1);
        });

        it.each(endPresses)('lets the focus go when a pointer press on "$key" ends the set', ({ key, step, to }) => {
            seed({ items: threeSongs, currentIndex: 1 });
            stepTo(step, to);
            render(<SetlistPanel />);
            const button = screen.getByRole('button', { name: key });
            fireEvent.pointerDown(button);
            act(() => button.focus());
            fireEvent.click(button, { detail: 1 });
            expect(button).toHaveAttribute('aria-disabled', 'true');
            expect(document.activeElement).toBe(document.body);
        });

        it('keeps a key’s focus when the set moves on to its end by itself', () => {
            seed({ items: threeSongs, currentIndex: 1 });
            render(<SetlistPanel />);
            const next = screen.getByRole('button', { name: 'Next, Closer' });
            act(() => next.focus());
            act(() => seed({ items: threeSongs, currentIndex: 2 }));
            expect(next).not.toBeDisabled();
            expect(next).toHaveAttribute('aria-disabled', 'true');
            expect(document.activeElement).toBe(next);
        });

        it.each([
            { currentIndex: 1, key: 'Next, Closer', tip: 'Closer' },
            { currentIndex: 2, key: 'Next, end of the set', tip: 'End of the set' },
        ])('shows "$tip" in a tooltip on the key "$key"', async ({ currentIndex, key, tip }) => {
            seed({ items: threeSongs, currentIndex });
            render(<SetlistPanel />);
            act(() => screen.getByRole('button', { name: key }).focus());
            expect(await screen.findByRole('tooltip')).toHaveTextContent(tip);
        });

        it('leaves a key the pointer pressed focused while it can still step', () => {
            seed({ items: threeSongs, currentIndex: 0 });
            stepTo(nextItem, 1);
            render(<SetlistPanel />);
            const next = screen.getByRole('button', { name: 'Next, Middle' });
            act(() => next.focus());
            fireEvent.click(next, { detail: 1 });
            // A button the pointer focused hands Space to the transport, so nothing needs to move.
            expect(document.activeElement).toBe(next);
        });
    });

    describe('now display', () => {
        const items = [
            makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125, gapSeconds: 4 }),
            makeItem({ id: 'b', name: 'Closer', estimatedDuration: 60 }),
        ];

        it('shows the current song with its duration', () => {
            seed({ items, currentIndex: 0 });
            render(<SetlistPanel />);
            const now = within(screen.getByTestId('setlist-now'));
            expect(now.getByTitle('Opener')).toHaveTextContent('Opener');
            expect(now.getByText('2:05')).toBeTruthy();
        });

        it('names the card, which can take the focus where a short dock makes it scroll', () => {
            seed({ items, currentIndex: 0 });
            render(<SetlistPanel />);
            expect(screen.getByRole('group', { name: 'Now' })).toBe(screen.getByTestId('setlist-now'));
        });

        it('says what happens at the end from the song and the auto-advance setting', () => {
            seed({ items, currentIndex: 0, autoAdvance: true });
            render(<SetlistPanel />);
            const now = within(screen.getByTestId('setlist-now'));
            expect(now.getByText('Goes on after 4 s')).toBeTruthy();

            act(() => seed({ items, currentIndex: 1, autoAdvance: true }));
            expect(now.getByText('Stops at the end')).toBeTruthy();

            act(() => seed({ items, currentIndex: 0, autoAdvance: false }));
            expect(now.getByText('Plays on')).toBeTruthy();
        });

        it('updates reactively to "Past its end" and ignores stale state for other items', () => {
            const stopItems = [
                makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125, autoStop: true, gapSeconds: 4 }),
                makeItem({ id: 'b', name: 'Closer', estimatedDuration: 60, autoStop: true }),
            ];
            seed({ items: stopItems, currentIndex: 0, autoAdvance: true });
            render(<SetlistPanel />);
            const now = within(screen.getByTestId('setlist-now'));
            expect(now.getByText('Stops at the end')).toBeTruthy();

            act(() => setlistItemEndStore.set({ itemId: 'a', endPassed: true, blockedByLoop: false }));
            expect(now.getByText('Past its end')).toBeTruthy();

            // Toggling autoStop off while autoAdvance is on still keeps 'Past its end'.
            act(() =>
                seed({
                    items: [{ ...stopItems[0]!, autoStop: false }, stopItems[1]!],
                    currentIndex: 0,
                    autoAdvance: true,
                })
            );
            expect(now.getByText('Past its end')).toBeTruthy();

            // Switching to another item ignores stale itemId 'a' state.
            act(() => seed({ items: stopItems, currentIndex: 1, autoAdvance: true }));
            expect(now.getByText('Stops at the end')).toBeTruthy();

            // Returning to item 'a' and clearing endPassed restores 'Stops at the end'.
            act(() => seed({ items: stopItems, currentIndex: 0, autoAdvance: true }));
            expect(now.getByText('Past its end')).toBeTruthy();
            act(() => setlistItemEndStore.set({ itemId: 'a', endPassed: false, blockedByLoop: false }));
            expect(now.getByText('Stops at the end')).toBeTruthy();
        });

        it('shows "Loops" when blockedByLoop is true for the current item, and ignores stale loop state for other items', () => {
            const loopItems = [
                makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125, autoStop: true, gapSeconds: 4 }),
                makeItem({ id: 'b', name: 'Closer', estimatedDuration: 60, autoStop: false }),
            ];
            seed({ items: loopItems, currentIndex: 0, autoAdvance: true });
            render(<SetlistPanel />);
            const now = within(screen.getByTestId('setlist-now'));

            act(() => setlistItemEndStore.set({ itemId: 'a', endPassed: false, blockedByLoop: true }));
            expect(now.getByText('Loops')).toBeTruthy();

            // Remains 'Loops' with autoStop off and autoAdvance on.
            act(() =>
                seed({
                    items: [{ ...loopItems[0]!, autoStop: false }, loopItems[1]!],
                    currentIndex: 0,
                    autoAdvance: true,
                })
            );
            expect(now.getByText('Loops')).toBeTruthy();

            act(() => seed({ items: loopItems, currentIndex: 1, autoAdvance: true }));
            expect(now.getByText('Stops at the end')).toBeTruthy();

            // Returning to item 'a' and clearing blockedByLoop restores 'Stops at the end'.
            act(() => seed({ items: loopItems, currentIndex: 0, autoAdvance: true }));
            expect(now.getByText('Loops')).toBeTruthy();
            act(() => setlistItemEndStore.set({ itemId: 'a', endPassed: false, blockedByLoop: false }));
            expect(now.getByText('Stops at the end')).toBeTruthy();
        });

        it('keys endPassed by item id even when consecutive songs share the same name', () => {
            const duplicateNamedItems = [
                makeItem({ id: 'dup-1', name: 'Chorus', estimatedDuration: 120, autoStop: true }),
                makeItem({ id: 'dup-2', name: 'Chorus', estimatedDuration: 120, autoStop: true }),
            ];
            seed({ items: duplicateNamedItems, currentIndex: 0, autoAdvance: false });
            render(<SetlistPanel />);
            const now = within(screen.getByTestId('setlist-now'));

            act(() => setlistItemEndStore.set({ itemId: 'dup-1', endPassed: true, blockedByLoop: false }));
            expect(now.getByText('Past its end')).toBeTruthy();

            act(() => seed({ items: duplicateNamedItems, currentIndex: 1, autoAdvance: false }));
            expect(now.getByText('Stops at the end')).toBeTruthy();
        });
    });

    describe('item list rendering', () => {
        it('renders a row for each entry and the computed progress readout', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener', estimatedDuration: 120 }),
                    makeItem({ id: 'b', name: 'Closer', estimatedDuration: 65, gapSeconds: 5 }),
                ],
                currentIndex: 1,
            });
            render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            expect(items).toHaveLength(2);
            // currentIndex 1 of 2 items → "2 of 2"
            expect(screen.getByText('2 of 2')).toBeTruthy();
        });

        it('formats each item duration as m:ss', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125 })],
            });
            render(<SetlistPanel />);
            expect(within(screen.getByRole('row')).getByText('2:05')).toBeTruthy();
        });

        it('clamps negative/NaN durations to 0:00 via formatSetlistDuration', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener', estimatedDuration: -40 }),
                    makeItem({ id: 'b', name: 'Interlude', estimatedDuration: Number.NaN }),
                ],
            });
            render(<SetlistPanel />);
            const [first, second] = screen.getAllByRole('row');
            expect(within(first!).getByText('0:00')).toBeTruthy();
            expect(within(second!).getByText('0:00')).toBeTruthy();
        });

        it('renders the remaining duration across items from currentIndex onward', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Past', estimatedDuration: 100, gapSeconds: 0 }),
                    makeItem({ id: 'b', name: 'Now', estimatedDuration: 60, gapSeconds: 3 }),
                    makeItem({ id: 'c', name: 'Next', estimatedDuration: 57, gapSeconds: 3 }),
                ],
                currentIndex: 1,
            });
            render(<SetlistPanel />);
            // remaining = 60 + 3 + 57 + 3 = 123s → 2:03
            expect(screen.getByText('2:03 remaining')).toBeTruthy();
        });

        it('derives the progress/remaining readout from the subscribed state, not a fresh store read (F11)', () => {
            // Regression: buildProgressDisplay called getSetlistProgress() /
            // getRemainingDuration(), both of which read setlistStore.value
            // directly instead of the `state` already subscribed via useStore —
            // a non-reactive read path. The panel should derive these values
            // from `state` and never call the store-reading use cases.
            seed({
                items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 120 })],
            });
            render(<SetlistPanel />);
            expect(getSetlistProgress).not.toHaveBeenCalled();
            expect(getRemainingDuration).not.toHaveBeenCalled();
            // The readout is still computed correctly via the inline derivation.
            expect(screen.getByText('1 of 1')).toBeTruthy();
        });
    });

    describe('current-item marker', () => {
        it('shows the Play icon for the current item and the index number for others', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
                currentIndex: 0,
            });
            render(<SetlistPanel />);
            const [first, second] = screen.getAllByRole('row');
            // item 0 is current → its numeric slot is replaced by the Play svg.
            expect(within(first!).queryByText('1')).toBeNull();
            expect(first!.querySelector('.lucide-play')).not.toBeNull();
            // item 1 is not current → shows its 1-based index.
            expect(within(second!).getByText('2')).toBeTruthy();
            expect(second!.querySelector('.lucide-play')).toBeNull();
        });

        it('draws the strip in the song colour, and leaves a colour it cannot read to the fallback', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener', color: '#ff0000' }),
                    makeItem({ id: 'b', name: 'Closer', color: 'not a colour' }),
                ],
            });
            render(<SetlistPanel />);
            const [first, second] = screen.getAllByRole('row');
            const readable = first!.querySelector<HTMLElement>('[data-setlist-strip]');
            const unreadable = second!.querySelector<HTMLElement>('[data-setlist-strip]');
            expect(readable!.style.getPropertyValue('--track-color')).toBe('#ff0000');
            expect(unreadable!.style.getPropertyValue('--track-color')).toBe('');
            expect(readable).toHaveClass('track-row-strip', 'forced-colors:bg-[CanvasText]');
        });
    });

    describe('keyboard operation', () => {
        it('makes only the current row a Tab stop and marks it selected', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
                currentIndex: 1,
            });
            render(<SetlistPanel />);
            const rows = screen.getAllByRole('row');
            expect(rows.map((row) => row.tabIndex)).toEqual([-1, 0]);
            expect(rows.map((row) => row.getAttribute('aria-selected'))).toEqual(['false', 'true']);
        });

        it.each(['Enter', ' '])('goes to the focused row on %j, as a click does, and claims the key', (key) => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
                currentIndex: 0,
            });
            render(<SetlistPanel />);
            const row = screen.getAllByRole('row')[1]!;
            row.focus();
            const claimed = !fireEvent.keyDown(row, { key });
            expect(goToItem).toHaveBeenCalledWith(1);
            expect(claimed).toBe(true);
        });

        it('moves focus between rows with the arrow keys without going to an item', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
                currentIndex: 0,
            });
            render(<SetlistPanel />);
            const [first, second] = screen.getAllByRole('row');
            first!.focus();
            fireEvent.keyDown(first!, { key: 'ArrowDown' });
            expect(document.activeElement).toBe(second);
            fireEvent.keyDown(second!, { key: 'ArrowUp' });
            expect(document.activeElement).toBe(first);
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('leaves Enter on a control inside the row to that control', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })], currentIndex: 0 });
            render(<SetlistPanel />);
            fireEvent.keyDown(screen.getByRole('button', { name: 'Opener' }), { key: 'Enter' });
            expect(goToItem).not.toHaveBeenCalled();
        });

        it.each(['Stop after Opener', 'Move up', 'Move down', 'Remove Opener'])(
            'leaves Enter, Space and a click on "%s" to it, without going to the song',
            (name) => {
                // The middle row, where every control is enabled.
                seed({
                    items: [
                        makeItem({ id: 'z', name: 'Intro' }),
                        makeItem({ id: 'a', name: 'Opener' }),
                        makeItem({ id: 'c', name: 'Closer' }),
                    ],
                    currentIndex: 0,
                });
                render(<SetlistPanel />);
                const row = screen.getAllByRole('row')[1]!;
                const control = within(row).getByRole('button', { name });
                const enterClaimed = !fireEvent.keyDown(control, { key: 'Enter' });
                const spaceClaimed = !fireEvent.keyDown(control, { key: ' ' });
                fireEvent.click(control);
                expect(enterClaimed).toBe(false);
                expect(spaceClaimed).toBe(false);
                expect(goToItem).not.toHaveBeenCalled();
            }
        );
    });

    describe('Space on a row after the pointer', () => {
        const songs = [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })];

        const renderRows = (): [HTMLElement, HTMLElement] => {
            seed({ items: songs, currentIndex: 0 });
            render(<SetlistPanel />);
            const [first, second] = screen.getAllByRole('row');
            return [first!, second!];
        };

        const pressAndFocus = (target: Element, row: HTMLElement): void => {
            fireEvent.pointerDown(target);
            act(() => row.focus());
        };

        // A key press reports false once something has claimed it.
        const spaceIsLeftUnclaimed = (row: HTMLElement): boolean => fireEvent.keyDown(row, { key: ' ' });

        it.each([
            { place: 'number', find: (row: HTMLElement) => within(row).getByText('2') },
            { place: 'colour strip', find: (row: HTMLElement) => row.querySelector('[data-setlist-strip]')! },
            { place: 'grip', find: (row: HTMLElement) => row.querySelector('.lucide-grip-vertical')! },
            { place: 'blank space', find: (row: HTMLElement) => row },
            // A disabled key takes no pointer, so its press lands on what holds it.
            {
                place: 'disabled Move down key',
                find: (row: HTMLElement) => within(row).getByRole('button', { name: 'Move down' }).parentElement!,
            },
        ])('is left for the transport after a press on the $place', ({ find }) => {
            const [, row] = renderRows();
            pressAndFocus(find(row), row);
            expect(spaceIsLeftUnclaimed(row)).toBe(true);
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('is left for the transport after a drag that leaves the row focused', () => {
            vi.mocked(reorderSetlistItems).mockImplementationOnce(() => seed({ items: [songs[1]!, songs[0]!] }));
            const [first, second] = renderRows();
            const dataTransfer = { effectAllowed: 'move', dropEffect: 'move', setData: vi.fn() };
            pressAndFocus(first, first);
            fireEvent.dragStart(first, { dataTransfer });
            fireEvent.dragOver(second, { dataTransfer });
            fireEvent.drop(second, { dataTransfer });
            fireEvent.dragEnd(first);
            expect(reorderSetlistItems).toHaveBeenCalledWith(0, 1);
            expect(screen.getAllByRole('row')[1]).toBe(first);
            expect(document.activeElement).toBe(first);
            expect(spaceIsLeftUnclaimed(first)).toBe(true);
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('is left for the transport after a press on a row a key had focused', () => {
            const [, row] = renderRows();
            act(() => row.focus());
            fireEvent.pointerDown(row);
            expect(spaceIsLeftUnclaimed(row)).toBe(true);
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('is still left for the transport when the window comes back to the row', () => {
            const [, row] = renderRows();
            pressAndFocus(row, row);
            // A window losing the focus blurs the row and leaves it the active element.
            fireEvent.focusOut(row);
            fireEvent.keyDown(document.body, { key: 'Meta' });
            fireEvent.focusIn(row);
            expect(spaceIsLeftUnclaimed(row)).toBe(true);
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('goes to the row again once a key gives it the focus back', () => {
            const [first] = renderRows();
            const add = screen.getByRole('button', { name: 'Add setlist item' });
            pressAndFocus(first, first);
            fireEvent.keyDown(first, { key: 'Tab' });
            act(() => add.focus());
            fireEvent.keyDown(add, { key: 'Tab', shiftKey: true });
            act(() => first.focus());
            expect(fireEvent.keyDown(first, { key: ' ' })).toBe(false);
            expect(goToItem).toHaveBeenCalledWith(0);
        });

        it('keeps Enter and the arrows, and takes Space on the row an arrow reaches', () => {
            const [first, second] = renderRows();
            pressAndFocus(first, first);
            expect(fireEvent.keyDown(first, { key: 'Enter' })).toBe(false);
            expect(goToItem).toHaveBeenLastCalledWith(0);
            fireEvent.keyDown(first, { key: 'ArrowDown' });
            expect(document.activeElement).toBe(second);
            expect(fireEvent.keyDown(second, { key: ' ' })).toBe(false);
            expect(goToItem).toHaveBeenLastCalledWith(1);
        });
    });

    describe('focus after removing a song', () => {
        const threeSongs = [
            makeItem({ id: 'a', name: 'Opener' }),
            makeItem({ id: 'b', name: 'Middle' }),
            makeItem({ id: 'c', name: 'Closer' }),
        ];

        // A click event counts no pointer press when a key made it, and one or more when the pointer did.
        const removeByPressing = (name: string, left: SetlistItem[], detail = 0): void => {
            vi.mocked(removeSetlistItem).mockImplementationOnce(() => seed({ items: left }));
            const remove = screen.getByRole('button', { name: `Remove ${name}` });
            if (detail > 0) {
                fireEvent.pointerDown(remove);
            }
            act(() => remove.focus());
            fireEvent.click(remove, { detail });
        };

        it.each([
            { name: 'Middle', left: [threeSongs[0]!, threeSongs[2]!] },
            { name: 'Closer', left: [threeSongs[0]!, threeSongs[1]!] },
        ])('moves to no neighbour when the pointer removes "$name"', ({ name, left }) => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            removeByPressing(name, left, 1);
            expect(screen.getAllByRole('row')).toHaveLength(2);
            expect(document.activeElement).toBe(document.body);
        });

        it('does not move to the empty state’s Add when the pointer removes the last song', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            removeByPressing('Opener', [], 1);
            expect(screen.getByRole('button', { name: 'Add setlist item' })).toBeTruthy();
            expect(document.activeElement).toBe(document.body);
        });

        it('moves to the next row', () => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            removeByPressing('Middle', [threeSongs[0]!, threeSongs[2]!]);
            expect(document.activeElement).toBe(screen.getAllByRole('row')[1]);
            expect(document.activeElement).toHaveTextContent('Closer');
        });

        it('moves to the previous row when the last song goes', () => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            removeByPressing('Closer', [threeSongs[0]!, threeSongs[1]!]);
            expect(document.activeElement).toBe(screen.getAllByRole('row')[1]);
            expect(document.activeElement).toHaveTextContent('Middle');
        });

        it('moves to the empty state’s Add when no song is left', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            removeByPressing('Opener', []);
            const add = screen.getByRole('button', { name: 'Add setlist item' });
            expect(screen.getByRole('toolbar', { name: 'Setlist' })).not.toContainElement(add);
            expect(document.activeElement).toBe(add);
        });

        it('does not move when the pointer presses a Remove key that a key had focused', () => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            vi.mocked(removeSetlistItem).mockImplementationOnce(() =>
                seed({ items: [threeSongs[0]!, threeSongs[2]!] })
            );
            const remove = screen.getByRole('button', { name: 'Remove Middle' });
            act(() => remove.focus());
            fireEvent.pointerDown(remove);
            fireEvent.click(remove, { detail: 1 });
            expect(document.activeElement).toBe(document.body);
        });

        it('moves to the next row when a press with no key or pointer removes a song after a mouse press', () => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            fireEvent.pointerDown(screen.getByRole('button', { name: 'Add setlist item' }));
            removeByPressing('Middle', [threeSongs[0]!, threeSongs[2]!]);
            expect(document.activeElement).toBe(screen.getAllByRole('row')[1]);
            expect(document.activeElement).toHaveTextContent('Closer');
        });

        // An undo takes a song away without any press in the panel.
        const undoTo = (left: SetlistItem[]): void => {
            act(() => seed({ items: left }));
        };

        it.each([
            { focused: 'the row', find: (row: HTMLElement) => row },
            {
                focused: 'a key in the row',
                find: (row: HTMLElement) => within(row).getByRole('button', { name: 'Stop after Middle' }),
            },
        ])('does not follow an undone song when the pointer focused $focused', ({ find }) => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            const target = find(screen.getAllByRole('row')[1]!);
            fireEvent.pointerDown(target);
            act(() => target.focus());
            undoTo([threeSongs[0]!, threeSongs[2]!]);
            expect(document.activeElement).toBe(document.body);
        });

        it.each([
            {
                how: 'focused',
                reach: (control: HTMLElement) => {
                    fireEvent.pointerDown(control);
                    act(() => control.focus());
                },
            },
            {
                how: 'pressed after a key had focused it',
                reach: (control: HTMLElement) => {
                    act(() => control.focus());
                    fireEvent.pointerDown(control);
                },
            },
        ])('does not follow a song when the window comes back to a control the pointer $how', ({ reach }) => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            const stopAfter = screen.getByRole('button', { name: 'Stop after Middle' });
            reach(stopAfter);
            fireEvent.focusOut(stopAfter);
            fireEvent.keyDown(document.body, { key: 'Meta' });
            fireEvent.focusIn(stopAfter);
            undoTo([threeSongs[0]!, threeSongs[2]!]);
            expect(document.activeElement).toBe(document.body);
        });

        it('does not move to the empty state’s Add when the pointer focused the only song', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            const row = screen.getByRole('row');
            fireEvent.pointerDown(row);
            act(() => row.focus());
            undoTo([]);
            expect(screen.getByRole('button', { name: 'Add setlist item' })).toBeTruthy();
            expect(document.activeElement).toBe(document.body);
        });

        it('moves from the header’s Add to the empty state’s when an undo empties the set under a key’s focus', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            const headerAdd = screen.getByRole('button', { name: 'Add setlist item' });
            act(() => headerAdd.focus());
            undoTo([]);
            const emptyAdd = screen.getByRole('button', { name: 'Add setlist item' });
            expect(emptyAdd).not.toBe(headerAdd);
            expect(document.activeElement).toBe(emptyAdd);
        });

        it.each([
            {
                how: 'focused it',
                reach: (control: HTMLElement) => {
                    fireEvent.pointerDown(control);
                    act(() => control.focus());
                },
            },
            {
                how: 'pressed it after a key had focused it',
                reach: (control: HTMLElement) => {
                    act(() => control.focus());
                    fireEvent.pointerDown(control);
                },
            },
        ])('does not follow the header’s Add once the pointer $how', ({ reach }) => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            reach(screen.getByRole('button', { name: 'Add setlist item' }));
            undoTo([]);
            expect(document.activeElement).toBe(document.body);
        });

        it('moves to the returned song when an undo refills the set after a key removed its only song', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            removeByPressing('Opener', []);
            expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add setlist item' }));
            undoTo([threeSongs[0]!]);
            expect(document.activeElement).toBe(screen.getByRole('row'));
        });

        it('does not follow the empty state’s Add once the pointer focused it', () => {
            render(<SetlistPanel />);
            const add = screen.getByRole('button', { name: 'Add setlist item' });
            fireEvent.pointerDown(add);
            act(() => add.focus());
            undoTo([threeSongs[0]!]);
            expect(document.activeElement).toBe(document.body);
        });

        it.each(['Previous song, Opener', 'Next, Closer'])(
            'moves to the empty state’s Add when an undo empties the set under a key’s focus on "%s"',
            (name) => {
                seed({ items: threeSongs, currentIndex: 1 });
                render(<SetlistPanel />);
                act(() => screen.getByRole('button', { name }).focus());
                undoTo([]);
                expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add setlist item' }));
            }
        );

        it.each(['Previous song, Opener', 'Next, Closer'])(
            'does not follow "%s" when the window comes back to it after the pointer',
            (name) => {
                seed({ items: threeSongs, currentIndex: 1 });
                render(<SetlistPanel />);
                const key = screen.getByRole('button', { name });
                fireEvent.pointerDown(key);
                act(() => key.focus());
                fireEvent.focusOut(key);
                fireEvent.keyDown(document.body, { key: 'Meta' });
                fireEvent.focusIn(key);
                undoTo([]);
                expect(document.activeElement).toBe(document.body);
            }
        );

        it('moves from the Now card to the empty state’s Add when an undo empties the set under a key’s focus', () => {
            seed({ items: [threeSongs[0]!, threeSongs[1]!] });
            render(<SetlistPanel />);
            const now = screen.getByRole('group', { name: 'Now' });
            now.tabIndex = 0;
            act(() => now.focus());
            undoTo([threeSongs[0]!]);
            expect(document.activeElement).toBe(now);
            undoTo([]);
            expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add setlist item' }));
        });

        it('does not move to the empty state’s Add when the pointer focused the Now card', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            const now = screen.getByRole('group', { name: 'Now' });
            now.tabIndex = 0;
            fireEvent.pointerDown(now);
            act(() => now.focus());
            undoTo([]);
            expect(document.activeElement).toBe(document.body);
        });

        it('does not move to the empty state’s Add when the pointer pressed a keyboard-focused Now card', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            const now = screen.getByRole('group', { name: 'Now' });
            now.tabIndex = 0;
            act(() => now.focus());
            fireEvent.pointerDown(now);
            undoTo([]);
            expect(document.activeElement).toBe(document.body);
        });

        it('does not follow the Now card when the window comes back to it after the pointer', () => {
            seed({ items: [threeSongs[0]!] });
            render(<SetlistPanel />);
            const now = screen.getByRole('group', { name: 'Now' });
            now.tabIndex = 0;
            fireEvent.pointerDown(now);
            act(() => now.focus());
            fireEvent.focusOut(now);
            fireEvent.keyDown(document.body, { key: 'Meta' });
            fireEvent.focusIn(now);
            undoTo([]);
            expect(document.activeElement).toBe(document.body);
        });

        it('moves on from an undone row that a key had focused', () => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            act(() => screen.getAllByRole('row')[1]!.focus());
            undoTo([threeSongs[0]!, threeSongs[2]!]);
            expect(document.activeElement).toBe(screen.getAllByRole('row')[1]);
            expect(document.activeElement).toHaveTextContent('Closer');
        });

        it('does not follow a song once the pointer presses its row that a key had focused', () => {
            seed({ items: threeSongs });
            render(<SetlistPanel />);
            const row = screen.getAllByRole('row')[1]!;
            act(() => row.focus());
            fireEvent.pointerDown(row);
            undoTo([threeSongs[0]!, threeSongs[2]!]);
            expect(document.activeElement).toBe(document.body);
        });

        const rowFieldCloses = [
            { field: 'name', opener: 'Middle', key: 'Enter' },
            { field: 'name', opener: 'Middle', key: 'Escape' },
            { field: 'duration', opener: 'Duration for Middle: 0:00', key: 'Enter' },
            { field: 'duration', opener: 'Duration for Middle: 0:00', key: 'Escape' },
        ];

        it.each(rowFieldCloses)(
            'does not follow a song once $key has closed a $field field the pointer opened',
            ({ opener, key }) => {
                seed({ items: threeSongs });
                render(<SetlistPanel />);
                const open = screen.getByRole('button', { name: opener });
                fireEvent.pointerDown(open);
                act(() => open.focus());
                fireEvent.click(open, { detail: 1 });
                const field = screen.getByRole('textbox');
                expect(document.activeElement).toBe(field);
                fireEvent.keyDown(field, { key });
                expect(screen.queryByRole('textbox')).toBeNull();
                undoTo([threeSongs[0]!, threeSongs[2]!]);
                expect(document.activeElement).toBe(document.body);
            }
        );

        it.each(rowFieldCloses)(
            'follows a song again once $key has closed a $field field a key opened',
            ({ opener, key }) => {
                seed({ items: threeSongs });
                render(<SetlistPanel />);
                const open = screen.getByRole('button', { name: opener });
                act(() => open.focus());
                fireEvent.click(open);
                fireEvent.keyDown(screen.getByRole('textbox'), { key });
                undoTo([threeSongs[0]!, threeSongs[2]!]);
                expect(document.activeElement).toBe(screen.getAllByRole('row')[1]);
                expect(document.activeElement).toHaveTextContent('Closer');
            }
        );
    });

    describe('focus after closing a field', () => {
        const songs = [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })];
        const fields = [
            { field: 'set name', opener: 'Tour 2026' },
            { field: 'song name', opener: 'Opener' },
            { field: 'duration', opener: 'Duration for Opener: 3:00' },
        ];
        const closes = fields.flatMap((field) => ['Enter', 'Escape'].map((key) => ({ ...field, key })));

        const openField = (opener: string, by: 'key' | 'pointer'): HTMLElement => {
            seed({ name: 'Tour 2026', items: songs });
            render(<SetlistPanel />);
            const open = screen.getByRole('button', { name: opener });
            if (by === 'pointer') {
                fireEvent.pointerDown(open);
            }
            act(() => open.focus());
            fireEvent.click(open, { detail: by === 'pointer' ? 1 : 0 });
            const field = screen.getByRole('textbox');
            expect(document.activeElement).toBe(field);
            return field;
        };

        it.each(closes)('returns to what opened the $field field when $key closes it', ({ opener, key }) => {
            const field = openField(opener, 'key');
            // Unclaimed, an Enter would press the button the focus lands on and open the field again.
            const claimed = !fireEvent.keyDown(field, { key });
            expect(claimed).toBe(true);
            expect(screen.queryByRole('textbox')).toBeNull();
            expect(document.activeElement).toBe(screen.getByRole('button', { name: opener }));
        });

        it.each(closes)(
            'moves nowhere when $key closes a $field field the pointer opened, so Space stays with the transport',
            ({ opener, key }) => {
                fireEvent.keyDown(openField(opener, 'pointer'), { key });
                expect(screen.queryByRole('textbox')).toBeNull();
                expect(document.activeElement).toBe(document.body);
            }
        );

        it.each(fields)('leaves the focus where it went when leaving closes the $field field', ({ opener }) => {
            openField(opener, 'key');
            const elsewhere = screen.getByRole('button', { name: 'Auto-advance: off' });
            act(() => elsewhere.focus());
            expect(screen.queryByRole('textbox')).toBeNull();
            expect(document.activeElement).toBe(elsewhere);
        });

        it('stays in a duration field that Enter cannot close', () => {
            const field = openField('Duration for Opener: 3:00', 'key');
            fireEvent.change(field, { target: { value: '1:99' } });
            fireEvent.keyDown(field, { key: 'Enter' });
            expect(document.activeElement).toBe(field);
        });
    });

    describe('move-button disabled states', () => {
        it('disables Move up on the first item and Move down on the last item', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            render(<SetlistPanel />);
            const moveUpButtons = screen.getAllByRole('button', { name: 'Move up' });
            const moveDownButtons = screen.getAllByRole('button', { name: 'Move down' });
            expect(moveUpButtons[0]).toBeDisabled();
            expect(moveDownButtons[1]).toBeDisabled();
            expect(moveUpButtons[1]).not.toBeDisabled();
            expect(moveDownButtons[0]).not.toBeDisabled();
        });

        it('invokes reorderSetlistItems(index, index-1) on Move up and (index, index+1) on Move down', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            render(<SetlistPanel />);
            fireEvent.click(screen.getAllByRole('button', { name: 'Move up' })[1]!);
            expect(reorderSetlistItems).toHaveBeenCalledWith(1, 0);
            fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0]!);
            expect(reorderSetlistItems).toHaveBeenCalledWith(0, 1);
        });

        it.each([
            { move: 'Move down', from: 0, to: 1, focused: 'Move down' },
            { move: 'Move down', from: 1, to: 2, focused: 'Move up' },
            { move: 'Move up', from: 2, to: 1, focused: 'Move up' },
            { move: 'Move up', from: 1, to: 0, focused: 'Move down' },
        ])('keeps focus in the moved row on "$focused" after "$move" from $from', ({ move, from, to, focused }) => {
            const songs = [
                makeItem({ id: 'a', name: 'Opener' }),
                makeItem({ id: 'b', name: 'Middle' }),
                makeItem({ id: 'c', name: 'Closer' }),
            ];
            const reordered = songs.filter((song) => song !== songs[from]);
            reordered.splice(to, 0, songs[from]!);
            seed({ items: songs });
            vi.mocked(reorderSetlistItems).mockImplementationOnce(() => seed({ items: reordered }));
            render(<SetlistPanel />);
            const button = within(screen.getAllByRole('row')[from]!).getByRole('button', { name: move });
            act(() => button.focus());
            fireEvent.click(button);
            const movedRow = within(screen.getAllByRole('row')[to]!);
            expect(document.activeElement).toBe(movedRow.getByRole('button', { name: focused }));
        });

        it.each([
            { move: 'Move down', from: 0, to: 1 },
            { move: 'Move down', from: 1, to: 2 },
            { move: 'Move up', from: 1, to: 0 },
        ])('lets the focus go after a pointer press on "$move" from $from', ({ move, from, to }) => {
            const songs = [
                makeItem({ id: 'a', name: 'Opener' }),
                makeItem({ id: 'b', name: 'Middle' }),
                makeItem({ id: 'c', name: 'Closer' }),
            ];
            const reordered = songs.filter((song) => song !== songs[from]);
            reordered.splice(to, 0, songs[from]!);
            seed({ items: songs });
            vi.mocked(reorderSetlistItems).mockImplementationOnce(() => seed({ items: reordered }));
            render(<SetlistPanel />);
            const button = within(screen.getAllByRole('row')[from]!).getByRole('button', { name: move });
            const blur = vi.spyOn(button, 'blur');
            act(() => button.focus());
            fireEvent.click(button, { detail: 1 });
            expect(reorderSetlistItems).toHaveBeenCalledWith(from, to);
            expect(blur).toHaveBeenCalled();
            expect(wouldTakeSpace(document.activeElement)).toBe(false);
        });
    });

    describe('auto-advance toggle', () => {
        it('reflects autoAdvance off in aria-pressed/aria-label, as a key with a lamp', () => {
            seed({ autoAdvance: false });
            render(<SetlistPanel />);
            const toggle = screen.getByRole('button', { name: 'Auto-advance: off' });
            expect(toggle.getAttribute('aria-pressed')).toBe('false');
            expect(toggle).toHaveClass('daw-lamp');
            expect(toggle.textContent).toBe('Auto-advance');
        });

        it('reflects autoAdvance on in aria-pressed/aria-label, pressed in', () => {
            seed({ autoAdvance: true });
            render(<SetlistPanel />);
            const toggle = screen.getByRole('button', { name: 'Auto-advance: on' });
            expect(toggle.getAttribute('aria-pressed')).toBe('true');
            expect(toggle).toHaveClass('daw-lamp', 'aria-pressed:daw-key-on');
        });

        it('calls toggleAutoAdvance when clicked', () => {
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Auto-advance: off' }));
            expect(toggleAutoAdvance).toHaveBeenCalledTimes(1);
        });
    });

    describe('count-in control', () => {
        const UNAVAILABLE_REASON =
            'Setlist count-in is not yet applied to playback or cues. Recording count-in is configured separately.';

        it('reflects the store countInBars value in a disabled spinbutton', () => {
            seed({ countInBars: 4 });
            render(<SetlistPanel />);
            const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Count-in bars' });
            expect(input.value).toBe('4');
            expect(input).toBeDisabled();
        });

        it('links the disabled spinbutton to an explanation of why count-in is unavailable', () => {
            render(<SetlistPanel />);
            const input = screen.getByRole('spinbutton', { name: 'Count-in bars' });
            const describedBy = input.getAttribute('aria-describedby');
            expect(describedBy).toBeTruthy();
            const description = document.getElementById(describedBy!);
            expect(description?.textContent).toContain(UNAVAILABLE_REASON);
        });

        it('does not call setCountIn when a change event fires on the disabled spinbutton', () => {
            seed({ countInBars: 2 });
            render(<SetlistPanel />);
            const input = screen.getByLabelText<HTMLInputElement>('Count-in bars');
            fireEvent.change(input, { target: { value: '5' } });
            expect(setCountIn).not.toHaveBeenCalled();
            expect(input.value).toBe('2');
        });

        it('shows the unavailability explanation when the info button receives focus', async () => {
            render(<SetlistPanel />);
            const infoButton = screen.getByRole('button', { name: 'Why Setlist count-in is unavailable' });
            infoButton.focus();
            const tooltip = await screen.findByRole('tooltip');
            expect(tooltip.textContent).toContain(UNAVAILABLE_REASON);
        });
    });

    describe('setlist name editing', () => {
        it('stops composing Enter from propagating and waits to commit the name', () => {
            seed({ name: 'Tour 2026' });
            const onKeyDown = vi.fn();
            render(
                <div onKeyDown={onKeyDown}>
                    <SetlistPanel />
                </div>
            );
            fireEvent.click(screen.getByRole('button', { name: 'Tour 2026' }));
            const input = screen.getByRole('textbox');
            fireEvent.change(input, { target: { value: 'Encore' } });
            fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
            expect(renameSetlist).not.toHaveBeenCalled();
            expect(onKeyDown).not.toHaveBeenCalled();
            expect(screen.getByRole('textbox')).toHaveValue('Encore');

            fireEvent.keyDown(input, { key: 'Enter' });
            expect(renameSetlist).toHaveBeenCalledExactlyOnceWith('Encore');
        });

        it('renders the setlist name as a button and enters edit mode on click', () => {
            seed({ name: 'Tour 2026' });
            render(<SetlistPanel />);
            const nameButton = screen.getByRole('button', { name: 'Tour 2026' });
            fireEvent.click(nameButton);
            // editing reveals a textbox seeded with the current name
            expect(screen.getByRole('textbox')).toBeTruthy();
        });

        it('commits a trimmed non-empty name via renameSetlist on blur', () => {
            seed({ name: 'Tour 2026' });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Tour 2026' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: '  Encore  ' } });
            fireEvent.blur(input);
            expect(renameSetlist).toHaveBeenCalledWith('Encore');
        });

        it('does not commit a blank/whitespace name', () => {
            seed({ name: 'Tour 2026' });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Tour 2026' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: '   ' } });
            fireEvent.blur(input);
            expect(renameSetlist).not.toHaveBeenCalled();
        });

        it('Escape cancels editing without committing', () => {
            seed({ name: 'Tour 2026' });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Tour 2026' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: 'Discarded' } });
            fireEvent.keyDown(input, { key: 'Escape' });
            expect(renameSetlist).not.toHaveBeenCalled();
        });

        it('keeps the setlist name typography when entering edit mode', () => {
            seed({ name: 'Tour 2026' });
            render(<SetlistPanel />);
            const nameButton = screen.getByRole('button', { name: 'Tour 2026' });
            const wrapper = nameButton.parentElement;
            expect(wrapper).toHaveClass('text-[15px]', 'leading-5', '[font-weight:var(--weight-medium)]');
            expect(nameButton).toHaveClass('h-[26px]', 'px-1.5');

            fireEvent.click(nameButton);
            const input = screen.getByRole('textbox');
            expect(wrapper).toContainElement(input);
            expect(input).toHaveClass(
                'text-[length:inherit]',
                'leading-[inherit]',
                '[font-weight:inherit]',
                'h-[26px]',
                'px-1.5'
            );
            expect(input).not.toHaveClass('text-xs', 'h-6', 'px-2');
        });
    });

    describe('per-item name editing', () => {
        it('enters edit mode via the item name button and commits a trimmed name via updateSetlistItem', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Opener' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: '  New Title  ' } });
            fireEvent.blur(input);
            expect(updateSetlistItem).toHaveBeenCalledWith('a', { name: 'New Title' });
        });

        it('does not commit a blank item name', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Opener' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: '' } });
            fireEvent.blur(input);
            expect(updateSetlistItem).not.toHaveBeenCalled();
        });

        it('commits a trimmed name on Enter and exits edit mode', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Opener' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: '  Encore  ' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(updateSetlistItem).toHaveBeenCalledWith('a', { name: 'Encore' });
            // editing exited → textbox unmounts and the name button returns to
            // the (mocked, unmutated) store name
            expect(screen.queryByRole('textbox')).toBeNull();
            expect(screen.getByRole('button', { name: 'Opener' })).toBeTruthy();
        });

        it('cancels editing on Escape without committing', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Opener' }));
            const input = screen.getByRole<HTMLInputElement>('textbox');
            fireEvent.change(input, { target: { value: 'Discarded' } });
            fireEvent.keyDown(input, { key: 'Escape' });
            expect(updateSetlistItem).not.toHaveBeenCalled();
            // original name is preserved
            expect(screen.getByRole('button', { name: 'Opener' })).toBeTruthy();
        });

        it('keeps the song name typography when entering edit mode', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            const row = screen.getByRole('row');
            const nameButton = screen.getByRole('button', { name: 'Opener' });
            const wrapper = nameButton.parentElement;
            expect(row).toHaveClass('text-sm');
            expect(row).toContainElement(wrapper);
            expect(wrapper).toHaveClass('leading-5');

            fireEvent.click(nameButton);
            const input = screen.getByRole('textbox');
            expect(wrapper).toContainElement(input);
            expect(row).toContainElement(wrapper);
            expect(input).toHaveClass(
                'text-[length:inherit]',
                'leading-[inherit]',
                '[font-weight:inherit]',
                '-ml-1',
                'h-6',
                'px-1'
            );
            expect(input).not.toHaveClass('text-xs', 'px-2', '-mx-1');
        });
    });

    describe('per-item duration editing', () => {
        it('renders each item duration as a focusable button containing the visible duration text', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125 })] });
            render(<SetlistPanel />);
            const button = screen.getByRole('button', { name: 'Duration for Opener: 2:05' });
            expect(button.textContent).toBe('2:05');
            button.focus();
            expect(document.activeElement).toBe(button);
        });

        it('opens the inline duration editor on click without calling goToItem', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 2:05' }));
            const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Duration for Opener' });
            expect(input.value).toBe('2:05');
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('does not call goToItem when the duration button is double-clicked', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 125 })] });
            render(<SetlistPanel />);
            const button = screen.getByRole('button', { name: 'Duration for Opener: 2:05' });
            fireEvent.doubleClick(button);
            expect(goToItem).not.toHaveBeenCalled();
            fireEvent.click(button);
            const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Duration for Opener' });
            expect(input.value).toBe('2:05');
            fireEvent.doubleClick(input);
            expect(goToItem).not.toHaveBeenCalled();
        });

        it('commits a valid duration on Enter followed by blur exactly once', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '0:05' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            fireEvent.blur(input);
            expect(updateSetlistItem).toHaveBeenCalledExactlyOnceWith('a', { estimatedDuration: 5 });
        });

        it('commits a valid m:ss duration on Enter and exits edit mode', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '0:05' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(updateSetlistItem).toHaveBeenCalledExactlyOnceWith('a', { estimatedDuration: 5 });
            expect(screen.queryByRole('textbox', { name: 'Duration for Opener' })).toBeNull();
        });

        it('commits plain seconds on Enter', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '8' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(updateSetlistItem).toHaveBeenCalledExactlyOnceWith('a', { estimatedDuration: 8 });
        });

        it('commits a valid duration on blur', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '1:30' } });
            fireEvent.blur(input);
            expect(updateSetlistItem).toHaveBeenCalledExactlyOnceWith('a', { estimatedDuration: 90 });
        });

        it('does not call updateSetlistItem when the committed duration is unchanged', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(updateSetlistItem).not.toHaveBeenCalled();

            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            fireEvent.blur(screen.getByRole('textbox', { name: 'Duration for Opener' }));
            expect(updateSetlistItem).not.toHaveBeenCalled();
        });

        it('keeps the editor open with aria-invalid on invalid Enter, clears it on typing, and discards on blur', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '1:99' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(updateSetlistItem).not.toHaveBeenCalled();
            expect(input.getAttribute('aria-invalid')).toBe('true');

            fireEvent.change(input, { target: { value: '1:30' } });
            expect(input.getAttribute('aria-invalid')).toBeNull();

            fireEvent.change(input, { target: { value: 'nope' } });
            fireEvent.blur(input);
            expect(updateSetlistItem).not.toHaveBeenCalled();
            expect(screen.queryByRole('textbox', { name: 'Duration for Opener' })).toBeNull();
        });

        it('cancels editing on Escape without committing even when blur fires afterward', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '0:05' } });
            fireEvent.keyDown(input, { key: 'Escape' });
            fireEvent.blur(input);
            expect(updateSetlistItem).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Duration for Opener: 3:00' })).toBeTruthy();
        });

        it('stops composing Enter from committing or propagating', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            const onKeyDown = vi.fn();
            render(
                <div onKeyDown={onKeyDown}>
                    <SetlistPanel />
                </div>
            );
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(input, { target: { value: '0:05' } });
            fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
            expect(updateSetlistItem).not.toHaveBeenCalled();
            expect(onKeyDown).not.toHaveBeenCalled();
            expect(screen.getByRole('textbox', { name: 'Duration for Opener' })).toHaveValue('0:05');
        });

        it('stops ArrowUp, ArrowDown, Space, and Enter from propagating to row or parent handlers', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 }),
                    makeItem({ id: 'b', name: 'Closer', estimatedDuration: 120 }),
                ],
            });
            const onKeyDown = vi.fn();
            render(
                <div onKeyDown={onKeyDown}>
                    <SetlistPanel />
                </div>
            );
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.keyDown(input, { key: 'ArrowUp' });
            fireEvent.keyDown(input, { key: 'ArrowDown' });
            fireEvent.keyDown(input, { key: ' ' });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(goToItem).not.toHaveBeenCalled();
            expect(onKeyDown).not.toHaveBeenCalled();
        });

        it('keeps item B editor open on stale blur from item A and commits only item B', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 }),
                    makeItem({ id: 'b', name: 'Closer', estimatedDuration: 120 }),
                ],
            });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const inputA = screen.getByRole('textbox', { name: 'Duration for Opener' });
            fireEvent.change(inputA, { target: { value: '0:05' } });
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Closer: 2:00' }));
            fireEvent.blur(inputA);
            const inputB = screen.getByRole('textbox', { name: 'Duration for Closer' });
            expect(inputB).toHaveValue('2:00');
            expect(updateSetlistItem).not.toHaveBeenCalled();

            fireEvent.change(inputB, { target: { value: '4:00' } });
            fireEvent.blur(inputB);
            expect(updateSetlistItem).toHaveBeenCalledExactlyOnceWith('b', { estimatedDuration: 240 });
            expect(screen.queryByRole('textbox', { name: 'Duration for Closer' })).toBeNull();
        });

        it('does not overwrite an externally updated duration when blurring an unchanged draft', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 180 })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Duration for Opener: 3:00' }));
            const input = screen.getByRole('textbox', { name: 'Duration for Opener' });

            seed({ items: [makeItem({ id: 'a', name: 'Opener', estimatedDuration: 90 })] });
            fireEvent.blur(input);
            expect(updateSetlistItem).not.toHaveBeenCalled();
        });
    });

    describe('per-item autoStop toggle', () => {
        it('reflects autoStop off via aria-pressed false, as a key with a lamp', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', autoStop: false })] });
            render(<SetlistPanel />);
            const toggle = screen.getByRole('button', { name: 'Stop after Opener' });
            expect(toggle.getAttribute('aria-pressed')).toBe('false');
            expect(toggle).toHaveClass('daw-lamp');
        });

        it('reflects autoStop on via aria-pressed true, pressed in', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', autoStop: true })] });
            render(<SetlistPanel />);
            const toggle = screen.getByRole('button', { name: 'Stop after Opener' });
            expect(toggle.getAttribute('aria-pressed')).toBe('true');
            expect(toggle).toHaveClass('daw-lamp', 'aria-pressed:daw-key-on');
        });

        it('flips autoStop through updateSetlistItem when clicked', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener', autoStop: false })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Stop after Opener' }));
            expect(updateSetlistItem).toHaveBeenCalledWith('a', { autoStop: true });
        });

        it('names the setting it actually controls (F9) — not "Count-in", which the click handler never touches', () => {
            // Regression: aria-label previously read "Count-in before: …" while
            // aria-pressed and the click handler both act on item.autoStop
            // (documented in setlistStore.ts as "Auto-stop after this item
            // finishes"). A screen-reader user was told the wrong setting.
            seed({ items: [makeItem({ id: 'a', name: 'Opener', autoStop: false })] });
            render(<SetlistPanel />);
            expect(screen.queryByRole('button', { name: /Count-in before/i })).toBeNull();
        });

        it('keeps the visible words a literal substring of the accessible name (F9, WCAG 2.5.3)', () => {
            // Regression: the visible glyph read "CI" (count-in) while the
            // aria-label already said "Auto-stop" — sighted users were misled
            // by the exact thing the label named, and voice-control users
            // saying the visible words would not have matched an accessible
            // name that never contained them.
            seed({ items: [makeItem({ id: 'a', name: 'Opener', autoStop: false })] });
            render(<SetlistPanel />);
            const toggle = screen.getByRole('button', { name: 'Stop after Opener' });
            expect(toggle.textContent).toBe('Stop after');
            expect(toggle.getAttribute('aria-label')).toContain(toggle.textContent);
        });
    });

    describe('remove item', () => {
        it('calls removeSetlistItem with the item id from its accessible name', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' })] });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Remove Opener' }));
            expect(removeSetlistItem).toHaveBeenCalledWith('a');
        });
    });

    describe('add item from header', () => {
        it.each([
            { songs: ['Opener'], next: 'Song 1' },
            { songs: ['Song 1'], next: 'Song 2' },
            // Song 1 removed from two: counting the songs would make a second Song 2.
            { songs: ['Song 2'], next: 'Song 1' },
            { songs: ['Song 3', 'Song 1'], next: 'Song 2' },
        ])('names the new song $next, the lowest number not taken, beside $songs', ({ songs, next }) => {
            seed({ items: songs.map((name) => makeItem({ name })) });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Add setlist item' }));
            expect(addSetlistItem).toHaveBeenCalledExactlyOnceWith(next);
        });
    });

    describe('item row navigation', () => {
        it('calls goToItem with the clicked index when the row itself (not a button child) is clicked', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            // Clicking the color bar span (aria-hidden, not a button) lets the
            // event bubble to the row onClick, which triggers goToItem. The item
            // name button calls stopPropagation to enter edit mode instead.
            const colorBar = items[1]!.querySelector('[data-setlist-strip]');
            fireEvent.click(colorBar!);
            expect(goToItem).toHaveBeenCalledWith(1);
        });

        it('calls nextItem / previousItem from the keys under the display', () => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener' }),
                    makeItem({ id: 'b', name: 'Middle' }),
                    makeItem({ id: 'c', name: 'Closer' }),
                ],
                currentIndex: 1,
            });
            render(<SetlistPanel />);
            fireEvent.click(screen.getByRole('button', { name: 'Next, Closer' }));
            expect(nextItem).toHaveBeenCalledTimes(1);
            fireEvent.click(screen.getByRole('button', { name: 'Previous song, Opener' }));
            expect(previousItem).toHaveBeenCalledTimes(1);
        });
    });

    describe('drag-and-drop reordering', () => {
        // jsdom does not provide a DataTransfer on synthetic drag events; the
        // component reads effectAllowed/dropEffect/setData, so we supply a stub.
        const dataTransfer = () => ({
            effectAllowed: 'move',
            dropEffect: 'move',
            setData: vi.fn(),
            getData: vi.fn(() => ''),
        });

        it('reorders via dragStart → dragOver → drop, calling reorderSetlistItems(from, to)', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            fireEvent.dragStart(items[0]!, { dataTransfer: dataTransfer() });
            fireEvent.dragOver(items[1]!, { dataTransfer: dataTransfer() });
            fireEvent.drop(items[1]!, { dataTransfer: dataTransfer() });
            expect(reorderSetlistItems).toHaveBeenCalledWith(0, 1);
        });

        it.each([
            { from: 0, over: 2, edge: 'after' },
            { from: 2, over: 0, edge: 'before' },
        ])('draws one line $edge the row a song dragged from $from would land at', ({ from, over, edge }) => {
            seed({
                items: [
                    makeItem({ id: 'a', name: 'Opener' }),
                    makeItem({ id: 'b', name: 'Middle' }),
                    makeItem({ id: 'c', name: 'Closer' }),
                ],
            });
            const { container } = render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            expect(container.querySelector('[data-drop-edge]')).toBeNull();
            fireEvent.dragStart(items[from]!, { dataTransfer: dataTransfer() });
            fireEvent.dragOver(items[over]!, { dataTransfer: dataTransfer() });
            expect(container.querySelectorAll('[data-drop-edge]')).toHaveLength(1);
            const line = items[over]!.querySelector('[data-drop-edge]');
            expect(line).toHaveAttribute('data-drop-edge', edge);
            expect(line).toHaveClass('h-px', 'bg-border-focus', 'forced-colors:bg-[CanvasText]');
        });

        it('lets each row reach over the gap under it, so no drop falls between two rows', () => {
            seed({ items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })] });
            render(<SetlistPanel />);
            // The reach is as tall as the gap the list leaves.
            expect(screen.getByRole('grid', { name: 'Setlist items' })).toHaveClass('gap-[3px]');
            const [first] = screen.getAllByRole('row');
            expect(first).toHaveClass('before:absolute', 'before:inset-x-0', 'before:top-full', 'before:h-[3px]');
        });

        it('draws no line over the dragged row itself', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            const { container } = render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            fireEvent.dragStart(items[0]!, { dataTransfer: dataTransfer() });
            fireEvent.dragOver(items[0]!, { dataTransfer: dataTransfer() });
            expect(container.querySelector('[data-drop-edge]')).toBeNull();
        });

        it('clears the drag-over indicator after drop', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            const { container } = render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            fireEvent.dragStart(items[0]!, { dataTransfer: dataTransfer() });
            fireEvent.dragOver(items[1]!, { dataTransfer: dataTransfer() });
            expect(container.querySelector('[data-drop-edge]')).not.toBeNull();
            fireEvent.drop(items[1]!, { dataTransfer: dataTransfer() });
            expect(container.querySelector('[data-drop-edge]')).toBeNull();
        });

        it('does not reorder when dropping an item onto its own index', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            fireEvent.dragStart(items[0]!, { dataTransfer: dataTransfer() });
            fireEvent.dragOver(items[0]!, { dataTransfer: dataTransfer() });
            fireEvent.drop(items[0]!, { dataTransfer: dataTransfer() });
            expect(reorderSetlistItems).not.toHaveBeenCalled();
        });

        it('does not reorder when drop fires without a preceding dragStart', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            fireEvent.drop(items[1]!, { dataTransfer: dataTransfer() });
            expect(reorderSetlistItems).not.toHaveBeenCalled();
        });

        it('clears drag state on dragEnd without reordering', () => {
            seed({
                items: [makeItem({ id: 'a', name: 'Opener' }), makeItem({ id: 'b', name: 'Closer' })],
            });
            const { container } = render(<SetlistPanel />);
            const items = screen.getAllByRole('row');
            fireEvent.dragStart(items[0]!, { dataTransfer: dataTransfer() });
            fireEvent.dragOver(items[1]!, { dataTransfer: dataTransfer() });
            expect(container.querySelector('[data-drop-edge]')).not.toBeNull();
            fireEvent.dragEnd(items[0]!);
            expect(container.querySelector('[data-drop-edge]')).toBeNull();
            expect(reorderSetlistItems).not.toHaveBeenCalled();
        });
    });
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClipSlot } from '../ClipSlot';

const LONG_NAME = 'Verse two left hand voicings with the pushed anticipations kept in';
const CLIPS = [
    { id: 'a', name: 'Rolling Offbeats', startPosition: '9.1.1', noteCount: 192 },
    { id: 'b', name: LONG_NAME, startPosition: '17.3.1', noteCount: 1 },
];

const renderSlot = (onSelectClip = vi.fn(), selectedClipId = 'a') =>
    render(
        <ClipSlot trackName="Rolling Bass" clips={CLIPS} selectedClipId={selectedClipId} onSelectClip={onSelectClip} />
    );

function slotButton(): HTMLElement {
    return screen.getByRole('button', { name: /^Rolling Offbeats / });
}

function openWithKeyboard(): HTMLElement {
    const slot = slotButton();
    slot.focus();
    fireEvent.keyDown(slot, { key: 'Enter' });
    return slot;
}

/** Stands in for layout: a menu is "laid out" each time `layOut` is called while something still observes it. */
function stubMenuLayout(): { observerCount: () => number; layOut: () => void } {
    const menuObservers = new Map<ResizeObserver, () => void>();
    vi.stubGlobal(
        'ResizeObserver',
        class {
            readonly callback: ResizeObserverCallback;

            constructor(callback: ResizeObserverCallback) {
                this.callback = callback;
            }

            observe(target: Element): void {
                if (target.getAttribute('role') === 'menu') {
                    menuObservers.set(this, () => this.callback([], this));
                }
            }

            unobserve(): void {}

            disconnect(): void {
                menuObservers.delete(this);
            }
        }
    );
    return {
        observerCount: () => menuObservers.size,
        layOut: () => {
            act(() => {
                for (const notify of Array.from(menuObservers.values())) {
                    notify();
                }
            });
        },
    };
}

function openThreeTakes(): { unmount: () => void } {
    const clips = Array.from({ length: 3 }, (_, index) => ({
        id: `clip-${index}`,
        name: `Take ${index}`,
        startPosition: `${index + 1}.1.1`,
        noteCount: null,
    }));
    const view = render(<ClipSlot trackName="Keys" clips={clips} selectedClipId="clip-1" onSelectClip={vi.fn()} />);
    const slot = screen.getByRole('button', { name: /^Take 1 / });
    slot.focus();
    fireEvent.keyDown(slot, { key: 'Enter' });
    return view;
}

describe('ClipSlot', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('names the button by the clip shown, then its start, its notes, and the track’s clips', () => {
        renderSlot();

        expect(slotButton()).toHaveAccessibleName(
            'Rolling Offbeats Selected clip starts at bar 9.1.1 192 notes in Rolling Offbeats 2 clips on Rolling Bass'
        );
        expect(screen.getByTestId('selected-clip-start-beat')).toHaveTextContent('@ 9.1.1');
        expect(screen.getByTestId('selected-clip-note-count')).toHaveTextContent('192 notes');
        expect(screen.getByTestId('selected-track-clip-count')).toHaveTextContent('2 clips');
        expect(screen.getByTestId('selected-track-clip-count')).toHaveClass('sr-only');
    });

    it('gives a long name a tooltip with its full text, and the slot its cut, floor and ceiling classes', () => {
        renderSlot(vi.fn(), 'b');

        const name = screen.getByTitle(LONG_NAME);
        expect(name).toHaveClass('truncate', 'leading-4');
        const slot = screen.getByRole('button');
        expect(slot).toHaveClass(
            'h-[26px]',
            'basis-32',
            'grow',
            'shrink',
            'min-w-24',
            'max-w-[var(--clip-slot-max,180px)]'
        );
    });

    it('opens by pointer with the track as heading and one row for each clip', async () => {
        renderSlot();
        fireEvent.pointerDown(slotButton(), { button: 0, pointerId: 1 });

        expect(await screen.findByRole('menu')).toHaveTextContent('Rolling Bass');
        expect(screen.getAllByRole('menuitemradio').map((row) => row.textContent)).toEqual([
            'Rolling Offbeats bar 9 192 notes',
            `${LONG_NAME} bar 17.3.1 1 note`,
        ]);
        expect(screen.getByRole('menuitemradio', { name: /^Verse two/ }).querySelector('[title]')).toHaveAttribute(
            'title',
            LONG_NAME
        );
    });

    it('hands every row the list’s columns, with starts and note counts right-aligned in tabular figures', () => {
        renderSlot();
        openWithKeyboard();

        const rows = screen.getAllByRole('menuitemradio');
        const menu = within(screen.getByRole('menu'));
        const figures = ['bar 9', '192 notes', 'bar 17.3.1', '1 note'].map((text) => menu.getByText(text));

        expect(screen.getByRole('group', { name: 'Rolling Bass' })).toHaveClass(
            'grid',
            'grid-cols-[minmax(0,1fr)_auto_auto]'
        );
        expect(rows.every((row) => row.classList.contains('grid-cols-subgrid'))).toBe(true);
        expect(figures.every((figure) => figure.matches('.text-right.tabular-nums'))).toBe(true);
    });

    it('opens by keyboard and checks the chosen clip alone', () => {
        renderSlot(vi.fn(), 'a');
        openWithKeyboard();

        expect(screen.getByRole('menuitemradio', { name: /^Rolling Offbeats/ })).toHaveAttribute(
            'aria-checked',
            'true'
        );
        expect(screen.getByRole('menuitemradio', { name: /^Verse two/ })).toHaveAttribute('aria-checked', 'false');
    });

    it('chooses a clip once, closes, and returns focus to the slot', async () => {
        const onSelectClip = vi.fn();
        renderSlot(onSelectClip);
        const slot = openWithKeyboard();

        fireEvent.keyDown(screen.getByRole('menuitemradio', { name: /^Verse two/ }), { key: 'Enter' });

        expect(onSelectClip.mock.calls).toEqual([['b', true]]);
        await waitFor(() => expect(slot).toHaveFocus());
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('shows the clip that takes new notes, counts the others, and moves new notes from its menu', () => {
        const onReceivingClipChange = vi.fn();
        render(
            <ClipSlot
                trackName="Rolling Bass"
                clips={CLIPS}
                selectedClipId="a"
                onSelectClip={vi.fn()}
                receiving={{
                    clips: [
                        { id: 'a', name: 'Rolling Offbeats' },
                        { id: 'c', name: 'Pad' },
                    ],
                    receivingClipId: 'c',
                    onReceivingClipChange,
                }}
            />
        );
        const slot = screen.getByRole('button', { name: /^Pad \+1 / });
        // Only the name gives way at the slot's smallest: the count keeps its width, inside tighter padding.
        expect(within(slot).getByText('+1')).toHaveClass('shrink-0');
        expect(slot).toHaveClass('px-1', 'gap-0.5');
        expect(slot).not.toHaveClass('pl-[9px]');
        slot.focus();
        fireEvent.keyDown(slot, { key: 'Enter' });
        const rows = screen.getByRole('group', { name: 'New notes go to' });

        expect(within(rows).getByRole('menuitemradio', { name: 'Pad' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(within(rows).getByRole('menuitemradio', { name: 'Rolling Offbeats' }));

        expect(onReceivingClipChange).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('says nothing of notes for a clip that holds none, such as audio', () => {
        render(
            <ClipSlot
                trackName="Vocals"
                clips={[{ id: 'a', name: 'Take', startPosition: '1.1.1', noteCount: null }]}
                selectedClipId="a"
                onSelectClip={vi.fn()}
            />
        );
        const slot = screen.getByRole('button', { name: /^Take / });
        expect(slot).toHaveAccessibleName('Take Selected clip starts at bar 1.1.1 1 clip on Vocals');
        expect(screen.queryByTestId('selected-clip-note-count')).not.toBeInTheDocument();

        slot.focus();
        fireEvent.keyDown(slot, { key: 'Enter' });

        expect(screen.getByRole('menuitemradio').textContent).toBe('Take bar 1 ');
    });

    it('lists two hundred clips in a menu carrying the classes that cap its height and scroll it', () => {
        const clips = Array.from({ length: 200 }, (_, index) => ({
            id: `clip-${index}`,
            name: `Take ${index}`,
            startPosition: `${index + 1}.1.1`,
            noteCount: index,
        }));
        render(<ClipSlot trackName="Keys" clips={clips} selectedClipId="clip-0" onSelectClip={vi.fn()} />);

        const slot = screen.getByRole('button', { name: /^Take 0 / });
        slot.focus();
        fireEvent.keyDown(slot, { key: 'Enter' });

        expect(screen.getAllByRole('menuitemradio')).toHaveLength(200);
        expect(screen.getByRole('menu')).toHaveClass(
            'overflow-y-auto',
            'max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))]'
        );
    });

    it('shows the track’s name in place of the slot without a clip, and still says the count', () => {
        render(<ClipSlot trackName="Keys" clips={[]} selectedClipId={null} onSelectClip={vi.fn()} />);

        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(screen.getByTitle('Keys')).toHaveTextContent('Keys');
        expect(screen.getByTitle('Keys')).toHaveClass('truncate', 'max-w-45', 'text-[12.5px]', 'text-text-primary');
        expect(screen.getByTestId('selected-track-clip-count')).toHaveAttribute('aria-label', '0 clips on Keys');
    });

    it('moves the focus to the open clip’s row once the menu is laid out, and only that once', async () => {
        const menuLayout = stubMenuLayout();
        openThreeTakes();
        const chosen = screen.getByRole('menuitemradio', { name: /^Take 1 / });
        const next = screen.getByRole('menuitemradio', { name: /^Take 2 / });

        expect(menuLayout.observerCount()).toBe(1);
        menuLayout.layOut();
        expect(chosen).toHaveFocus();

        fireEvent.keyDown(chosen, { key: 'ArrowDown' });
        await waitFor(() => expect(next).toHaveFocus());
        menuLayout.layOut();
        expect(next).toHaveFocus();
    });

    it('stops watching a menu that closes before it is laid out', () => {
        const menuLayout = stubMenuLayout();
        const view = openThreeTakes();
        expect(menuLayout.observerCount()).toBe(1);

        view.unmount();

        expect(menuLayout.observerCount()).toBe(0);
    });
});

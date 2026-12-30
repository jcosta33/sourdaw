import { render, screen, fireEvent, act, within, createEvent } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { liftSignalColor } from '#/utils/UI/signalInk';

import { SECTION_COLORS } from '../../../models/ColorPalette';
import { type ArrangementSection } from '../../../models/Marker';
import { markerStore } from '../../../stores/markerStore';
import { ArrangementBar } from '../ArrangementBar';

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(),
}));

vi.mock('../../../stores/markerStore', () => ({
    markerStore: {},
    defaultMarkerStoreState: { markers: [], sections: [] },
}));

// Add, delete, rename, move, resize, recolour and reorder dispatch through the
// command path (#4617); the assertions below pin the dispatched actions, not
// the bare use cases.
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('../TimelineChromeSurface', () => ({
    TimelineChromeSurface: ({ children, ...props }: import('react').ComponentProps<'div'>) => (
        <div {...props}>{children}</div>
    ),
}));

const section = (overrides: Partial<ArrangementSection> & Pick<ArrangementSection, 'id'>): ArrangementSection => ({
    name: 'Section',
    startBeat: 0,
    endBeat: 8,
    color: '',
    ...overrides,
});

/** The marker store holds the sections; every other store reads as its fallback. */
const setSections = (sections: ArrangementSection[]) => {
    const markers = { markers: [], sections };
    // A released drag asks the store itself whether its section is still there.
    Object.assign(markerStore, { value: markers });
    vi.mocked(useStore).mockImplementation((store: unknown, fallback?: unknown) =>
        store === markerStore ? markers : fallback
    );
};

// Capture the window mousemove/mouseup listeners a drag attaches, so we can
// drive the drag-commit math. ArrangementBar adds listeners on mousedown.
const captureWindowListeners = () => {
    const moves: Array<(event: MouseEvent) => void> = [];
    const ups: Array<(event: MouseEvent) => void> = [];
    const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation(((
        type: string,
        listener: (event: MouseEvent) => void
    ) => {
        if (type === 'mousemove') {
            moves.push(listener);
        } else if (type === 'mouseup') {
            ups.push(listener);
        }
    }) as typeof window.addEventListener);
    const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation((() => {}) as never);
    return {
        move: (clientX: number) => {
            for (const m of moves) {
                m(new MouseEvent('mousemove', { clientX }));
            }
        },
        up: () => {
            for (const u of ups) {
                u(new MouseEvent('mouseup', { button: 0 }));
            }
        },
        restore: () => {
            addSpy.mockRestore();
            removeSpy.mockRestore();
        },
    };
};

describe('ArrangementBar', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setSections([]);
    });

    it('keeps an empty bar, with no hint in it, where the row always shows', () => {
        render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);

        expect(screen.getByRole('region', { name: 'Arrangement sections' })).toHaveTextContent('');
    });

    it('has no row for an empty project where the row collapses', () => {
        render(<ArrangementBar pixelsPerBeat={12} scrollX={0} focusAfterCollapse={vi.fn()} />);

        expect(screen.queryByRole('region', { name: 'Arrangement sections' })).not.toBeInTheDocument();
    });

    it('measures a row that appears with the first section', () => {
        const widths = vi
            .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, 0, 100, 21));
        const view = () => <ArrangementBar pixelsPerBeat={10} scrollX={0} focusAfterCollapse={vi.fn()} />;
        const { rerender } = render(view());

        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 40 })]);
        rerender(view());

        expect(screen.getByTitle('Intro')).toHaveStyle({ width: '100px' });
        widths.mockRestore();
    });

    it('renders each section name', () => {
        setSections([
            section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 }),
            section({ id: 's2', name: 'Verse', startBeat: 16, endBeat: 32 }),
        ]);
        render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        expect(screen.getByText('Intro')).toBeInTheDocument();
        expect(screen.getByText('Verse')).toBeInTheDocument();
    });

    it('uses the section color when present, else the palette colour for its index', () => {
        setSections([
            section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 8, color: '#ff0000' }),
            section({ id: 's2', name: 'Verse', startBeat: 8, endBeat: 16, color: '' }),
        ]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const named = container.querySelectorAll('[title]');
        const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
        const verse = Array.from(named).find((el) => el.getAttribute('title') === 'Verse') as HTMLElement;
        // The section's explicit color (#ff0000), lifted, carries the line and tint.
        expect(intro.style.getPropertyValue('--signal')).toBe(liftSignalColor('#ff0000'));
        // Palette fallback is a non-empty, non-red colour.
        expect(verse.style.getPropertyValue('--signal')).toBeTruthy();
        expect(verse.style.getPropertyValue('--signal')).not.toBe(liftSignalColor('#ff0000'));
    });

    it('anchors Add Section outside the clipped bar and retains the clicked beat across scrolling', () => {
        const view = (scrollX: number) => (
            <div style={{ contain: 'content', overflow: 'hidden' }}>
                <ArrangementBar pixelsPerBeat={12} scrollX={scrollX} />
            </div>
        );
        const { rerender } = render(view(72));
        const bar = screen.getByRole('region', { name: 'Arrangement sections' });
        vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(170, 90, 510, 22));

        fireEvent.contextMenu(bar, { clientX: 225, clientY: 104 });
        const menu = screen.getByRole('menu');
        expect(bar.parentElement).not.toContainElement(menu);
        expect(menu).toHaveStyle({ left: '225px', top: '104px' });

        rerender(view(120));
        fireEvent.contextMenu(menu, { clientX: 245, clientY: 130 });
        fireEvent.click(within(menu).getByRole('button', { name: 'Add Section' }));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'addSection',
            payload: { startBeat: 10, endBeat: 26, name: 'New Section' },
        });
    });

    it('opens a section context menu when right-clicking over a section', () => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        // Section menu exposes Rename / Move Left / Move Right / Delete.
        expect(screen.getByText('Rename…')).toBeInTheDocument();
        expect(screen.getByText('Delete')).toBeInTheDocument();
    });

    // The global shortcut layer gates Delete / Backspace on
    // closest('[role="menu"]') (#3618): without a menu-role ancestor a Delete
    // from inside the open menu deletes the arrangement clips behind it.
    it.each([
        { label: 'Play Section', loop: false },
        { label: 'Loop Section', loop: true },
    ])('$label dispatches rehearsal for only the selected section ID', ({ label, loop }) => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 4, endBeat: 20 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 60, clientY: 10 });

        fireEvent.click(screen.getByRole('button', { name: label }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'rehearseSection',
            payload: { sectionId: 's1', loop },
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('section context menu items sit inside a [role="menu"] surface', () => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });

        expect(screen.getByText('Rename…').closest('[role="menu"]')).not.toBeNull();
    });

    it('starts rename, commits the trimmed name on blur, and clears editing', () => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        fireEvent.click(screen.getByText('Rename…'));

        const input = screen.getByDisplayValue<HTMLInputElement>('Intro');
        fireEvent.change(input, { target: { value: '  Chorus  ' } });
        fireEvent.blur(input);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameSection',
            payload: { sectionId: 's1', name: 'Chorus' },
        });
    });

    it('does not rename when the committed value is empty/whitespace', () => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        fireEvent.click(screen.getByText('Rename…'));
        const input = screen.getByDisplayValue<HTMLInputElement>('Intro');
        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.blur(input);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('commits the rename on Enter and cancels on Escape', () => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        fireEvent.click(screen.getByText('Rename…'));

        const input = screen.getByDisplayValue<HTMLInputElement>('Intro');
        fireEvent.change(input, { target: { value: 'Verse' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameSection',
            payload: { sectionId: 's1', name: 'Verse' },
        });

        // Re-open rename then Escape must not commit a change.
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        fireEvent.click(screen.getByText('Rename…'));
        const input2 = screen.getByDisplayValue<HTMLInputElement>('Intro');
        fireEvent.change(input2, { target: { value: 'Ignore' } });
        fireEvent.keyDown(input2, { key: 'Escape' });
        // Still only the single Enter-driven rename dispatch.
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it.each(['menu', 'double-click'])('preserves the section draft and caret after %s rename entry', (entry) => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        render(
            <>
                <button type="button">Prior control</button>
                <ArrangementBar pixelsPerBeat={12} scrollX={0} />
            </>
        );
        if (entry === 'menu') {
            screen.getByRole('button', { name: 'Prior control' }).focus();
            fireEvent.contextMenu(screen.getByRole('region', { name: 'Arrangement sections' }), {
                clientX: 50,
                clientY: 10,
            });
            const rename = screen.getByRole('button', { name: 'Rename…' });
            act(() => rename.focus());
            fireEvent.click(rename);
        } else {
            fireEvent.doubleClick(screen.getByTitle('Intro'));
        }

        const input = screen.getByRole<HTMLInputElement>('textbox');
        expect(input).toHaveFocus();
        expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);

        // Apply each key to the browser selection before notifying React, as a real input edit does.
        const typeCharacter = (character: string) => {
            input.setRangeText(character, input.selectionStart!, input.selectionEnd!, 'end');
            fireEvent.input(input, { data: character, inputType: 'insertText' });
        };
        for (const character of 'Verse') {
            typeCharacter(character);
        }
        expect(input).toHaveValue('Verse');
        expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);

        input.setSelectionRange(2, 2);
        typeCharacter('X');
        typeCharacter('Y');
        expect(input).toHaveValue('VeXYrse');
        expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);
        fireEvent.doubleClick(input);
        expect(input).toHaveValue('VeXYrse');

        input.setSelectionRange(2, 4);
        typeCharacter('-');
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameSection',
            payload: { sectionId: 's1', name: 'Ve-rse' },
        });
    });

    it('deletes the section from the section context menu', () => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        fireEvent.click(screen.getByText('Delete'));
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'removeSection', payload: { sectionId: 's1' } });
    });

    it('reorders left/right and disables Move Left for the first section', () => {
        setSections([
            section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 }),
            section({ id: 's2', name: 'Verse', startBeat: 16, endBeat: 32 }),
        ]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;

        // Context-menu the first section: Move Left is disabled.
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        const moveLeft = screen.getByText('Move Left').closest('button')!;
        expect(moveLeft).toBeDisabled();
        fireEvent.click(screen.getByText('Move Right'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'reorderSection',
            payload: { sectionId: 's1', direction: 'right' },
        });

        // Context-menu the second section: Move Right disabled, Move Left enabled.
        vi.clearAllMocks();
        fireEvent.contextMenu(bar, { clientX: 200, clientY: 10 });
        const moveRight = screen.getByText('Move Right').closest('button')!;
        expect(moveRight).toBeDisabled();
        fireEvent.click(screen.getByText('Move Left'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'reorderSection',
            payload: { sectionId: 's2', direction: 'left' },
        });
    });

    it('enables and disables Move Left and Move Right by song order when sections are out of creation order', () => {
        setSections([
            section({ id: 'verse', name: 'Verse', startBeat: 16, endBeat: 32 }),
            section({ id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16 }),
        ]);
        const { container } = render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        const bar = container.querySelector('[role="region"]')!;

        // Intro is first in song order despite being second in the stored list.
        fireEvent.contextMenu(bar, { clientX: 50, clientY: 10 });
        expect(screen.getByRole('button', { name: 'Move Left' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Move Right' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Move Right' }));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'reorderSection',
            payload: { sectionId: 'intro', direction: 'right' },
        });

        // Verse is last in song order despite being first in the stored list.
        vi.clearAllMocks();
        fireEvent.contextMenu(bar, { clientX: 200, clientY: 10 });
        expect(screen.getByRole('button', { name: 'Move Right' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Move Left' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Move Left' }));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'reorderSection',
            payload: { sectionId: 'verse', direction: 'left' },
        });
    });

    const openIntroMenu = (color: string): void => {
        setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16, color })]);
        render(<ArrangementBar pixelsPerBeat={12} scrollX={0} />);
        fireEvent.contextMenu(screen.getByTitle('Intro'), { clientX: 50, clientY: 10 });
    };

    it('paints its colour chips in the section tone', () => {
        openIntroMenu(SECTION_COLORS[0]);

        const chip = screen.getByRole('button', { name: 'Set color sage' });

        expect(chip).not.toHaveClass('track-color-chip');
        expect(chip.style.getPropertyValue('--signal')).not.toBe('');
    });

    it('sets the section colour from a swatch called by its name and closes the menu', () => {
        openIntroMenu(SECTION_COLORS[0]);

        fireEvent.click(screen.getByRole('button', { name: 'Set color sage' }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSectionColor',
            payload: { sectionId: 's1', color: SECTION_COLORS[1] },
        });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([
        ['its stored colour', SECTION_COLORS[2], 'coral'],
        ['the colour its place gives it', '', 'blue'],
    ])('shows %s as chosen and writes nothing when it is picked again', (_case, color, chosen) => {
        openIntroMenu(color);

        const swatches = screen.getAllByRole('button', { name: /^Set color/ });
        expect(swatches.map((swatch) => swatch.getAttribute('aria-label'))).toEqual(
            ['blue', 'sage', 'coral', 'rose', 'teal', 'amber'].map((name) => `Set color ${name}`)
        );
        expect(screen.getAllByRole('button', { pressed: true })).toEqual([
            screen.getByRole('button', { name: `Set color ${chosen}` }),
        ]);

        fireEvent.click(screen.getByRole('button', { name: `Set color ${chosen}` }));

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    describe('ArrangementBar — section drag', () => {
        it('moves a section on drag-commit (body mousedown + move + up)', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const named = container.querySelectorAll('[title]');
                const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
                // Body click (clientX within section, away from edges).
                act(() => {
                    fireEvent.mouseDown(intro, { button: 0, clientX: 50 });
                });
                act(() => {
                    listeners.move(90); // +40px at 10px/beat = +4 beats
                });
                act(() => {
                    listeners.up();
                });
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'moveSection',
                    payload: { sectionId: 's1', startBeat: 4 },
                });
            } finally {
                listeners.restore();
            }
        });

        it('does not commit a move when the section did not move', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const named = container.querySelectorAll('[title]');
                const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
                act(() => {
                    fireEvent.mouseDown(intro, { button: 0, clientX: 50 });
                });
                act(() => {
                    listeners.move(50); // no net movement
                });
                act(() => {
                    listeners.up();
                });
                expect(executeUserAppAction).not.toHaveBeenCalled();
            } finally {
                listeners.restore();
            }
        });

        it('writes nothing for a drag out and back to where it was pressed', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const intro = screen.getByTitle('Intro');
                act(() => {
                    fireEvent.mouseDown(intro, { button: 0, clientX: 50 });
                });
                act(() => {
                    listeners.move(90);
                });
                // Four beats on, so the drag is live.
                expect(intro).toHaveStyle({ left: '40px' });
                act(() => {
                    listeners.move(50);
                });
                act(() => {
                    listeners.up();
                });

                expect(executeUserAppAction).not.toHaveBeenCalled();
            } finally {
                listeners.restore();
            }
        });

        it('resizes the right edge on drag-commit', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const named = container.querySelectorAll('[title]');
                const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
                // Click exactly at the right edge (endBeat 16 * 10ppb = 160px).
                act(() => {
                    fireEvent.mouseDown(intro, { button: 0, clientX: 160 });
                });
                act(() => {
                    listeners.move(210); // +50px = +5 beats → end 21
                });
                act(() => {
                    listeners.up();
                });
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 0, endBeat: 21 },
                });
            } finally {
                listeners.restore();
            }
        });

        it('resizes the left edge and enforces a 4-beat minimum duration', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const named = container.querySelectorAll('[title]');
                const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
                // Click at the left edge (0px).
                act(() => {
                    fireEvent.mouseDown(intro, { button: 0, clientX: 0 });
                });
                // Drag right by 130px (+13 beats): naive start=13, end=16.
                // 16-13 = 3 < 4-beat minimum, so clamp lastStart = end-4 = 12.
                act(() => {
                    listeners.move(130);
                });
                act(() => {
                    listeners.up();
                });
                // lastStart = end-4 = 12, lastEnd = 16.
                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 12, endBeat: 16 },
                });
            } finally {
                listeners.restore();
            }
        });

        // Drags the section named Intro at 10 px per beat, from one clientX to another.
        const dragIntro = (bounds: Pick<ArrangementSection, 'startBeat' | 'endBeat'>, fromX: number, toX: number) => {
            setSections([section({ id: 's1', name: 'Intro', ...bounds })]);
            const listeners = captureWindowListeners();
            try {
                render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                act(() => {
                    fireEvent.mouseDown(screen.getByTitle('Intro'), { button: 0, clientX: fromX });
                });
                act(() => {
                    listeners.move(toX);
                });
                act(() => {
                    listeners.up();
                });
            } finally {
                listeners.restore();
            }
        };

        it('snaps a body drag that lands between beats to the nearest whole start', () => {
            dragIntro({ startBeat: 0, endBeat: 16 }, 50, 96); // +4.6 beats

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'moveSection',
                payload: { sectionId: 's1', startBeat: 5 },
            });
        });

        it('snaps a right-edge drag to the nearest whole end and leaves a fractional start alone', () => {
            dragIntro({ startBeat: 2.5, endBeat: 16 }, 160, 214); // end 21.4

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 2.5, endBeat: 21 },
            });
        });

        it('snaps a left-edge drag to the nearest whole start and leaves the end alone', () => {
            dragIntro({ startBeat: 8, endBeat: 24 }, 80, 106); // start 10.6

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 11, endBeat: 24 },
            });
        });

        it('keeps a fractional end exactly while snapping a left-edge drag', () => {
            dragIntro({ startBeat: 8, endBeat: 24.25 }, 80, 104); // start 10.4

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 10, endBeat: 24.25 },
            });
        });

        it('leaves a section between two beats where it is for a pixel of jitter in a click', () => {
            dragIntro({ startBeat: 2.5, endBeat: 16 }, 50, 51);

            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('does not grow a section under four beats for a press on its edge', () => {
            dragIntro({ startBeat: 0, endBeat: 2 }, 20, 21);

            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        describe('short sections and off-screen edges', () => {
            afterEach(() => {
                vi.restoreAllMocks();
            });

            const dragIntroWithPreview = (
                bounds: Pick<ArrangementSection, 'startBeat' | 'endBeat'>,
                fromX: number,
                toX: number,
                expectedPreviewLeft: string
            ) => {
                setSections([section({ id: 's1', name: 'Intro', ...bounds })]);
                const listeners = captureWindowListeners();
                try {
                    render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                    const intro = screen.getByTitle('Intro');
                    act(() => {
                        fireEvent.mouseDown(intro, { button: 0, clientX: fromX });
                    });
                    act(() => {
                        listeners.move(toX);
                    });
                    expect(intro).toHaveStyle({ left: expectedPreviewLeft });
                    act(() => {
                        listeners.up();
                    });
                } finally {
                    listeners.restore();
                }
            };

            it('clamps a short [0, 2] left-edge inward drag without moving the preview before beat 0 or lengthening', () => {
                dragIntroWithPreview({ startBeat: 0, endBeat: 2 }, 0, 10, '0px');

                expect(executeUserAppAction).not.toHaveBeenCalled();
            });

            it('clamps a short [10, 12] left-edge inward drag without lengthening the section', () => {
                dragIntroWithPreview({ startBeat: 10, endBeat: 12 }, 100, 110, '100px');

                expect(executeUserAppAction).not.toHaveBeenCalled();
            });

            it('clamps a short [0, 2] right-edge inward drag without lengthening the section', () => {
                dragIntro({ startBeat: 0, endBeat: 2 }, 20, 10);

                expect(executeUserAppAction).not.toHaveBeenCalled();
            });

            it('clamps a short [10, 12] right-edge inward drag without lengthening the section', () => {
                dragIntro({ startBeat: 10, endBeat: 12 }, 120, 110);

                expect(executeUserAppAction).not.toHaveBeenCalled();
            });

            it('allows growing a short [0, 2] section outward from its right edge', () => {
                dragIntro({ startBeat: 0, endBeat: 2 }, 20, 30);

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 0, endBeat: 3 },
                });
            });

            it('allows growing a short [10, 12] section outward from its left edge', () => {
                dragIntro({ startBeat: 10, endBeat: 12 }, 100, 90);

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 9, endBeat: 12 },
                });
            });

            it('clamps a pre-existing negative-start section preview to beat 0 during a right-edge drag', () => {
                dragIntroWithPreview({ startBeat: -1, endBeat: 2 }, 20, 30, '0px');

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 0, endBeat: 3 },
                });
            });

            it('renders no resize handles for a kept section scrolled completely off either side', () => {
                vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
                setSections([section({ id: 's1', name: 'Intro', startBeat: 8, endBeat: 16 })]);
                const view = (scrollX: number) => <ArrangementBar pixelsPerBeat={10} scrollX={scrollX} />;
                const { rerender } = render(view(0));
                fireEvent.doubleClick(screen.getByTitle('Intro'));

                rerender(view(1000));
                expect(screen.queryByTestId(/^section-resize-/)).not.toBeInTheDocument();

                rerender(view(-1000));
                expect(screen.queryByTestId(/^section-resize-/)).not.toBeInTheDocument();
            });

            it('treats a scrolled-off left edge as body move while keeping the visible right edge resizable', () => {
                vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
                setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
                render(<ArrangementBar pixelsPerBeat={10} scrollX={4} />);
                const intro = screen.getByTitle('Intro');

                fireEvent.mouseMove(intro, { clientX: 0 });
                expect(intro.style.cursor).toBe('grab');

                fireEvent.mouseMove(intro, { clientX: 156 });
                expect(intro.style.cursor).toBe('col-resize');

                const moveListeners = captureWindowListeners();
                try {
                    act(() => {
                        fireEvent.mouseDown(intro, { button: 0, clientX: 0 });
                    });
                    act(() => {
                        moveListeners.move(40);
                    });
                    act(() => {
                        moveListeners.up();
                    });
                } finally {
                    moveListeners.restore();
                }

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'moveSection',
                    payload: { sectionId: 's1', startBeat: 4 },
                });

                vi.clearAllMocks();

                const resizeListeners = captureWindowListeners();
                try {
                    act(() => {
                        fireEvent.mouseDown(intro, { button: 0, clientX: 156 });
                    });
                    act(() => {
                        resizeListeners.move(176);
                    });
                    act(() => {
                        resizeListeners.up();
                    });
                } finally {
                    resizeListeners.restore();
                }

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 0, endBeat: 18 },
                });
            });

            it('treats a scrolled-off right edge as body move while keeping the visible left edge resizable', () => {
                vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
                setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 30.4 })]);
                render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const intro = screen.getByTitle('Intro');

                fireEvent.mouseMove(intro, { clientX: 299 });
                expect(intro.style.cursor).toBe('grab');

                fireEvent.mouseMove(intro, { clientX: 0 });
                expect(intro.style.cursor).toBe('col-resize');

                const moveListeners = captureWindowListeners();
                try {
                    act(() => {
                        fireEvent.mouseDown(intro, { button: 0, clientX: 299 });
                    });
                    act(() => {
                        moveListeners.move(339);
                    });
                    act(() => {
                        moveListeners.up();
                    });
                } finally {
                    moveListeners.restore();
                }

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'moveSection',
                    payload: { sectionId: 's1', startBeat: 4 },
                });

                vi.clearAllMocks();

                const resizeListeners = captureWindowListeners();
                try {
                    act(() => {
                        fireEvent.mouseDown(intro, { button: 0, clientX: 0 });
                    });
                    act(() => {
                        resizeListeners.move(20);
                    });
                    act(() => {
                        resizeListeners.up();
                    });
                } finally {
                    resizeListeners.restore();
                }

                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                    type: 'resizeSection',
                    payload: { sectionId: 's1', startBeat: 2, endBeat: 30.4 },
                });
            });
        });

        it('opens the menu for a Ctrl-press on macOS without starting a drag', () => {
            vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
            const intro = screen.getByTitle('Intro');

            fireEvent.mouseDown(intro, { button: 0, ctrlKey: true, clientX: 50 });
            fireEvent.contextMenu(intro, { button: 0, ctrlKey: true, clientX: 50, clientY: 10 });
            fireEvent.mouseMove(window, { clientX: 90 });
            fireEvent.mouseUp(window);

            expect(screen.getByRole('menu')).toHaveTextContent('Rename…');
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('ignores a non-primary-button mousedown on a section', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const named = container.querySelectorAll('[title]');
                const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
                act(() => {
                    fireEvent.mouseDown(intro, { button: 2, clientX: 50 });
                });
                act(() => {
                    listeners.move(90);
                });
                act(() => {
                    listeners.up();
                });
                expect(executeUserAppAction).not.toHaveBeenCalled();
            } finally {
                listeners.restore();
            }
        });
    });

    describe('ArrangementBar — long press', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const touch = { pointerType: 'touch', pointerId: 7, button: 0 };

        const renderIntro = (): HTMLElement => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            render(<ArrangementBar pixelsPerBeat={2} scrollX={0} />);
            return screen.getByTitle('Intro');
        };

        const holdFor = (ms: number): void => {
            act(() => {
                vi.advanceTimersByTime(ms);
            });
        };

        it('opens a section’s menu after a held press that jitters 8px, and abandons its drag', () => {
            const intro = renderIntro();

            // A pen emits its mouse press at contact, so a drag is armed while the press is held.
            fireEvent.pointerDown(intro, { ...touch, pointerType: 'pen', clientX: 20, clientY: 10 });
            fireEvent.mouseDown(intro, { button: 0, clientX: 20 });
            fireEvent.pointerMove(window, { ...touch, clientX: 28, clientY: 10 });
            fireEvent.mouseMove(window, { clientX: 28 });
            holdFor(500);

            expect(screen.getByRole('menu')).toHaveTextContent('Rename…');
            fireEvent.mouseMove(window, { clientX: 60 });
            fireEvent.mouseUp(window);
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(intro).toHaveStyle({ opacity: '1' });
        });

        it('asks for the pressed one of two overlapping sections', () => {
            setSections([
                section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 }),
                section({ id: 's2', name: 'Verse', startBeat: 8, endBeat: 24 }),
            ]);
            render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);

            // Both sections span 100px, and the first in the list is Intro.
            fireEvent.pointerDown(screen.getByTitle('Verse'), { ...touch, clientX: 100, clientY: 10 });
            holdFor(500);
            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'removeSection',
                payload: { sectionId: 's2' },
            });
        });

        it('lets nothing the browser emulates afterwards drag, rename or open a second menu', () => {
            const intro = renderIntro();
            fireEvent.pointerDown(intro, { ...touch, clientX: 20, clientY: 10 });
            holdFor(500);
            const menu = screen.getByRole('menu');

            fireEvent.mouseDown(intro, { button: 0, clientX: 20 });
            fireEvent.mouseMove(window, { clientX: 60 });
            fireEvent.mouseUp(window);
            fireEvent.doubleClick(intro);
            fireEvent.contextMenu(intro, { clientX: 25, clientY: 12 });

            expect(screen.getAllByRole('menu')).toEqual([menu]);
            expect(menu).toHaveStyle({ left: '20px' });
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('opens one menu when the platform asks for it before the timer does', () => {
            const intro = renderIntro();
            fireEvent.pointerDown(intro, { ...touch, clientX: 20, clientY: 10 });

            fireEvent.contextMenu(intro, { clientX: 25, clientY: 12 });
            holdFor(500);

            expect(screen.getByRole('menu')).toHaveStyle({ left: '25px' });
        });

        it('is cancelled by a drag past the tolerance', () => {
            const intro = renderIntro();
            fireEvent.pointerDown(intro, { ...touch, clientX: 20, clientY: 10 });

            fireEvent.pointerMove(window, { ...touch, clientX: 29, clientY: 10 });
            holdFor(500);

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });

        it('offers a section at the pressed beat on the empty part of the bar', () => {
            renderIntro();
            const bar = screen.getByRole('region', { name: 'Arrangement sections' });

            fireEvent.pointerDown(bar, { ...touch, clientX: 101, clientY: 10 });
            holdFor(500);
            fireEvent.click(screen.getByRole('button', { name: 'Add Section' }));

            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'addSection',
                payload: { startBeat: 50, endBeat: 66, name: 'New Section' },
            });
        });

        it('keeps the open menu for a press held inside it', () => {
            const intro = renderIntro();
            fireEvent.contextMenu(intro, { clientX: 25, clientY: 12 });
            const menu = screen.getByRole('menu');

            fireEvent.pointerDown(screen.getByRole('button', { name: 'Rename…' }), {
                ...touch,
                clientX: 100,
                clientY: 60,
            });
            holdFor(500);

            expect(screen.getAllByRole('menu')).toEqual([menu]);
            expect(menu).toHaveStyle({ left: '25px' });
        });

        it('opens nothing for a press held on the name field', () => {
            const intro = renderIntro();
            fireEvent.doubleClick(intro);

            fireEvent.pointerDown(screen.getByRole('textbox'), { ...touch, clientX: 20, clientY: 10 });
            holdFor(500);

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(screen.getByRole('textbox')).toBeInTheDocument();
        });
    });

    describe('ArrangementBar — hover edge & resize observer', () => {
        it('sets a col-resize cursor when hovering near a section edge, and clears it on leave', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
            const named = container.querySelectorAll('[title]');
            const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
            // Hover over the right edge (endBeat 16 * 10ppb = 160px local).
            fireEvent.mouseMove(intro, { clientX: 160 });
            expect(intro.style.cursor).toBe('col-resize');
            // Mouse leave clears the hover for this section.
            fireEvent.mouseLeave(intro);
            expect(intro.style.cursor).toBe('grab');
        });

        it('keeps the grab cursor while hovering over the section body', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const { container } = render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
            const named = container.querySelectorAll('[title]');
            const intro = Array.from(named).find((el) => el.getAttribute('title') === 'Intro') as HTMLElement;
            fireEvent.mouseMove(intro, { clientX: 80 });
            expect(intro.style.cursor).toBe('grab');
        });

        it('takes no edge hover from a mouse move during a drag, so the release leaves the grab cursor', () => {
            setSections([section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 })]);
            const listeners = captureWindowListeners();
            try {
                render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
                const intro = screen.getByTitle('Intro');
                act(() => {
                    fireEvent.mouseDown(intro, { button: 0, clientX: 50 });
                });
                act(() => {
                    listeners.move(90);
                });
                expect(intro.style.cursor).toBe('grabbing');
                act(() => {
                    fireEvent.mouseMove(intro, { clientX: 160 });
                });
                expect(intro.style.cursor).toBe('grabbing');
                act(() => {
                    listeners.up();
                });
                expect(intro.style.cursor).toBe('grab');
            } finally {
                listeners.restore();
            }
        });
    });

    describe('ArrangementBar — boxes', () => {
        const mockBarWidth = (width: number): void => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 21));
        };

        const renderSections = (sections: ArrangementSection[], scrollX = 0): void => {
            setSections(sections);
            render(<ArrangementBar pixelsPerBeat={10} scrollX={scrollX} />);
        };

        const intro = section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 16 });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('parts neighbouring sections by one pixel', () => {
            renderSections([intro, section({ id: 's2', name: 'Verse', startBeat: 16, endBeat: 32 })]);

            expect(screen.getByTitle('Intro')).toHaveStyle({ left: '0px', width: '159px' });
            expect(screen.getByTitle('Verse')).toHaveStyle({ left: '160px' });
        });

        it('gives a section without a colour the palette colour of its place in the list', () => {
            renderSections([intro, section({ id: 's2', name: 'Verse', startBeat: 16, endBeat: 32 })]);

            expect(screen.getByTitle('Verse').style.getPropertyValue('--signal')).toBe(
                liftSignalColor(SECTION_COLORS[1])
            );
        });

        it.each([
            ['both edges in view', 300, 0, ['section-resize-start', 'section-resize-end']],
            ['the start scrolled off', 300, 20, ['section-resize-end']],
            ['the end past the view', 100, 0, ['section-resize-start']],
        ])('has resize handles only for the edges in view, with %s', (_case, width, scrollX, handles) => {
            mockBarWidth(width);

            renderSections([intro], scrollX);

            const drawn = screen.getAllByTestId(/^section-resize-/).map((handle) => handle.dataset.testid);
            expect(drawn).toEqual(handles);
        });

        it('keeps an outline in forced colours and a full-strength ring on the section button', () => {
            renderSections([intro]);

            const button = screen.getByRole('button', { name: /^Intro/ });

            expect(button).toHaveClass('outline-hidden', 'focus-visible:-outline-offset-2', 'focus-visible:ring-ring');
            expect(button).not.toHaveClass('outline-none');
        });

        it('keeps an edge on a section under forced colours, inside the box that clips it', () => {
            renderSections([intro]);

            expect(screen.getByRole('button', { name: /^Intro/ })).toHaveClass(
                ...FILLED_SHAPE_EDGE_CLASS_NAME.split(' '),
                'forced-colors:-outline-offset-1'
            );
        });
    });

    describe('ArrangementBar — name field', () => {
        const rename = (bounds: Pick<ArrangementSection, 'startBeat' | 'endBeat'>): HTMLElement => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
            setSections([section({ id: 's1', name: 'Intro', ...bounds })]);
            render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
            fireEvent.doubleClick(screen.getByTitle('Intro'));
            return screen.getByRole('textbox', { name: 'Section name' });
        };

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('keeps the section being named drawn out of view, and no other out of view', () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
            setSections([
                section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 8 }),
                section({ id: 's2', name: 'Verse', startBeat: 8, endBeat: 16 }),
                section({ id: 's3', name: 'Outro', startBeat: 16, endBeat: 24 }),
            ]);
            const view = (scrollX: number) => <ArrangementBar pixelsPerBeat={10} scrollX={scrollX} />;
            const { rerender } = render(view(0));
            fireEvent.doubleClick(screen.getByTitle('Verse'));

            rerender(view(1000));

            expect(screen.getByRole('textbox', { name: 'Section name' })).toHaveValue('Verse');
            expect(screen.queryByTitle('Outro')).not.toBeInTheDocument();
        });

        it.each(['Enter', 'Escape'])('leaves %s to an input method that is composing', (key) => {
            const field = rename({ startBeat: 0, endBeat: 16 });
            fireEvent.change(field, { target: { value: 'Verse' } });

            fireEvent.keyDown(field, { key, isComposing: true });

            expect(field).toBeInTheDocument();
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('takes the text direction from the name', () => {
            expect(rename({ startBeat: 0, endBeat: 16 })).toHaveAttribute('dir', 'auto');
        });

        it.each([
            // The field's place is counted from its box, which starts at 0px and at 280px.
            ['in the middle of the view', { startBeat: 0, endBeat: 4 }, '0px'],
            ['at the right edge of the view', { startBeat: 28, endBeat: 30 }, '-124px'],
        ])('widens a narrow section’s field to 144px within the view, %s', (_case, bounds, left) => {
            const field = rename(bounds);

            expect(field).toHaveStyle({ width: '144px', left });
        });

        it('leaves the field of a wide section to fill its box', () => {
            const field = rename({ startBeat: 0, endBeat: 16 });

            expect(field.style.width).toBe('');
            expect(field.style.left).toBe('');
        });

        it('leaves right-click in the field to the browser text menu without opening the section menu', () => {
            const field = rename({ startBeat: 0, endBeat: 16 });
            fireEvent.change(field, { target: { value: 'Chorus' } });

            const event = createEvent.contextMenu(field);
            fireEvent(field, event);

            expect(event.defaultPrevented).toBe(false);
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(field).toBeInTheDocument();
            expect(field).toHaveFocus();
            expect(field).toHaveValue('Chorus');
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('still opens the section menu when right-clicking another section while renaming', () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 21));
            setSections([
                section({ id: 's1', name: 'Intro', startBeat: 0, endBeat: 12 }),
                section({ id: 's2', name: 'Verse', startBeat: 12, endBeat: 24 }),
            ]);
            render(<ArrangementBar pixelsPerBeat={10} scrollX={0} />);
            fireEvent.doubleClick(screen.getByTitle('Intro'));

            fireEvent.contextMenu(screen.getByTitle('Verse'), { clientX: 160, clientY: 10 });

            expect(screen.getByRole('menu')).toHaveTextContent('Rename…');
        });
    });
});

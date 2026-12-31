/**
 * The key rail's labels must sit beside the note rows they name. The rail
 * labels and the canvas click hit-test both derive row positions from
 * `getPianoRollRowTop` / `getPianoRollRowAtY`, and the canvas places its row
 * origin at `getPianoRollRowTop(0)`. jsdom has no layout, so the rail is
 * asserted on the top/height values the component sets. Runs against the real
 * `pianoRollConstants`: specs that replace it with probe values could not
 * observe a label drifting off the real row grid.
 *
 * Regression: the rail was a flex column of height-only labels. Stretched to a
 * dock shorter than the roll, flex shrank the ruler header to its border and
 * every label to its text height (16px -> 15px), so a label drifted a pixel per
 * row off the canvas row and a click on "G5" created an A5.
 */
import { act, cleanup, render, fireEvent, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { bareClipEditor } from '../../../../__tests__/pianoRollEditor';
import {
    ROW_HEIGHT,
    RULER_HEIGHT,
    getPianoRollContentHeight,
    getPianoRollRowAtY,
    getPianoRollRowTop,
    getVisiblePitches,
} from '../../../helpers/pianoRollConstants';
import { usePianoRollInteractions } from '../../../hooks/usePianoRollInteractions';
import { PianoRoll } from '../PianoRoll';

const { midiState, trackState, projectState } = vi.hoisted(() => ({
    midiState: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    trackState: { tracks: [], selectedTrackId: null },
    projectState: { keyRoot: 0, scaleName: 'chromatic' },
}));

vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return midiState;
        },
        getSnapshot: () => midiState,
        subscribe: vi.fn(() => () => {}),
        subscribeReact: vi.fn(() => () => {}),
    },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return trackState;
        },
        getSnapshot: () => trackState,
        subscribe: vi.fn(() => () => {}),
        subscribeReact: vi.fn(() => () => {}),
    },
}));

vi.mock('#/infra/store/useStore', async () => {
    const { projectStore } = await import('#/modules/Project/stores');
    return {
        useStore: vi.fn((store: { value: unknown }, fallback?: unknown) =>
            store === projectStore ? projectState : (fallback ?? store.value)
        ),
    };
});

vi.mock('../../../hooks/usePianoRollRenderer', () => ({
    usePianoRollRenderer: vi.fn(() => vi.fn()),
}));

vi.mock('../../../hooks/usePianoRollInteractions', () => ({
    usePianoRollInteractions: vi.fn(() => ({
        handleMouseDown: vi.fn(),
        handleMouseMove: vi.fn(),
        handleMouseUp: vi.fn(),
        handleDoubleClick: vi.fn(),
        handleKeyDown: vi.fn(),
        handleContextMenu: vi.fn(),
        ctxMenu: null,
        setCtxMenu: vi.fn(),
        hoverCursor: 'crosshair',
    })),
}));

vi.mock('../PianoRollToolbar', () => ({
    PianoRollToolbar: ({
        onToggleFolded,
        onRowHeightChange,
    }: {
        onToggleFolded: () => void;
        onRowHeightChange: (height: number) => void;
    }) => (
        <>
            <button type="button" onClick={onToggleFolded}>
                fold
            </button>
            <button type="button" onClick={() => onRowHeightChange(32)}>
                large rows
            </button>
            <button type="button" onClick={() => onRowHeightChange(8)}>
                small rows
            </button>
        </>
    ),
}));

vi.mock('../PianoRollContextMenu', () => ({
    PianoRollContextMenu: () => <div />,
}));

vi.mock('../../AutomationLane/NotePropertyLane', () => ({
    NotePropertyLane: () => <div />,
}));

const props = {
    editor: bareClipEditor,
    clipId: 'clip-1',
    trackId: 'track-1',
    selectedNoteIds: new Set<string>(),
    onSelectedNoteIdsChange: vi.fn(),
};

const renderRoll = (): { rail: HTMLElement; scroller: HTMLElement } => {
    const { container } = render(<PianoRoll {...props} />);
    const canvas = container.querySelector('canvas');
    const rail = canvas?.parentElement?.previousElementSibling;
    const scroller = rail?.parentElement;
    if (!(rail instanceof HTMLElement) || !(scroller instanceof HTMLElement)) {
        throw new TypeError('piano roll key rail not found beside the canvas');
    }
    return { rail, scroller };
};

const pxOf = (value: string): number => Number.parseFloat(value);

const keyOf = (rail: HTMLElement, pitch: number): HTMLElement => {
    const key = rail.querySelector(`[data-pitch="${pitch}"]`);
    if (!(key instanceof HTMLElement)) {
        throw new TypeError(`no key for pitch ${pitch}`);
    }
    return key;
};

const expectLabelBesideRow = (label: HTMLElement, pitch: number, visiblePitches: number[]): void => {
    const row = visiblePitches.indexOf(pitch);
    expect(label.classList.contains('absolute')).toBe(true);
    expect(pxOf(label.style.top)).toBe(getPianoRollRowTop(row));
    expect(pxOf(label.style.height)).toBe(ROW_HEIGHT);
    // The label's centre is a click on the canvas row that creates this pitch.
    const centerY = pxOf(label.style.top) + pxOf(label.style.height) / 2;
    const rowAtCenter = getPianoRollRowAtY(centerY, visiblePitches.length);
    expect(rowAtCenter === null ? null : visiblePitches[rowAtCenter]).toBe(pitch);
};

describe('PianoRoll key rail geometry', () => {
    it('scales the rail and canvas together while preserving the visible row and horizontal scroll', () => {
        const { rail, scroller } = renderRoll();
        const canvas = screen.getByLabelText('Piano roll editor');
        Object.defineProperty(scroller, 'scrollHeight', { value: 5000, configurable: true });
        Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true });
        scroller.scrollTop = 67 * 16 + 15;
        scroller.scrollLeft = 120;
        fireEvent.click(screen.getByText('large rows'));
        expect(scroller.scrollTop).toBe(67 * 32 + 30);
        expect(scroller.scrollLeft).toBe(120);
        expect(pxOf(rail.style.height)).toBe(18 + 128 * 32);
        expect(pxOf(canvas.style.height)).toBe(18 + 128 * 32);
        scroller.scrollTop = 67 * 32 + 31;
        fireEvent.click(screen.getByText('small rows'));
        expect(scroller.scrollTop).toBe(67 * 8 + 7);
        expect(pxOf(rail.style.height)).toBe(18 + 128 * 8);
        expect(pxOf(canvas.style.height)).toBe(18 + 128 * 8);
    });

    it.each([
        { button: 'large rows', rowHeight: 32 },
        { button: 'small rows', rowHeight: 8 },
    ])('keeps the pitch at the ruler edge when zooming to $rowHeight px rows', ({ button, rowHeight }) => {
        const { scroller } = renderRoll();
        Object.defineProperty(scroller, 'scrollHeight', { value: 5000, configurable: true });
        Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true });
        const visiblePitches = getVisiblePitches('chromatic', 0, false);
        const pitchAtRulerEdge = (height: number): number | undefined => {
            const row = getPianoRollRowAtY(scroller.scrollTop + RULER_HEIGHT, visiblePitches.length, height);
            return visiblePitches[row ?? -1];
        };
        scroller.scrollTop = 69 * 16 + 1;
        const before = pitchAtRulerEdge(16);

        fireEvent.click(screen.getByText(button));

        expect(pitchAtRulerEdge(rowHeight)).toBe(before);
    });

    it('places each key label on the canvas row of its pitch and sizes the rail to the canvas', () => {
        projectState.scaleName = 'chromatic';
        projectState.keyRoot = 0;
        const visiblePitches = getVisiblePitches('chromatic', 0, false);
        const { rail } = renderRoll();

        // G5 = pitch 79, the key from the reported defect; the others pin
        // the first row, a mid row and the last row.
        for (const pitch of [127, 84, 83, 79, 60, 24, 21, 0]) {
            expectLabelBesideRow(keyOf(rail, pitch), pitch, visiblePitches);
        }
        expect(keyOf(rail, 120).textContent).toBe('C9');
        expect(keyOf(rail, 60).textContent).toBe('C4');
        expect(keyOf(rail, 0).textContent).toBe('C-1');
        expect(pxOf(rail.style.height)).toBe(getPianoRollContentHeight(visiblePitches.length));
    });

    it('names only C in the chromatic scale, and the root as well in a narrower one', () => {
        projectState.keyRoot = 2;
        projectState.scaleName = 'chromatic';
        const chromatic = renderRoll();
        expect(keyOf(chromatic.rail, 60).textContent).toBe('C4');
        expect(keyOf(chromatic.rail, 62).textContent).toBe('');

        cleanup();
        projectState.scaleName = 'major';
        const { rail } = renderRoll();
        expect(keyOf(rail, 60).textContent).toBe('C4');
        expect(keyOf(rail, 62).textContent).toBe('D4');
        expect(keyOf(rail, 64).textContent).toBe('');
    });

    it('names the key of the pointed row, and keeps the keys out of the accessible tree', () => {
        projectState.scaleName = 'chromatic';
        projectState.keyRoot = 0;
        const { rail } = renderRoll();
        const lastCall = vi.mocked(usePianoRollInteractions).mock.lastCall;
        if (lastCall === undefined) {
            throw new TypeError('the roll did not use the interactions hook');
        }
        const pointed = lastCall[0].pointed;
        expect(rail.getAttribute('aria-hidden')).toBe('true');
        expect(within(rail).queryByText('C#4')).toBeNull();

        act(() => {
            pointed.set({ pitch: 61, noteId: null });
        });
        const name = within(rail).getByText('C#4');
        expect(name.classList.contains('piano-key-name-on-black')).toBe(true);
        expect(name.parentElement?.style.top).toBe(`${getPianoRollRowTop(127 - 61)}px`);

        act(() => {
            pointed.set(null);
        });
        expect(within(rail).queryByText('C#4')).toBeNull();
    });

    it('forgets the pointed row when the roll scrolls under a resting pointer', () => {
        projectState.scaleName = 'chromatic';
        projectState.keyRoot = 0;
        const { rail, scroller } = renderRoll();
        const lastCall = vi.mocked(usePianoRollInteractions).mock.lastCall;
        if (lastCall === undefined) {
            throw new TypeError('the roll did not use the interactions hook');
        }
        const pointed = lastCall[0].pointed;
        act(() => {
            pointed.set({ pitch: 61, noteId: null });
        });
        expect(within(rail).queryByText('C#4')).not.toBeNull();

        scroller.scrollTop = 300;
        fireEvent.scroll(scroller);

        expect(within(rail).queryByText('C#4')).toBeNull();
    });

    it('takes the rail edge off so the keys keep their width and the first bar line shows', () => {
        const { rail } = renderRoll();

        expect(rail.classList.contains('border-r')).toBe(false);
        expect(rail.className).not.toContain('shadow-[');
    });

    it('draws the focus line of the grid around the whole recess, over the keys and ruler', () => {
        const { scroller } = renderRoll();
        const recess = scroller.parentElement;
        const canvas = screen.getByLabelText('Piano roll editor');

        expect(recess?.contains(canvas)).toBe(true);
        expect(recess).toHaveClass(
            'relative',
            'after:pointer-events-none',
            'after:absolute',
            'after:inset-0',
            'after:z-20',
            'has-[canvas:focus-visible]:after:outline-1',
            'has-[canvas:focus-visible]:after:-outline-offset-1',
            'has-[canvas:focus-visible]:after:outline-border-focus'
        );
        expect(scroller).toHaveClass('overflow-auto');
    });

    it('pins the ruler header to the top at the ruler height so it cannot shrink', () => {
        projectState.scaleName = 'chromatic';
        const { rail } = renderRoll();
        const header = rail.firstElementChild;
        if (!(header instanceof HTMLElement)) {
            throw new TypeError('ruler header missing');
        }
        expect(header.classList.contains('sticky')).toBe(true);
        expect(header.classList.contains('top-0')).toBe(true);
        expect(pxOf(header.style.height)).toBe(RULER_HEIGHT);
    });

    it('keeps the ruler canvas in view above the note canvas without taking the pointer', () => {
        renderRoll();
        const canvas = screen.getByLabelText('Piano roll editor');
        const ruler = canvas.nextElementSibling;
        if (!(ruler instanceof HTMLCanvasElement)) {
            throw new TypeError('ruler canvas missing');
        }
        expect(ruler.getAttribute('aria-hidden')).toBe('true');
        expect(ruler.classList.contains('sticky')).toBe(true);
        expect(ruler.classList.contains('top-0')).toBe(true);
        expect(ruler.classList.contains('pointer-events-none')).toBe(true);
        expect(pxOf(ruler.style.height)).toBe(RULER_HEIGHT);
        expect(pxOf(ruler.style.left)).toBe(pxOf(canvas.style.left));
    });

    it('keeps every label on its row after the roll scrolls vertically', () => {
        projectState.scaleName = 'chromatic';
        const visiblePitches = getVisiblePitches('chromatic', 0, false);
        const { rail, scroller } = renderRoll();
        const g5 = keyOf(rail, 79);
        const topBefore = g5.style.top;

        scroller.scrollTop = 300;
        fireEvent.scroll(scroller);

        expect(g5.style.top).toBe(topBefore);
        expectLabelBesideRow(g5, 79, visiblePitches);
    });

    it('re-derives label rows when folding to the scale drops pitches', () => {
        projectState.scaleName = 'major';
        projectState.keyRoot = 0;
        const { rail } = renderRoll();
        fireEvent.click(screen.getByText('fold'));

        const folded = getVisiblePitches('major', 0, true);
        expect(folded.length).toBeLessThan(getVisiblePitches('major', 0, false).length);
        expect(pxOf(rail.style.height)).toBe(getPianoRollContentHeight(folded.length));
        // F#5 (pitch 78) is out of C major: no key, and G5 moved up a row.
        expect(rail.querySelector('[data-pitch="78"]')).toBeNull();
        expectLabelBesideRow(keyOf(rail, 79), 79, folded);
    });
});

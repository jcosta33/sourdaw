import { type ReactElement, use, useState } from 'react';

import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { dispatchCanvasEditorCommand } from '#/modules/CommandInterface/useCases';
import {
    setNoteVelocity,
    setNotePressure,
    setNoteSlide,
    setNotePitchBend,
    toggleStepRecordingForClip,
} from '#/modules/MIDI/useCases';

import { bareClipEditor } from '../../../../__tests__/pianoRollEditor';
import { usePianoRollInteractions } from '../../../hooks/usePianoRollInteractions';
import { usePianoRollRenderer } from '../../../hooks/usePianoRollRenderer';
import { ClipReceivingContext } from '../ClipReceivingContext';
import { type ClipReceiving } from '../ClipSlot';
import { PianoRoll } from '../PianoRoll';

const { toolbarPropsRef, notePropertyLanePropsRef, contextMenuPropsRef } = vi.hoisted(() => ({
    toolbarPropsRef: { current: null as Record<string, unknown> | null },
    notePropertyLanePropsRef: { current: null as Record<string, unknown> | null },
    contextMenuPropsRef: { current: null as Record<string, unknown> | null },
}));
const pianoRollStoreState = vi.hoisted(() => ({
    midi: {
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    },
    tracks: {
        tracks: [] as Array<{ id: string; devices: Array<{ type: string }>; clips: Array<Record<string, unknown>> }>,
        selectedTrackId: null,
    },
    takes: { lanes: [] as Array<Record<string, unknown>> },
}));

type NotePropertyLaneCapturedProps = {
    getValue: (note: { velocity?: number; pressure?: number; slide?: number; pitchBend?: number }) => number;
    setValue: (clipId: string, noteId: string, value: number) => void;
};

/** Stands in for the clip slot, and says what the roll provides around it. */
function ReceivingProbe({ onRead }: { onRead: (receiving: ClipReceiving | undefined) => void }): null {
    onRead(use(ClipReceivingContext));
    return null;
}

function invokeToolbarHandler<TArgs extends unknown[]>(name: string, ...args: TArgs): void {
    const handler = toolbarPropsRef.current?.[name];
    if (typeof handler !== 'function') {
        throw new TypeError(`Expected toolbar prop "${name}" to be a function`);
    }
    (handler as (...handlerArgs: TArgs) => void)(...args);
}

vi.mock('#/utils/Styles/cn', () => ({
    cn: (...inputs: (string | undefined | null | false | Record<string, boolean>)[]) => {
        const classes: string[] = [];
        for (const input of inputs) {
            if (typeof input === 'string') {
                classes.push(input);
            } else if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
                for (const [key, value] of Object.entries(input)) {
                    if (value) {
                        classes.push(key);
                    }
                }
            }
        }
        return classes.join(' ');
    },
}));

vi.mock('#/modules/MIDI/stores', async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
        midiStore: {
            get value() {
                return pianoRollStoreState.midi;
            },
            getSnapshot: () => pianoRollStoreState.midi,
            subscribe: vi.fn(() => () => {}),
            subscribeReact: vi.fn(() => () => {}),
        },
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
        trackStore: {
            get value() {
                return pianoRollStoreState.tracks;
            },
            getSnapshot: () => pianoRollStoreState.tracks,
            subscribe: vi.fn(() => () => {}),
            subscribeReact: vi.fn(() => () => {}),
        },
        takeLaneStore: {
            get value() {
                return pianoRollStoreState.takes;
            },
            getSnapshot: () => pianoRollStoreState.takes,
            subscribe: vi.fn(() => () => {}),
            subscribeReact: vi.fn(() => () => {}),
        },
    };
});

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(<TData,>(store: { value: TData | null }, fallback?: TData) => fallback ?? store.value),
}));

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    setNoteVelocity: vi.fn(),
    setNotePressure: vi.fn(),
    setNoteSlide: vi.fn(),
    setNotePitchBend: vi.fn(),
    setStepRecordBeat: vi.fn(),
    toggleStepRecordingForClip: vi.fn(),
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    setProjectKeyRoot: vi.fn(),
    setProjectScaleName: vi.fn(),
}));

vi.mock('../../../hooks/usePianoRollRenderer', () => ({
    usePianoRollRenderer: vi.fn(() => vi.fn()),
}));

vi.mock('../../../hooks/usePianoRollInteractions', () => ({
    usePianoRollInteractions: vi.fn(() => ({
        handleMouseDown: vi.fn(),
        handleMouseMove: vi.fn(),
        handleMouseUp: vi.fn(),
        handleMouseLeave: vi.fn(),
        cancelLasso: vi.fn(),
        handleDoubleClick: vi.fn(),
        handleKeyDown: vi.fn(),
        handleContextMenu: vi.fn(),
        ctxMenu: null,
        setCtxMenu: vi.fn(),
        hoverCursor: 'crosshair',
    })),
}));

// The note list opens from Options, so the stand-in row carries the one control the list returns the focus to.
vi.mock('../PianoRollToolbar', () => ({
    PianoRollToolbar: (props: {
        optionsRef: React.Ref<HTMLButtonElement>;
        onOpenNavigator: () => void;
        clipSlot: React.ReactNode;
    }) => {
        toolbarPropsRef.current = props;
        return (
            <div data-testid="toolbar">
                {props.clipSlot}
                <button type="button" ref={props.optionsRef} onClick={props.onOpenNavigator}>
                    Note navigator
                </button>
            </div>
        );
    },
}));

vi.mock('../PianoRollContextMenu', () => ({
    PianoRollContextMenu: (props: Record<string, unknown>) => {
        contextMenuPropsRef.current = props;
        return <div data-testid="context-menu" />;
    },
}));

vi.mock('../../AutomationLane/NotePropertyLane', () => ({
    NotePropertyLane: (props: Record<string, unknown>) => {
        notePropertyLanePropsRef.current = props;
        return <div data-testid="note-property-lane" />;
    },
}));

// Whole-module mock: deliberately fake, test-friendly constants (distinct
// from the real ROW_HEIGHT/RULER_HEIGHT, a fixed visible-pitches list) so the
// bulk of this file's assertions don't depend on real scale/geometry math.
// `getPianoRollExtentBeats` is stubbed only so PianoRoll's render doesn't
// crash calling it — its numeric output is NOT asserted anywhere in this
// file. The real extent rule (rounding, trailing room, the actual GRID_BEATS
// floor) is asserted against the real module; duplicating that math here with
// fake inputs would just be a second copy of the same defect risk.
vi.mock('../../../helpers/pianoRollConstants', () => ({
    NOTE_NAMES: ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'],
    GRID_BEATS: 256,
    ROW_HEIGHT: 24,
    RULER_HEIGHT: 28,
    PITCH_RAIL_WIDTH: 40,
    EMPTY_NOTES: [],
    getVisiblePitches: vi.fn(() => [60, 61, 62, 63, 64]),
    getPianoRollExtentBeats: vi.fn(() => 256),
    getPianoRollContentHeight: (rowCount: number) => 28 + rowCount * 24,
    getPianoRollRowTop: (row: number) => 28 + row * 24,
}));

vi.mock('#/components/daw/DawGridHeaderCell', () => ({
    DawGridHeaderCell: ({
        children,
        className,
        style,
    }: {
        children?: React.ReactNode;
        className?: string;
        style?: React.CSSProperties;
    }) => (
        <div className={className} style={style}>
            {children}
        </div>
    ),
}));

vi.mock('#/components/daw/DawSideRail', () => ({
    DawSideRail: ({ children, className }: { children: React.ReactNode; className?: string }) => (
        <div className={className}>{children}</div>
    ),
}));

describe('PianoRoll', () => {
    const defaultProps = {
        editor: bareClipEditor,
        clipId: 'clip-1',
        trackId: 'track-1',
        selectedNoteIds: new Set<string>(),
        onSelectedNoteIdsChange: vi.fn(),
    };

    const activateExpressionLane = (lane: 'velocity' | 'pressure' | 'slide' | 'pitchBend'): void => {
        act(() => {
            invokeToolbarHandler('onActiveExpressionLaneChange', lane);
        });
    };

    beforeEach(() => {
        vi.clearAllMocks();
        pianoRollStoreState.midi.notesByClipId = {};
        pianoRollStoreState.tracks = { tracks: [], selectedTrackId: null };
        pianoRollStoreState.takes = { lanes: [] };
        toolbarPropsRef.current = null;
        notePropertyLanePropsRef.current = null;
        contextMenuPropsRef.current = null;
    });

    it('should render without crashing', () => {
        render(<PianoRoll {...defaultProps} />);
        expect(screen.getByTestId('toolbar')).toBeInTheDocument();
    });

    it('exposes the same take-projected notes to the canvas and note navigator', () => {
        // Two passes of a loop [0, 4) recording, each comped over one loop of the looping clip. Live
        // reads the second region from a pass past the second pass's row and wraps it into the loop.
        pianoRollStoreState.tracks = {
            tracks: [
                {
                    id: 'track-1',
                    devices: [],
                    clips: [
                        {
                            id: 'clip-1',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 8,
                            loopEnabled: true,
                            loopLength: 4,
                        },
                    ],
                },
            ],
            selectedTrackId: null,
        };
        const first = {
            id: 'original-first',
            pitch: 60,
            startBeat: 5.5,
            duration: 1,
            velocity: 90,
            recordingPassIndex: 0,
        };
        const second = {
            id: 'original-second',
            pitch: 62,
            startBeat: 9.5,
            duration: 1,
            velocity: 80,
            recordingPassIndex: 1,
        };
        const source = {
            sourceClipId: 'source',
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: [first, second] },
                controlChanges: { present: true, value: [] },
                pitchBends: { present: true, value: [] },
            },
        };
        pianoRollStoreState.takes = {
            lanes: [
                {
                    id: 'lane',
                    trackId: 'track-1',
                    takes: [
                        {
                            id: 'first',
                            clipId: 'clip-1',
                            name: 'First',
                            selected: true,
                            startBeat: 0,
                            endBeat: 8,
                            recordingPassIndex: 0,
                            midiSource: { ...source, sourceEntryBeat: 5, sourceEndBeat: 9 },
                        },
                        {
                            id: 'second',
                            clipId: 'clip-1',
                            name: 'Second',
                            selected: false,
                            startBeat: 0,
                            endBeat: 8,
                            recordingPassIndex: 1,
                            midiSource: { ...source, sourceEntryBeat: 9, sourceEndBeat: 13 },
                        },
                    ],
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'first' },
                        { startBeat: 4, endBeat: 8, takeId: 'second' },
                    ],
                },
            ],
        };
        pianoRollStoreState.midi.notesByClipId = { 'clip-1': [first, second] };
        render(<PianoRoll {...defaultProps} />);
        const interactionArgs = vi.mocked(usePianoRollInteractions).mock.calls.at(-1)?.[0];
        const rendererArgs = vi.mocked(usePianoRollRenderer).mock.calls.at(-1)?.[0];
        expect(interactionArgs?.notes.map((note) => [note.pitch, note.startBeat])).toEqual([
            [60, 0.5],
            [62, 4.5],
        ]);
        expect(rendererArgs?.notes.map((note) => note.id)).toEqual(interactionArgs?.notes.map((note) => note.id));
        expect(
            interactionArgs?.takeProjections?.get('clip-1')?.ownersByViewId.get(interactionArgs.notes[1]!.id)?.row
        ).toEqual(second);

        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));
        const list = screen.getByRole('listbox', { name: 'Piano roll notes' });
        const secondOption = screen.getByRole('option', { name: 'D4, starts at clip beat 4.5, duration 1 beat' });
        fireEvent.keyDown(list, { key: 'End' });
        expect(list).toHaveAttribute('aria-activedescendant', secondOption.id);
        fireEvent.keyDown(list, { key: 'Enter' });
        expect(defaultProps.onSelectedNoteIdsChange).toHaveBeenLastCalledWith(
            new Set([interactionArgs?.notes[1]?.id]),
            [
                {
                    clipId: 'clip-1',
                    projection: expect.objectContaining({
                        ownersByViewId: interactionArgs?.takeProjections?.get('clip-1')?.ownersByViewId,
                    }),
                },
            ]
        );
        const canvas = screen.getByLabelText('Piano roll editor');
        expect(screen.queryByRole('listbox', { name: 'Piano roll notes' })).not.toBeInTheDocument();
        expect(canvas).toHaveFocus();

        const canvasKeyDown = vi.mocked(usePianoRollInteractions).mock.results.at(-1)?.value.handleKeyDown;
        fireEvent.keyDown(canvas, { key: 'ArrowRight' });
        expect(canvasKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: 'ArrowRight' }));
    });

    it('keeps note navigation bounded and active identity valid across edits', () => {
        const primary = Array.from({ length: 20 }, (_, index) => ({
            id: `note-${index}`,
            pitch: 60,
            startBeat: index,
            duration: 0.5,
            velocity: 100,
        }));
        const secondary = { ...primary[0]!, id: 'secondary', pitch: 61, startBeat: 32 };
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [...primary].reverse(),
            'clip-2': [secondary],
            'ghost-clip': [{ ...secondary, id: 'ghost', pitch: 62 }],
        };
        const props = { ...defaultProps, openedClipIds: ['clip-2'] };
        const { rerender } = render(<PianoRoll {...props} />);
        expect(screen.queryByRole('option')).not.toBeInTheDocument();
        const trigger = screen.getByRole('button', { name: 'Note navigator' });
        fireEvent.click(trigger);
        const list = screen.getByRole('listbox', { name: 'Piano roll notes' });
        const mounted = screen.getAllByRole('option');
        expect(mounted).toHaveLength(9);
        expect(mounted[0]).toHaveAttribute('aria-posinset', '1');
        expect(mounted[0]).toHaveAttribute('aria-setsize', '21');
        expect(mounted[0]).toHaveAccessibleName('C4, starts at clip beat 0, duration 0.5 beats, Clip 1');
        expect(list).toHaveAttribute('aria-activedescendant', mounted[0]?.id);
        expect(list).toHaveFocus();

        expect(fireEvent.keyDown(list, { key: 'End', isComposing: true })).toBe(true);
        expect(list).toHaveAttribute('aria-activedescendant', mounted[0]?.id);

        fireEvent.keyDown(list, { key: 'ArrowDown' });
        expect(list).toHaveAttribute('aria-activedescendant', mounted[1]?.id);
        fireEvent.keyDown(list, { key: 'ArrowUp' });
        expect(list).toHaveAttribute('aria-activedescendant', mounted[0]?.id);

        fireEvent.keyDown(list, { key: 'End' });
        const last = screen.getByRole('option', {
            name: 'C sharp 4, starts at clip beat 32, duration 0.5 beats, Clip 2',
        });
        expect(last).toHaveAttribute('aria-posinset', '21');
        expect(list).toHaveAttribute('aria-activedescendant', last.id);
        expect(defaultProps.onSelectedNoteIdsChange).not.toHaveBeenCalled();

        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': primary,
            'clip-2': [{ ...secondary, startBeat: 5.5 }],
        };
        rerender(<PianoRoll {...props} />);
        expect(list).toHaveAttribute('aria-activedescendant', last.id);
        expect(screen.getByRole('option', { name: /C sharp 4, starts at clip beat 5.5/ })).toHaveAttribute(
            'aria-posinset',
            '7'
        );

        pianoRollStoreState.midi.notesByClipId = { 'clip-1': primary };
        rerender(<PianoRoll {...props} />);
        const replacement = screen.getByRole('option', { name: /C4, starts at clip beat 6,/ });
        expect(list).toHaveAttribute('aria-activedescendant', replacement.id);
        expect(replacement).toHaveAttribute('aria-setsize', '20');

        pianoRollStoreState.midi.notesByClipId = {};
        rerender(<PianoRoll {...props} />);
        expect(screen.queryByRole('option')).not.toBeInTheDocument();
        expect(list).not.toHaveAttribute('aria-activedescendant');
        expect(screen.getByRole('status')).toHaveTextContent('No notes in the piano roll');

        pianoRollStoreState.midi.notesByClipId = { 'clip-1': primary };
        rerender(<PianoRoll {...props} />);
        const first = screen.getByRole('option', { name: /C4, starts at clip beat 0,/ });
        expect(list).toHaveAttribute('aria-activedescendant', first.id);

        fireEvent.keyDown(list, { key: 'Escape' });
        expect(trigger).toHaveFocus();
        expect(screen.queryByRole('option')).not.toBeInTheDocument();
    });

    it('toggles notes with Space and a click and announces the controlled selection', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [
                { id: 'first', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
                { id: 'second', pitch: 62, startBeat: 2, duration: 0.5, velocity: 80 },
            ],
        };

        function ControlledPianoRoll(): ReactElement {
            const [selection, setSelection] = useState(() => new Set<string>());
            return <PianoRoll {...defaultProps} selectedNoteIds={selection} onSelectedNoteIdsChange={setSelection} />;
        }

        render(<ControlledPianoRoll />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));
        const list = screen.getByRole('listbox', { name: 'Piano roll notes' });
        const first = screen.getByRole('option', { name: 'C4, starts at clip beat 0, duration 1 beat' });
        const second = screen.getByRole('option', { name: 'D4, starts at clip beat 2, duration 0.5 beats' });
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('No notes selected');

        fireEvent.keyDown(list, { key: ' ' });
        expect(first).toHaveAttribute('aria-selected', 'true');
        expect(second).toHaveAttribute('aria-selected', 'false');
        expect(status).toHaveTextContent('Selected C4, starts at clip beat 0, duration 1 beat');
        const selectedMarks = ['bg-choice-fill', 'daw-forced-on', 'shadow-[inset_2px_0_0_var(--color-lit)]'];
        for (const mark of selectedMarks) {
            expect(first.className).toContain(mark);
            expect(second.className).not.toContain(mark);
        }

        fireEvent.click(second);
        expect(list).toHaveAttribute('aria-activedescendant', second.id);
        expect(first).toHaveAttribute('aria-selected', 'true');
        expect(second).toHaveAttribute('aria-selected', 'true');
        expect(status).toHaveTextContent('2 notes selected');

        fireEvent.keyDown(list, { key: ' ' });
        expect(first).toHaveAttribute('aria-selected', 'true');
        expect(second).toHaveAttribute('aria-selected', 'false');
        expect(status).toHaveTextContent('Selected C4, starts at clip beat 0, duration 1 beat');
    });

    it('shows navigator beats to three decimals and keeps the exact values as the option description', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [{ id: 'humanized', pitch: 64, startBeat: 1.981603614, duration: 0.512345678, velocity: 100 }],
        };
        render(<PianoRoll {...defaultProps} selectedNoteIds={new Set(['humanized'])} />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));

        const option = screen.getByRole('option', { name: 'E4, starts at clip beat 1.982, duration 0.512 beats' });
        expect(option).toHaveAccessibleDescription('E4, starts at clip beat 1.981603614, duration 0.512345678 beats');
        expect(screen.getByRole('status').textContent).toBe(
            'Selected E4, starts at clip beat 1.982, duration 0.512 beats'
        );
    });

    it('gives a navigator option no title when its visible text is already exact', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [{ id: 'exact', pitch: 60, startBeat: 4.25, duration: 2, velocity: 100 }],
        };
        render(<PianoRoll {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));

        expect(
            screen.getByRole('option', { name: 'C4, starts at clip beat 4.25, duration 2 beats' })
        ).not.toHaveAttribute('title');
    });

    it('words the navigator beat unit after the shown number and shows a tiny positive value as below 0.001', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [
                { id: 'nearly-one', pitch: 60, startBeat: -0, duration: 0.9999, velocity: 100 },
                { id: 'tiny', pitch: 62, startBeat: 2, duration: 0.0004, velocity: 100 },
                { id: 'early', pitch: 64, startBeat: 3, duration: 1.0004, velocity: 100 },
                { id: 'before-start', pitch: 65, startBeat: -0.0004, duration: 0.5, velocity: 100 },
            ],
        };
        render(<PianoRoll {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));

        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
            'F4, starts at clip beat 0, duration 0.5 beats',
            'C4, starts at clip beat 0, duration 1 beat',
            'D4, starts at clip beat 2, duration <0.001 beats',
            'E4, starts at clip beat 3, duration 1 beat',
        ]);
        expect(screen.getByRole('option', { name: /^C4,/ })).toHaveAccessibleDescription(
            'C4, starts at clip beat 0, duration 0.9999 beats'
        );
    });

    it('keeps the clip label in a navigator row name, text and exact description', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [{ id: 'first', pitch: 60, startBeat: 0.333333333, duration: 0.5, velocity: 100 }],
            'clip-2': [{ id: 'second', pitch: 62, startBeat: 2, duration: 0.5, velocity: 100 }],
        };
        render(<PianoRoll {...defaultProps} openedClipIds={['clip-2']} />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));

        const rounded = screen.getByRole('option', {
            name: 'C4, starts at clip beat 0.333, duration 0.5 beats, Clip 1',
        });
        expect(rounded.textContent).toBe('C4, starts at clip beat 0.333, duration 0.5 beats, Clip 1');
        expect(rounded).toHaveAccessibleDescription('C4, starts at clip beat 0.333333333, duration 0.5 beats, Clip 1');
        const exact = screen.getByRole('option', { name: 'D4, starts at clip beat 2, duration 0.5 beats, Clip 2' });
        expect(exact).not.toHaveAttribute('title');
    });

    it('toggles a note and makes it active from a click on its clip name, not on the list padding', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [{ id: 'first', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
            'clip-2': [{ id: 'second', pitch: 62, startBeat: 2, duration: 0.5, velocity: 100 }],
        };

        function ControlledPianoRoll(): ReactElement {
            const [selection, setSelection] = useState(() => new Set<string>());
            return (
                <PianoRoll
                    {...defaultProps}
                    openedClipIds={['clip-2']}
                    selectedNoteIds={selection}
                    onSelectedNoteIdsChange={setSelection}
                />
            );
        }

        render(<ControlledPianoRoll />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));
        const list = screen.getByRole('listbox', { name: 'Piano roll notes' });
        const [first, second] = screen.getAllByRole('option');
        const clipName = within(second!).getByText('Clip 2');

        fireEvent.click(clipName);
        expect(second).toHaveAttribute('aria-selected', 'true');
        expect(list).toHaveAttribute('aria-activedescendant', second!.id);

        fireEvent.click(list);
        expect(first).toHaveAttribute('aria-selected', 'false');
        expect(second).toHaveAttribute('aria-selected', 'true');
        expect(list).toHaveAttribute('aria-activedescendant', second!.id);

        fireEvent.click(clipName);
        expect(second).toHaveAttribute('aria-selected', 'false');
        expect(list).toHaveAttribute('aria-activedescendant', second!.id);
    });

    it('wraps the selected note in the status line and truncates only its clip name', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': [{ id: 'first', pitch: 61, startBeat: 0, duration: 0.5, velocity: 100 }],
            'clip-2': [{ id: 'second', pitch: 62, startBeat: 2, duration: 0.5, velocity: 100 }],
        };
        render(<PianoRoll {...defaultProps} openedClipIds={['clip-2']} selectedNoteIds={new Set(['first'])} />);
        fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));

        const status = screen.getByRole('status');
        expect(status.textContent).toBe('Selected C sharp 4, starts at clip beat 0, duration 0.5 beats, Clip 1');
        expect(status).not.toHaveClass('truncate');
        expect(within(status).getByText('Clip 1')).toHaveClass('truncate');
    });

    it('reveals the active note on navigation and resize while preserving manual scrolling at the same size', () => {
        pianoRollStoreState.midi.notesByClipId = {
            'clip-1': Array.from({ length: 6 }, (_, index) => ({
                id: `note-${index}`,
                pitch: 60,
                startBeat: index,
                duration: 1,
                velocity: 100,
            })),
        };
        const deliveries = new Map<Element, () => void>();
        class TestResizeObserver {
            private target: Element | undefined;

            constructor(private readonly callback: ResizeObserverCallback) {}

            observe(target: Element): void {
                this.target = target;
                deliveries.set(target, () => this.callback([], this));
            }

            unobserve(target: Element): void {
                deliveries.delete(target);
            }

            disconnect(): void {
                if (this.target) {
                    this.unobserve(this.target);
                }
            }
        }

        let viewportHeight = 90;
        vi.stubGlobal('ResizeObserver', TestResizeObserver);
        const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight);

        try {
            render(<PianoRoll {...defaultProps} />);
            fireEvent.click(screen.getByRole('button', { name: 'Note navigator' }));
            const list = screen.getByRole('listbox', { name: 'Piano roll notes' });
            const options = screen.getAllByRole('option');
            for (const [index, option] of options.entries()) {
                Object.defineProperties(option, {
                    offsetTop: { value: index * 30 },
                    offsetHeight: { value: 30 },
                });
            }

            function deliverResize(): void {
                const deliver = deliveries.get(list);
                if (!deliver) {
                    throw new Error('Expected a resize observer for the note list');
                }
                act(deliver);
            }

            list.scrollTop = 30;
            deliverResize();
            expect(list.scrollTop).toBe(30);

            fireEvent.keyDown(list, { key: 'End' });
            expect(list).toHaveAttribute('aria-activedescendant', options[5]?.id);
            expect(list.scrollTop).toBe(90);

            viewportHeight = 60;
            deliverResize();
            expect(list.scrollTop).toBe(120);

            list.scrollTop = 60;
            deliverResize();
            expect(list.scrollTop).toBe(60);

            fireEvent.keyDown(list, { key: 'Home' });
            expect(list).toHaveAttribute('aria-activedescendant', options[0]?.id);
            expect(list.scrollTop).toBe(0);

            // Shorter than one row: the row's start stays in view.
            viewportHeight = 20;
            deliverResize();
            expect(list.scrollTop).toBe(0);

            fireEvent.keyDown(list, { key: 'End' });
            expect(list.scrollTop).toBe(150);
        } finally {
            height.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it('keeps base-gap context actions addressed to the original base row', () => {
        pianoRollStoreState.tracks = {
            tracks: [
                {
                    id: 'track-1',
                    devices: [],
                    clips: [{ id: 'clip-1', trackId: 'track-1', type: 'midi', startBeat: 0, endBeat: 6 }],
                },
            ],
            selectedTrackId: null,
        };
        const base = { id: 'base-original', pitch: 60, startBeat: 0, duration: 6, velocity: 90 };
        pianoRollStoreState.midi.notesByClipId = { 'clip-1': [base] };
        pianoRollStoreState.takes = {
            lanes: [
                {
                    id: 'lane',
                    trackId: 'track-1',
                    takes: [
                        {
                            id: 'selected',
                            clipId: 'clip-1',
                            name: 'Selected',
                            selected: true,
                            startBeat: 0,
                            endBeat: 6,
                            midiSource: {
                                sourceClipId: 'source',
                                sourceEntryBeat: 5,
                                sourceEndBeat: 9,
                                phaseHeadBeat: 0,
                                passLengthBeats: 4,
                                rows: {
                                    notes: { present: true, value: [] },
                                    controlChanges: { present: true, value: [] },
                                    pitchBends: { present: true, value: [] },
                                },
                            },
                        },
                    ],
                    activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'selected' }],
                },
            ],
        };
        vi.mocked(usePianoRollInteractions).mockImplementationOnce(() => ({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp: vi.fn(),
            handleMouseLeave: vi.fn(),
            cancelLasso: vi.fn(),
            handleDoubleClick: vi.fn(),
            handleKeyDown: vi.fn(),
            handleContextMenu: vi.fn(),
            ctxMenu: { x: 100, y: 100, beat: 5 },
            setCtxMenu: vi.fn(),
            hoverCursor: 'crosshair',
        }));
        const gapViewId = `base-gap:${JSON.stringify(['clip-1', 1, base.id])}`;
        render(<PianoRoll {...defaultProps} selectedNoteIds={new Set([gapViewId])} />);
        expect(contextMenuPropsRef.current?.notes).toEqual([base]);
        expect(contextMenuPropsRef.current?.selectedNoteIds).toEqual(new Set([base.id]));
    });

    it('should render toolbar', () => {
        render(<PianoRoll {...defaultProps} />);
        expect(screen.getByTestId('toolbar')).toBeInTheDocument();
    });

    it('should render canvas element', () => {
        render(<PianoRoll {...defaultProps} />);
        expect(screen.getByLabelText('Piano roll editor')).toBeInTheDocument();
    });

    it('should render piano keys sidebar', () => {
        render(<PianoRoll {...defaultProps} />);
        const noteNames = screen.getAllByText(/^[CDEFGAB]#?\d$/);
        expect(noteNames.length).toBeGreaterThan(0);
    });

    it('should have correct aria-label', () => {
        render(<PianoRoll {...defaultProps} />);
        expect(screen.getByLabelText('Piano roll editor')).toBeInTheDocument();
    });

    // The focused canvas must advertise itself as a canvas editor so the global
    // keyboard contract's `closest('[data-canvas-editor]')` gate goes live and
    // suppresses the arrangement clip-delete while the piano roll (which owns
    // Delete via `handleKeyDown`) is focused. Without this attribute the gate is
    // always-false and Delete double-fires.
    it('marks its focusable canvas with data-canvas-editor so the global delete gate is live', () => {
        render(<PianoRoll {...defaultProps} />);
        const canvas = screen.getByLabelText('Piano roll editor');
        expect(canvas.hasAttribute('data-canvas-editor')).toBe(true);
        // The marked surface must be the focusable one — the gate keys off the
        // focused `event.target`, so a non-focusable marker would be inert.
        expect(canvas).toHaveAttribute('tabindex', '0');
    });

    it('handles native Select All and Deselect All at the real Piano Roll canvas boundary', () => {
        pianoRollStoreState.midi.notesByClipId = { 'clip-1': [{ id: 'note-1' }] };
        const onSelectedNoteIdsChange = vi.fn();
        render(<PianoRoll {...defaultProps} onSelectedNoteIdsChange={onSelectedNoteIdsChange} />);
        const canvas = screen.getByLabelText('Piano roll editor');

        expect(dispatchCanvasEditorCommand(canvas, 'edit:select-all')).toBe(true);
        expect(onSelectedNoteIdsChange).toHaveBeenLastCalledWith(new Set(['note-1']), []);
        expect(dispatchCanvasEditorCommand(canvas, 'edit:deselect-all')).toBe(true);
        expect(onSelectedNoteIdsChange).toHaveBeenLastCalledWith(new Set(), []);
        expect(dispatchCanvasEditorCommand(canvas, 'edit:undo')).toBe(false);
        expect(dispatchCanvasEditorCommand(canvas, 'edit:cut')).toBe(false);
        expect(dispatchCanvasEditorCommand(canvas, 'edit:copy')).toBe(false);
        expect(dispatchCanvasEditorCommand(canvas, 'edit:paste')).toBe(false);
    });

    it('reports the initial beat width to the parent on mount', () => {
        const onBeatWidthChange = vi.fn();
        render(<PianoRoll {...defaultProps} onBeatWidthChange={onBeatWidthChange} />);

        expect(onBeatWidthChange).toHaveBeenCalledWith(40);
    });

    // The reported content width is derived from `getPianoRollExtentBeats`,
    // which this file stubs to a fixed value so it doesn't crash — the real
    // extent rule is asserted against the real module.
    it('reports a content width derived from beat width and the grid extent', () => {
        const onContentWidthChange = vi.fn();
        render(<PianoRoll {...defaultProps} onContentWidthChange={onContentWidthChange} />);

        expect(onContentWidthChange).toHaveBeenCalledWith(10_240);
    });

    it('recomputes beat width from the toolbar zoom control', () => {
        const onBeatWidthChange = vi.fn();
        render(<PianoRoll {...defaultProps} onBeatWidthChange={onBeatWidthChange} />);
        onBeatWidthChange.mockClear();

        act(() => {
            invokeToolbarHandler('onZoomChange', 2);
        });

        expect(onBeatWidthChange).toHaveBeenCalledWith(80);
    });

    it('forwards horizontal scroll position from the scroll container', () => {
        const onScrollChange = vi.fn();
        render(<PianoRoll {...defaultProps} onScrollChange={onScrollChange} />);

        const scrollContainer = screen.getByLabelText('Piano roll editor').closest('.overflow-auto');
        if (!scrollContainer) {
            throw new Error('Expected the piano roll scroll container');
        }
        Object.defineProperty(scrollContainer, 'scrollLeft', { value: 250, configurable: true });
        fireEvent.scroll(scrollContainer);

        expect(onScrollChange).toHaveBeenCalledWith(250);
    });

    // The scroll container's onScroll must not mirror scrollLeft into local
    // state: that re-rendered the canvas editor on every scroll frame. The
    // renderer hook is called once per render, so its call count is the render
    // observation: scrolling must leave it unchanged.
    it('does not re-render while the scroll container scrolls', () => {
        render(<PianoRoll {...defaultProps} />);

        const scrollContainer = screen.getByLabelText('Piano roll editor').closest('.overflow-auto');
        if (!scrollContainer) {
            throw new Error('Expected the piano roll scroll container');
        }
        const rendersBeforeScrolling = vi.mocked(usePianoRollRenderer).mock.calls.length;

        for (const scrollLeft of [120, 240, 360]) {
            Object.defineProperty(scrollContainer, 'scrollLeft', { value: scrollLeft, configurable: true });
            fireEvent.scroll(scrollContainer);
        }

        expect(vi.mocked(usePianoRollRenderer).mock.calls.length).toBe(rendersBeforeScrolling);
    });

    it('shows the expression lane only after the toolbar toggles it on', () => {
        render(<PianoRoll {...defaultProps} />);
        expect(screen.queryByTestId('note-property-lane')).not.toBeInTheDocument();

        act(() => {
            invokeToolbarHandler('onToggleExpressionView');
        });

        expect(screen.getByTestId('note-property-lane')).toBeInTheDocument();
    });

    it('renders the context menu only while an open context-menu position exists, and closes it', () => {
        const setCtxMenu = vi.fn();
        vi.mocked(usePianoRollInteractions).mockReturnValueOnce({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp: vi.fn(),
            handleMouseLeave: vi.fn(),
            cancelLasso: vi.fn(),
            handleDoubleClick: vi.fn(),
            handleKeyDown: vi.fn(),
            handleContextMenu: vi.fn(),
            ctxMenu: { x: 10, y: 20, beat: 0 },
            setCtxMenu,
            hoverCursor: 'crosshair',
        });

        render(<PianoRoll {...defaultProps} />);
        expect(screen.getByTestId('context-menu')).toBeInTheDocument();

        const { onClose, onSelectAll, onClearSelection } = contextMenuPropsRef.current as {
            onClose: () => void;
            onSelectAll: () => void;
            onClearSelection: () => void;
        };
        onClose();
        expect(setCtxMenu).toHaveBeenCalledWith(null);

        // notes is empty in this mocked store, so both resolve to an empty selection —
        // the point is proving the callbacks are wired to the selection setter at all.
        onSelectAll();
        expect(defaultProps.onSelectedNoteIdsChange).toHaveBeenCalledWith(new Set(), []);

        onClearSelection();
        expect(defaultProps.onSelectedNoteIdsChange).toHaveBeenCalledWith(new Set(), []);
    });

    it('toggles each independent toolbar boolean flag', () => {
        render(<PianoRoll {...defaultProps} />);

        const toggleCases: Array<{ handler: string; prop: string }> = [
            { handler: 'onToggleFolded', prop: 'isFolded' },
            { handler: 'onToggleConstrainToScale', prop: 'constrainToScale' },
            { handler: 'onToggleGhostNotes', prop: 'showGhostNotes' },
            { handler: 'onToggleNotePreview', prop: 'notePreviewEnabled' },
        ];

        for (const { handler, prop } of toggleCases) {
            const before = toolbarPropsRef.current?.[prop];
            act(() => {
                invokeToolbarHandler(handler);
            });
            expect(toolbarPropsRef.current?.[prop]).toBe(!before);
        }
    });

    it('toggles step recording for the currently edited clip', () => {
        render(<PianoRoll {...defaultProps} />);

        act(() => {
            invokeToolbarHandler('onChooseTool', 'step');
        });

        expect(toggleStepRecordingForClip).toHaveBeenCalledWith({ clipId: 'clip-1' });
    });

    it('hands the clip slot the open clips by name, with the clip that takes new notes', () => {
        const clip = (id: string, name: string) => ({
            id,
            name,
            type: 'midi',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
        });
        pianoRollStoreState.tracks.tracks = [
            { id: 'track-1', devices: [], clips: [clip('clip-1', 'Verse'), clip('clip-2', 'Bridge')] },
        ];
        const readReceiving = vi.fn();

        render(
            <PianoRoll
                {...defaultProps}
                editor={{ ...bareClipEditor, clipSlot: <ReceivingProbe onRead={readReceiving} /> }}
                openedClipIds={['clip-2']}
            />
        );

        expect(readReceiving).toHaveBeenLastCalledWith(
            expect.objectContaining({
                clips: [
                    { id: 'clip-1', name: 'Verse' },
                    { id: 'clip-2', name: 'Bridge' },
                ],
                receivingClipId: 'clip-1',
            })
        );
    });

    describe('expression lane wiring', () => {
        beforeEach(() => {
            render(<PianoRoll {...defaultProps} />);
            act(() => {
                invokeToolbarHandler('onToggleExpressionView');
            });
        });

        it('reads and writes velocity (0-127, default 100)', () => {
            const { getValue, setValue } = notePropertyLanePropsRef.current as NotePropertyLaneCapturedProps;

            expect(getValue({})).toBe(100);
            expect(getValue({ velocity: 42 })).toBe(42);

            setValue('clip-1', 'note-1', 55);
            expect(setNoteVelocity).toHaveBeenCalledWith('clip-1', 'note-1', 55);
        });

        it('reads and writes pressure (0-127, default 0)', () => {
            activateExpressionLane('pressure');
            const { getValue, setValue } = notePropertyLanePropsRef.current as NotePropertyLaneCapturedProps;

            expect(getValue({})).toBe(0);
            expect(getValue({ pressure: 30 })).toBe(30);

            setValue('clip-1', 'note-2', 30);
            expect(setNotePressure).toHaveBeenCalledWith('clip-1', 'note-2', 30);
        });

        it('reads and writes slide (0-127, default 0)', () => {
            activateExpressionLane('slide');
            const { getValue, setValue } = notePropertyLanePropsRef.current as NotePropertyLaneCapturedProps;

            expect(getValue({})).toBe(0);
            expect(getValue({ slide: 12 })).toBe(12);

            setValue('clip-1', 'note-3', 12);
            expect(setNoteSlide).toHaveBeenCalledWith('clip-1', 'note-3', 12);
        });

        it('reads and writes pitch bend, scaling between the 14-bit MIDI range and 0-127', () => {
            activateExpressionLane('pitchBend');
            const { getValue, setValue } = notePropertyLanePropsRef.current as NotePropertyLaneCapturedProps;

            expect(getValue({})).toBeCloseTo(((0 + 8192) / 16_383) * 127, 5);

            setValue('clip-1', 'note-4', 127);
            expect(setNotePitchBend).toHaveBeenCalledWith('clip-1', 'note-4', Math.round((127 / 127) * 16_383) - 8192);
        });
    });
});

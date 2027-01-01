/**
 * The second lane's choice offers MPE per-note expression lanes as per-track
 * truth. PianoRoll reads the edited track's device types and passes
 * `getMpeExpressionLanesForDeviceTypes` through the toolbar's documented
 * `mpeExpressionLanes` contract, so on a Fermenter track Options lists
 * Velocity plus Pressure, Slide and Pitch Bend, while a track whose instrument
 * sounds none of them offers no choice.
 *
 * This file renders the real PianoRollToolbar so the assertion covers the whole
 * chain — trackStore devices, PianoRoll's derivation, and the rendered choices —
 * not just the props handed across the boundary.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { bareClipEditor } from '../../../../__tests__/pianoRollEditor';
import { PianoRoll } from '../PianoRoll';

type ProbeClip = { id: string; type: 'midi'; startBeat: number; endBeat: number };
type ProbeDevice = { type: string };
type ProbeTrack = {
    id: string;
    kind: 'midi';
    color: string;
    clips: ProbeClip[];
    devices: ProbeDevice[];
};

const { midiState, trackState } = vi.hoisted(() => ({
    midiState: {
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    },
    trackState: {
        tracks: [] as ProbeTrack[],
        selectedTrackId: null as string | null,
    },
}));

// The shared stand-in drops what a trigger is handed, so the Options key inside one would open nothing.
vi.unmock('#/components/ui/tooltip');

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

// The offered MPE lanes follow the edited track's own instrument, so the
// spec drives the device types directly.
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

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
}));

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

vi.mock('../PianoRollContextMenu', () => ({
    PianoRollContextMenu: () => <div data-testid="context-menu" />,
}));

vi.mock('../../AutomationLane/NotePropertyLane', () => ({
    NotePropertyLane: () => <div data-testid="note-property-lane" />,
}));

// Whole-module mock: the same fake constants the roll's geometry specs use,
// plus the toolbar's scale tables, since this file renders the real toolbar.
vi.mock('../../../helpers/pianoRollConstants', () => ({
    NOTE_NAMES: ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'],
    GRID_BEATS: 256,
    ROW_HEIGHT: 24,
    RULER_HEIGHT: 28,
    PITCH_RAIL_WIDTH: 73,
    EMPTY_NOTES: [],
    SCALES: {
        chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        major: [0, 2, 4, 5, 7, 9, 11],
        minor: [0, 2, 3, 5, 7, 8, 10],
    },
    SCALE_ROOT_LABELS: ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'],
    getVisiblePitches: vi.fn(() => [60, 61, 62, 63, 64]),
    getPianoRollExtentBeats: vi.fn(() => 256),
    getPianoRollContentHeight: (rowCount: number) => 28 + rowCount * 24,
    getPianoRollRowTop: (row: number) => 28 + row * 24,
}));

vi.mock('#/components/daw/DawGridHeaderCell', () => ({
    DawGridHeaderCell: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('#/components/daw/DawSideRail', () => ({
    DawSideRail: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

describe('PianoRoll MPE expression-lane selector (#4679)', () => {
    const defaultProps = {
        editor: bareClipEditor,
        clipId: 'clip-1',
        trackId: 'track-1',
        selectedNoteIds: new Set<string>(),
        onSelectedNoteIdsChange: vi.fn(),
    };

    const trackWithDevice = (type: string): ProbeTrack => ({
        id: 'track-1',
        kind: 'midi',
        color: 'oklch(0.5 0.1 200)',
        clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 64 }],
        devices: [{ type }],
    });

    const renderRoll = () => render(<PianoRoll {...defaultProps} />, { wrapper: TooltipProvider });

    const openOptions = (): HTMLElement => {
        fireEvent.click(screen.getByRole('button', { name: 'Options' }));
        return screen.getByRole('dialog', { name: 'Options' });
    };

    const closeOptions = (): void => {
        fireEvent.keyDown(screen.getByRole('dialog', { name: 'Options' }), { key: 'Escape' });
    };

    /** Opens Options and turns the second lane on, leaving the list open. */
    const showSecondLane = (): HTMLElement => {
        const options = openOptions();
        fireEvent.click(within(options).getByRole('checkbox', { name: /^Second lane/ }));
        return options;
    };

    const laneChoice = (): HTMLElement | null => screen.queryByRole('radiogroup', { name: 'Second lane shows' });

    const chooseLane = (name: string): void => {
        fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Second lane shows' })).getByText(name));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        midiState.notesByClipId = {};
        trackState.tracks = [];
        trackState.selectedTrackId = null;
    });

    it('offers Velocity plus Pressure, Slide and Pitch Bend on a Fermenter track', () => {
        trackState.tracks = [trackWithDevice('fermenter')];
        renderRoll();

        const options = showSecondLane();

        const names = within(options)
            .getAllByRole('radio')
            .map((lane) => lane.textContent);
        expect(names).toEqual(['Velocity', 'Pressure', 'Slide', 'Pitch Bend']);
    });

    it('offers no choice on a track whose instrument sounds no MPE dimension', () => {
        trackState.tracks = [trackWithDevice('toaster')];
        renderRoll();

        const options = showSecondLane();

        expect(within(options).getByRole('checkbox', { name: /^Second lane\s*Velocity$/ })).toHaveAttribute(
            'aria-checked',
            'true'
        );
        expect(laneChoice()).not.toBeInTheDocument();
    });

    it('keeps the chosen lane, with Velocity still on offer, after the instrument stops offering it', () => {
        const track = trackWithDevice('fermenter');
        trackState.tracks = [track];
        const { rerender } = renderRoll();
        showSecondLane();
        chooseLane('Pressure');
        closeOptions();

        trackState.tracks = [{ ...track, devices: [{ type: 'toaster' }] }];
        rerender(<PianoRoll {...defaultProps} />);
        expect(screen.getByText('Pressure')).toBeInTheDocument();
        openOptions();
        chooseLane('Velocity');

        expect(laneChoice()).not.toBeInTheDocument();
        expect(screen.getByRole('checkbox', { name: /^Second lane/ })).toHaveFocus();
        closeOptions();
        expect(screen.getByText('Velocity')).toBeInTheDocument();
    });

    it('renders formatted vertical labels inside the key-wide gutter for pressure, slide, and pitchBend', () => {
        trackState.tracks = [trackWithDevice('fermenter')];
        renderRoll();
        showSecondLane();
        closeOptions();

        for (const label of ['Pressure', 'Slide', 'Pitch Bend']) {
            openOptions();
            chooseLane(label);
            closeOptions();
            const gutterLabel = screen.getByText(label);
            expect(gutterLabel).toHaveStyle({ writingMode: 'vertical-rl' });
            expect(gutterLabel).toHaveClass('whitespace-nowrap', 'rotate-180');
            expect(gutterLabel.parentElement).toHaveStyle({ width: '73px' });
        }
        expect(screen.queryByText('pitchBend')).not.toBeInTheDocument();
    });
});

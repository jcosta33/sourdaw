import { type ReactElement } from 'react';

import { act, render, screen, fireEvent, waitFor, createEvent, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { stylesheetRules } from '../../../../../styles/testing/mainStylesheetRules';
import { VARIATION_LANE_HEIGHT } from '../../../models/TimelineTrackExtent';
import { normalizeTrack } from '../../../models/Track';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { setScrollY, setTimelineViewportHeight } from '../../../stores/timelineViewStore';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../../hooks/useTracks';
import { TrackListView } from '../TrackListView';

type TrackHeaderMockProps = {
    track: {
        id: string;
        name: string;
    };
    isSelected: boolean;
};

type EmptyStateMockProps = {
    title: string;
    description: string;
};

// The tooltip's portal keeps its content out of the grid's row order.
vi.unmock('#/components/ui/tooltip');

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(function useStoreMock<Value>(_store: unknown, defaultValue: Value): Value {
        return defaultValue;
    }),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({
        tracks: [
            { id: 't1', name: 'Track 1', kind: 'audio', parentId: null, collapsed: false, height: 64 },
            { id: 't2', name: 'Track 2', kind: 'midi', parentId: null, collapsed: false, height: 64 },
        ],
        selectedTrackId: 't1',
    })),
}));

vi.mock('../TrackHeader', () => ({
    TrackHeader: ({ track, isSelected }: TrackHeaderMockProps): ReactElement => (
        <div data-testid={`track-${track.id}`} data-selected={isSelected}>
            {track.name}
            {isSelected ? <input data-testid="inline-rename-input" aria-label="Rename track" /> : null}
        </div>
    ),
}));

vi.mock('#/components/daw/DawEmptyState', () => ({
    DawEmptyState: ({ title, description }: EmptyStateMockProps): ReactElement => (
        <div data-testid="empty-state">
            <div>{title}</div>
            <div>{description}</div>
        </div>
    ),
}));

vi.mock('../../../useCases/addTrack', () => ({
    addTrack: vi.fn(),
}));

vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({
    selectTrack: vi.fn(),
}));

vi.mock('../../../useCases/removeTrack', () => ({
    removeTrack: vi.fn(),
}));

vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: {},
}));

const timelineViewFixture = vi.hoisted(() => ({
    snapshot: { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportHeight: 0 },
}));

vi.mock('../../../stores/timelineViewStore', () => ({
    timelineViewStore: {
        getSnapshot: () => timelineViewFixture.snapshot,
        subscribeReact: () => () => {},
    },
    setScrollY: vi.fn(),
    setTimelineViewportHeight: vi.fn(),
}));

vi.mock('#/modules/AiRuntime/useCases', () => ({
    injectPromptDraft: vi.fn(),
    submitAdmittedPromptRequest: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    clearUndoHistory: vi.fn(),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>()),
    setWorkspaceMode: vi.fn(),
}));

vi.mock('#/modules/Preferences/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Preferences/useCases')>()),
    defaultPreferences: { trackHeight: 'normal' },
    onSoloModePreferenceApplied: vi.fn(),
    setTrackHeight: vi.fn(),
    updatePreferences: vi.fn(),
}));

vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: vi.fn(),
}));

vi.mock('../../../useCases/getTrackTemplates', () => ({
    getTrackTemplates: vi.fn(() => []),
}));

const renderWithTooltip = (ui: ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

// Radix DropdownMenu triggers open on pointerdown.
const openTrackOptions = (name = 'Track options'): void => {
    fireEvent.pointerDown(screen.getByRole('button', { name }), { pointerId: 1, button: 0 });
};

describe('TrackListView', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Reset mock to default state
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
                normalizeTrack({
                    id: 't2',
                    name: 'Track 2',
                    kind: 'midi',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
            ],
            selectedTrackId: 't1',
        });
    });

    it('should render without crashing', () => {
        const { container } = renderWithTooltip(<TrackListView />);
        expect(container.firstChild).toBeTruthy();
    });

    it('should render track headers', () => {
        renderWithTooltip(<TrackListView />);
        expect(screen.getByTestId('track-t1')).toBeInTheDocument();
        expect(screen.getByTestId('track-t2')).toBeInTheDocument();
    });

    it('toggles only existing track automation labels after variations without issuing an edit', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [
                normalizeTrack({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    height: 44,
                    showVariationLanes: true,
                    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                }),
                normalizeTrack({ id: 't2', name: 'Track 2', kind: 'midi', height: 56 }),
            ],
            selectedTrackId: 't2',
        });
        const lane: AutomationLane = {
            id: 'pan',
            trackId: 't1',
            parameterId: 'pan',
            parameterName: 'Pan',
            points: [],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: -1,
            maxValue: 1,
        };
        const source = {
            lanes: [
                lane,
                { ...lane, id: 'clip-pan', clipId: 'clip' },
                { ...lane, id: 'stale-pan', trackId: 'removed' },
                { ...lane, id: 'hidden-pan', visible: false },
            ],
        };
        automationStore.set(source);
        timelineEditingStore.set(defaultTimelineEditingState);
        try {
            renderWithTooltip(<TrackListView />);
            const button = screen.getByRole('button', { name: 'Inline automation' });
            expect(button).toHaveAttribute('aria-pressed', 'false');
            expect(screen.queryByTestId('inline-automation-lane-row')).toBeNull();

            fireEvent.click(button);
            expect(button).toHaveAttribute('aria-pressed', 'true');
            const row = screen.getByTestId('inline-automation-lane-row');
            expect(row).toHaveTextContent('Pan');
            expect(row).toHaveAttribute('data-automation-lane-id', 'pan');
            expect(row).toHaveStyle({ height: '40px' });
            expect(
                screen.getByText('Alternative 1').compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING
            ).toBeTruthy();
            expect(
                row.compareDocumentPosition(screen.getByTestId('track-t2')) & Node.DOCUMENT_POSITION_FOLLOWING
            ).toBeTruthy();

            fireEvent.click(button);
            expect(button).toHaveAttribute('aria-pressed', 'false');
            expect(screen.queryByTestId('inline-automation-lane-row')).toBeNull();
            expect(automationStore.value).toEqual(source);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        } finally {
            automationStore.set({ lanes: [] });
            timelineEditingStore.set(defaultTimelineEditingState);
        }
    });

    it('leaves a hidden track out of the list until Show hidden tracks is turned on', () => {
        const track = (id: string, hidden: boolean) =>
            normalizeTrack({ id, name: id, kind: 'audio', parentId: null, collapsed: false, height: 64, hidden });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [track('t1', false), track('t2', true)],
            selectedTrackId: 't1',
        });
        timelineEditingStore.set(defaultTimelineEditingState);
        try {
            renderWithTooltip(<TrackListView />);
            expect(screen.queryByTestId('track-t2')).toBeNull();
            expect(screen.getByTestId('track-t1')).toBeInTheDocument();

            const readToggle = () => screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (1)' });
            openTrackOptions('Track options, 1 hidden track');
            expect(readToggle()).toHaveAttribute('aria-checked', 'false');
            fireEvent.click(readToggle());

            expect(screen.getByTestId('track-t2')).toBeInTheDocument();

            openTrackOptions('Track options');
            expect(readToggle()).toHaveAttribute('aria-checked', 'true');
            fireEvent.click(readToggle());

            expect(screen.queryByTestId('track-t2')).toBeNull();
            openTrackOptions('Track options, 1 hidden track');
            expect(readToggle()).toHaveAttribute('aria-checked', 'false');
            expect(executeUserAppAction).not.toHaveBeenCalled();
        } finally {
            timelineEditingStore.set(defaultTimelineEditingState);
        }
    });

    it('selects the master track from Track options in the header', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [normalizeTrack({ id: 'master', name: 'Master', kind: 'master' })],
            selectedTrackId: null,
        });
        renderWithTooltip(<TrackListView />);

        openTrackOptions();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Select Master Track' }));

        expect(selectTrack).toHaveBeenCalledWith('master');
    });

    it('should have correct track grid role', () => {
        renderWithTooltip(<TrackListView />);
        expect(screen.getByRole('grid')).toHaveAttribute('aria-label', 'Track list');
    });

    it('gives the rows the whole width of a list that still scrolls, with no bar or gutter of its own', () => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid', { name: 'Track list' });
        const scroller = grid.parentElement;
        expect(scroller).toHaveAttribute('role', 'presentation');
        expect(scroller).toHaveClass('overflow-y-auto', 'overflow-x-hidden', '[scrollbar-width:none]!');
        expect(scroller).not.toHaveClass('[scrollbar-gutter:stable]');
    });

    // No row draws a ring while the scroll area or the grid itself holds focus, and the browser would
    // draw its own round the whole list.
    it('gives the scroll area and the grid the shared 1px outline in place of the browser one', () => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid', { name: 'Track list' });

        for (const focusable of [grid, grid.parentElement]) {
            expect(focusable).toHaveClass(
                'focus-visible:outline-1',
                'focus-visible:-outline-offset-1',
                'focus-visible:outline-ring'
            );
        }
    });

    // A ring on the row itself lies under the neighbouring rows' grounds; `main.css` draws the mark
    // inside the row instead.
    it('gives a row no ring or outline of its own', () => {
        renderWithTooltip(<TrackListView />);

        for (const row of screen.getAllByRole('row')) {
            // Every ring or outline utility on the row, under any variant.
            const marks = row.className.split(/\s+/u).filter((name) => /(?:^|:)-?(?:ring|outline)(?:-|$)/u.test(name));
            expect(marks.sort()).toEqual(['focus-visible:outline-none', 'outline-none']);
        }
    });

    it('renders one outer row per track header with selection on that row', () => {
        renderWithTooltip(<TrackListView />);
        const rows = screen.getAllByRole('row');
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.getAttribute('data-track-id'))).toEqual(['t1', 't2']);
        expect(rows.map((row) => row.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    });

    it('should call selectTrack when track is clicked', () => {
        renderWithTooltip(<TrackListView />);
        const track = screen.getByTestId('track-t2');
        fireEvent.click(track);
        expect(selectTrack).toHaveBeenCalledWith('t2');
    });

    it('should handle keyboard navigation with ArrowDown', () => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid');
        fireEvent.keyDown(grid, { key: 'ArrowDown' });
        expect(selectTrack).toHaveBeenCalled();
    });

    it('should handle keyboard navigation with ArrowUp', () => {
        // Reset mock to verify ArrowUp doesn't throw
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
                normalizeTrack({
                    id: 't2',
                    name: 'Track 2',
                    kind: 'midi',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
            ],
            selectedTrackId: 't2', // Start from t2 so ArrowUp can select t1
        });
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid');
        fireEvent.keyDown(grid, { key: 'ArrowUp' });
        // ArrowUp from t2 should call selectTrack with t1
        expect(selectTrack).toHaveBeenCalled();
    });

    it('should show empty state when no tracks', () => {
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({ tracks: [], selectedTrackId: null });
        renderWithTooltip(<TrackListView />);
        expect(screen.getByTestId('empty-state')).toBeInTheDocument();
        expect(screen.getByText('No tracks yet')).toBeInTheDocument();
    });

    it('should apply custom style', () => {
        const customStyle = { width: 200 };
        const { container } = renderWithTooltip(<TrackListView style={customStyle} />);
        expect(container.firstChild).toHaveStyle({ width: '200px' });
    });

    it('should have correct height class', () => {
        const { container } = renderWithTooltip(<TrackListView />);
        expect(container.firstChild).toHaveClass('h-full');
    });

    it('draws no right border, which would double the first grid line', () => {
        const { container } = renderWithTooltip(<TrackListView />);
        expect(container.firstChild).not.toHaveClass('border-r');
    });

    it('coalesces a burst of scroll events to one store write per frame (finding #49)', () => {
        // Capture rAF callbacks so we can flush exactly one frame manually.
        const rafCallbacks: FrameRequestCallback[] = [];
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });

        const { container } = renderWithTooltip(<TrackListView />);
        const scrollEl = container.querySelector('.overflow-y-auto') as HTMLElement;

        // Three scroll events before any frame flushes — should schedule once
        // and write nothing until the frame runs.
        fireEvent.scroll(scrollEl);
        fireEvent.scroll(scrollEl);
        fireEvent.scroll(scrollEl);
        expect(setScrollY).not.toHaveBeenCalled();
        expect(rafCallbacks.length).toBe(1);

        // Flushing the scheduled frame writes exactly once.
        rafCallbacks[0]?.(0);
        expect(setScrollY).toHaveBeenCalledTimes(1);

        rafSpy.mockRestore();
    });

    it('leaves the viewport height to the timeline canvas when the headers scroll', () => {
        // The canvas owns the store's viewport height. The header list is taller
        // than the canvas by the horizontal scrollbar strip, so reporting its
        // own clientHeight would make the shared clamp disagree with the canvas.
        const rafCallbacks: FrameRequestCallback[] = [];
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        });

        const { container } = renderWithTooltip(<TrackListView />);
        const scrollEl = container.querySelector('.overflow-y-auto') as HTMLElement;
        scrollEl.scrollTop = 40;

        fireEvent.scroll(scrollEl);
        rafCallbacks[0]?.(0);

        expect(setScrollY).toHaveBeenCalledWith(40);
        expect(setTimelineViewportHeight).not.toHaveBeenCalled();

        rafSpy.mockRestore();
    });

    it('keeps the scroller from contributing its content height to the arrangement column', () => {
        // `flex: 1` has a 0% basis that resolves to content size when the
        // container height is indefinite, which grew the whole arrangement to
        // the height of every track.
        const { container } = renderWithTooltip(<TrackListView />);
        const scrollEl = container.querySelector('.overflow-y-auto') as HTMLElement;

        expect(scrollEl).toHaveClass('min-h-0');
        expect(scrollEl).toHaveClass('flex-[1_1_0px]');
        expect(scrollEl).not.toHaveClass('flex-1');
    });

    describe('header spacer sized from the measured canvas viewport', () => {
        const resizeCallbacks: ResizeObserverCallback[] = [];

        beforeEach(() => {
            resizeCallbacks.length = 0;
            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 0 };
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    constructor(callback: ResizeObserverCallback) {
                        resizeCallbacks.push(callback);
                    }
                    observe(): void {}
                    unobserve(): void {}
                    disconnect(): void {}
                }
            );
        });

        afterEach(() => {
            vi.unstubAllGlobals();
            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 0 };
        });

        const measureScroller = (height: number): void => {
            act(() => {
                for (const callback of resizeCallbacks) {
                    callback(
                        [{ contentRect: new DOMRectReadOnly(0, 0, 200, height) } as ResizeObserverEntry],
                        {} as ResizeObserver
                    );
                }
            });
        };

        const readSpacerHeight = (): string => screen.getByTestId('track-list-scrollbar-spacer').style.height;

        it('is the scroller height minus the reported canvas viewport height', () => {
            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 300 };
            renderWithTooltip(<TrackListView />);

            measureScroller(340);

            expect(screen.getByTestId('track-list-scrollbar-spacer')).toHaveAttribute('aria-hidden', 'true');
            expect(readSpacerHeight()).toBe('40px');
        });

        it('grows when the canvas viewport shrinks, as when the scratch pad opens', () => {
            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 300 };
            const { rerender } = renderWithTooltip(<TrackListView />);
            measureScroller(340);
            expect(readSpacerHeight()).toBe('40px');

            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 190 };
            rerender(
                <TooltipProvider>
                    <TrackListView />
                </TooltipProvider>
            );

            expect(readSpacerHeight()).toBe('150px');
        });

        it('follows the scroller when it resizes', () => {
            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 300 };
            renderWithTooltip(<TrackListView />);

            measureScroller(340);
            measureScroller(500);

            expect(readSpacerHeight()).toBe('200px');
        });

        it('is zero until the canvas has reported a viewport height', () => {
            renderWithTooltip(<TrackListView />);

            measureScroller(340);

            expect(readSpacerHeight()).toBe('0px');
        });

        it('is zero when the canvas viewport is taller than the scroller', () => {
            timelineViewFixture.snapshot = { ...timelineViewFixture.snapshot, viewportHeight: 400 };
            renderWithTooltip(<TrackListView />);

            measureScroller(340);

            expect(readSpacerHeight()).toBe('0px');
        });
    });

    describe('variation lane rows under a track header', () => {
        const alternatives = [
            { id: 'u-a', name: 'Take A', clips: [] },
            { id: 'u-b', name: 'Take B', clips: [] },
        ];

        it('renders one fixed-height row per alternative, labelled with its name, in a block of the lane extent', () => {
            vi.mocked(useTracks).mockReturnValue({
                tracks: [
                    normalizeTrack({
                        id: 'upper',
                        name: 'Upper',
                        kind: 'audio',
                        alternatives,
                        showVariationLanes: true,
                    }),
                    normalizeTrack({ id: 'lower', name: 'Lower', kind: 'audio' }),
                ],
                selectedTrackId: null,
            });

            renderWithTooltip(<TrackListView />);

            const block = screen.getByTestId('variation-lanes-upper');
            expect(block).toHaveStyle({ height: `${2 * VARIATION_LANE_HEIGHT}px` });
            const rows = within(block).getAllByTestId('variation-lane-row');
            expect(rows).toHaveLength(2);
            for (const row of rows) {
                expect(row).toHaveStyle({ height: `${VARIATION_LANE_HEIGHT}px` });
            }
            expect(rows.map((row) => row.textContent)).toEqual(['Take A', 'Take B']);
            expect(screen.queryByTestId('variation-lanes-lower')).not.toBeInTheDocument();
        });

        it('places the next track header exactly one lane block below the track above', () => {
            vi.mocked(useTracks).mockReturnValue({
                tracks: [
                    normalizeTrack({
                        id: 'upper',
                        name: 'Upper',
                        kind: 'audio',
                        alternatives,
                        showVariationLanes: true,
                    }),
                    normalizeTrack({ id: 'lower', name: 'Lower', kind: 'audio' }),
                ],
                selectedTrackId: null,
            });

            renderWithTooltip(<TrackListView />);

            const upperRow = screen.getByTestId('variation-lanes-upper').parentElement!;
            const lowerRow = screen.getByTestId('track-lower').closest('[role="row"]')!;
            // The upper row holds header + lane block; the lower row follows it in the list.
            expect(upperRow.nextElementSibling).toBe(lowerRow);
            expect(upperRow.lastElementChild).toBe(screen.getByTestId('variation-lanes-upper'));
        });

        it('renders no lane block and no take panel for a folder or a track whose lanes are off', () => {
            vi.mocked(useTracks).mockReturnValue({
                tracks: [
                    normalizeTrack({
                        id: 'folder',
                        name: 'Folder',
                        kind: 'folder',
                        alternatives,
                        showVariationLanes: true,
                    }),
                    normalizeTrack({ id: 'off', name: 'Off', kind: 'audio', alternatives, showVariationLanes: false }),
                ],
                selectedTrackId: null,
            });

            renderWithTooltip(<TrackListView />);

            expect(screen.queryByTestId(/variation-lanes-/)).not.toBeInTheDocument();
            expect(screen.queryByText(/Takes ·/)).not.toBeInTheDocument();
        });

        it('no longer hosts the take-lane panel under the header', () => {
            vi.mocked(useTracks).mockReturnValue({
                tracks: [
                    normalizeTrack({
                        id: 'upper',
                        name: 'Upper',
                        kind: 'audio',
                        alternatives,
                        showVariationLanes: true,
                    }),
                ],
                selectedTrackId: null,
            });

            renderWithTooltip(<TrackListView />);

            expect(screen.queryByText(/Takes ·/)).not.toBeInTheDocument();
            expect(screen.queryByLabelText('Add take')).not.toBeInTheDocument();
        });
    });

    it('selects the first track on ArrowDown when nothing is selected', () => {
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({ id: 't1', name: 'A', kind: 'audio', parentId: null, collapsed: false, height: 64 }),
                normalizeTrack({ id: 't2', name: 'B', kind: 'midi', parentId: null, collapsed: false, height: 64 }),
            ],
            selectedTrackId: null,
        });
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'ArrowDown' });
        expect(selectTrack).toHaveBeenCalledWith('t1');
    });

    it('selects the last track on ArrowUp when nothing is selected', () => {
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({ id: 't1', name: 'A', kind: 'audio', parentId: null, collapsed: false, height: 64 }),
                normalizeTrack({ id: 't2', name: 'B', kind: 'midi', parentId: null, collapsed: false, height: 64 }),
            ],
            selectedTrackId: null,
        });
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'ArrowUp' });
        expect(selectTrack).toHaveBeenCalledWith('t2');
    });

    describe('roving tab stop', () => {
        const row = (
            id: string,
            parentId: string | null = null,
            extra: Partial<Parameters<typeof normalizeTrack>[0]> = {}
        ) => normalizeTrack({ id, name: id, kind: 'audio', parentId, collapsed: false, height: 64, ...extra });
        const tabStopIds = (): string[] =>
            screen
                .getAllByRole('row')
                .filter((element) => element.getAttribute('tabindex') === '0')
                .map((element) => element.getAttribute('data-track-id') ?? '');

        it('makes the first drawn row the tab stop when nothing is selected', () => {
            vi.mocked(useTracks).mockReturnValue({ tracks: [row('a'), row('b'), row('c')], selectedTrackId: null });
            renderWithTooltip(<TrackListView />);
            expect(tabStopIds()).toEqual(['a']);
        });

        it('makes the first drawn row the tab stop when the selection is inside a collapsed folder', () => {
            vi.mocked(useTracks).mockReturnValue({
                tracks: [
                    row('a'),
                    row('folder', null, { kind: 'folder', collapsed: true }),
                    row('child', 'folder'),
                    row('b'),
                ],
                selectedTrackId: 'child',
            });
            renderWithTooltip(<TrackListView />);
            expect(screen.queryByTestId('track-child')).not.toBeInTheDocument();
            expect(tabStopIds()).toEqual(['a']);
        });

        it('makes the first drawn row the tab stop when the selection is hidden and hidden tracks are off', () => {
            vi.mocked(useTracks).mockReturnValue({
                tracks: [row('a'), row('b', null, { hidden: true }), row('c')],
                selectedTrackId: 'b',
            });
            renderWithTooltip(<TrackListView />);
            expect(screen.queryByTestId('track-b')).not.toBeInTheDocument();
            expect(tabStopIds()).toEqual(['a']);
        });

        it('makes the grid itself focusable only when no row is drawn', () => {
            vi.mocked(useTracks).mockReturnValue({ tracks: [], selectedTrackId: null });
            renderWithTooltip(<TrackListView />);
            expect(screen.getByRole('grid', { name: 'Track list' })).toHaveAttribute('tabindex', '-1');
        });

        it('keeps the grid out of the tab order while rows exist', () => {
            vi.mocked(useTracks).mockReturnValue({ tracks: [row('a'), row('b')], selectedTrackId: null });
            renderWithTooltip(<TrackListView />);
            expect(screen.getByRole('grid', { name: 'Track list' })).not.toHaveAttribute('tabindex');
        });

        it('keeps the selected row as the only tab stop while it is drawn', () => {
            vi.mocked(useTracks).mockReturnValue({ tracks: [row('a'), row('b'), row('c')], selectedTrackId: 'b' });
            renderWithTooltip(<TrackListView />);
            expect(tabStopIds()).toEqual(['b']);
        });

        it.each([
            [
                'a collapsed folder',
                [row('a'), row('folder', null, { kind: 'folder', collapsed: true }), row('child', 'folder'), row('c')],
                'child',
            ],
            ['a hidden track', [row('a'), row('b', null, { hidden: true }), row('c')], 'b'],
        ] as const)(
            'treats a selection inside %s like nothing selected for the arrow keys',
            (_name, tracks, selected) => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [...tracks], selectedTrackId: selected });
                renderWithTooltip(<TrackListView />);
                fireEvent.keyDown(screen.getByRole('grid'), { key: 'ArrowDown' });
                expect(selectTrack).toHaveBeenLastCalledWith('a');
                fireEvent.keyDown(screen.getByRole('grid'), { key: 'ArrowUp' });
                expect(selectTrack).toHaveBeenLastCalledWith('c');
                expect(selectTrack).toHaveBeenCalledTimes(2);
            }
        );
    });

    it('does nothing on ArrowDown at the last track', () => {
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({ id: 't1', name: 'A', kind: 'audio', parentId: null, collapsed: false, height: 64 }),
                normalizeTrack({ id: 't2', name: 'B', kind: 'midi', parentId: null, collapsed: false, height: 64 }),
            ],
            selectedTrackId: 't2',
        });
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'ArrowDown' });
        expect(selectTrack).not.toHaveBeenCalled();
    });

    it('enters clip mode on Enter when a track is selected', async () => {
        const { setWorkspaceMode } = await import('#/modules/WorkspaceShell/useCases');
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Enter' });
        expect(setWorkspaceMode).toHaveBeenCalledWith('clip');
    });

    it('claims Enter so the window-level shortcut layer never sees the keydown', async () => {
        // #3620 — Enter there is bound to transport.stopPlayback; one
        // keystroke must switch mode without also stopping playback.
        const { setWorkspaceMode } = await import('#/modules/WorkspaceShell/useCases');
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);

        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Enter' });

        expect(setWorkspaceMode).toHaveBeenCalledWith('clip');
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
    });

    it('leaves a click on empty list space unfocused, so Enter and Delete still reach the window shortcut layer', async () => {
        // A focusable grid would take focus on that click and claim Enter (clip mode
        // instead of stop) and Delete (the track confirm instead of the clips).
        const { setWorkspaceMode } = await import('#/modules/WorkspaceShell/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid');

        fireEvent.mouseDown(grid);
        grid.focus();
        fireEvent.click(grid);
        const focused = document.activeElement ?? document.body;
        fireEvent.keyDown(focused, { key: 'Enter' });
        fireEvent.keyDown(focused, { key: 'Delete' });

        expect(grid.hasAttribute('tabindex')).toBe(false);
        expect(focused).not.toBe(grid);
        expect(setWorkspaceMode).not.toHaveBeenCalled();
        expect(confirmUser).not.toHaveBeenCalled();
        expect(windowKeyDown).toHaveBeenCalledTimes(2);
        window.removeEventListener('keydown', windowKeyDown);
    });

    it('removes the selected track on Delete after user confirmation', async () => {
        const { removeTrack } = await import('../../../useCases/removeTrack');
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        vi.mocked(confirmUser).mockResolvedValue(true);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Delete' });
        // confirmUser is async; flush microtasks.
        await Promise.resolve();
        await Promise.resolve();
        // The Delete key takes the undoable `removeTrack` action, not the bare
        // use case, which captures no inverse (audit M-015). The end-to-end
        // undo is asserted in `trackDeleteUndo.integration.spec.tsx`.
        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'removeTrack', payload: { trackId: 't1' } },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
        expect(removeTrack).not.toHaveBeenCalled();
    });

    it('keeps the track when the user cancels deletion', async () => {
        const { removeTrack } = await import('../../../useCases/removeTrack');
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        vi.mocked(confirmUser).mockResolvedValue(false);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Backspace' });
        await Promise.resolve();
        await Promise.resolve();
        expect(removeTrack).not.toHaveBeenCalled();
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
    });

    it('stops the Delete keydown from reaching window before the confirmation resolves (#3602)', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        vi.mocked(confirmUser).mockResolvedValue(true);
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Delete' });
        // Asserted before any await: claiming the key must cut the bubble
        // path to window synchronously, so the global clip-delete shortcut
        // cannot fire whatever the confirmation later resolves to.
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        await Promise.resolve();
        await Promise.resolve();
        // The track deletion itself still runs once the user confirms.
        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'removeTrack', payload: { trackId: 't1' } },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
    });

    it('stops the Backspace keydown from reaching window when deletion is cancelled (#3602)', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        vi.mocked(confirmUser).mockResolvedValue(false);
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Backspace' });
        // Same synchronous claim as the confirmed flow: cancelling the
        // confirmation must not free the keydown to reach the global
        // clip-delete shortcut on window.
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        await Promise.resolve();
        await Promise.resolve();
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
    });

    it('ignores Backspace typed into the inline rename input (#3602)', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        renderWithTooltip(<TrackListView />);
        const input = screen.getByTestId('inline-rename-input');
        const backspaceEvent = createEvent.keyDown(input, { key: 'Backspace' });
        fireEvent(input, backspaceEvent);
        await Promise.resolve();
        await Promise.resolve();
        // The rename input owns the keystroke: no delete confirmation may
        // open and no removeTrack action may fire from the bubbled keydown.
        expect(confirmUser).not.toHaveBeenCalled();
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
        // Not cancelling matters as much as not acting: the native default
        // must survive or character deletion breaks inside the input.
        expect(backspaceEvent.defaultPrevented).toBe(false);
    });

    it('ignores ArrowDown, Enter, and Delete typed into the inline rename input (#3602)', async () => {
        const { setWorkspaceMode } = await import('#/modules/WorkspaceShell/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        renderWithTooltip(<TrackListView />);
        const input = screen.getByTestId('inline-rename-input');
        const arrowDownEvent = createEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent(input, arrowDownEvent);
        fireEvent.keyDown(input, { key: 'Enter' });
        const deleteEvent = createEvent.keyDown(input, { key: 'Delete' });
        fireEvent(input, deleteEvent);
        // The rename input owns every keystroke: arrows must not move the
        // track selection mid-edit, Enter must not enter clip mode, and
        // Delete must not open the track-delete confirmation.
        expect(selectTrack).not.toHaveBeenCalled();
        expect(setWorkspaceMode).not.toHaveBeenCalled();
        expect(confirmUser).not.toHaveBeenCalled();
        // Not cancelling matters as much as not acting: the native defaults
        // must survive or caret movement and character deletion break inside
        // the input. Enter has no meaningful default in a single-line
        // input, so it is not asserted.
        expect(arrowDownEvent.defaultPrevented).toBe(false);
        expect(deleteEvent.defaultPrevented).toBe(false);
    });

    it('claims Delete for a selected-but-hidden master track without confirming (#3602)', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
                normalizeTrack({
                    id: 't2',
                    name: 'Track 2',
                    kind: 'midi',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
                normalizeTrack({
                    id: 't3',
                    name: 'Master',
                    kind: 'master',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
            ],
            // The master track never appears in `visibleTracks`, so the
            // Delete branch finds no track to confirm — but it must still
            // claim the key.
            selectedTrackId: 't3',
        });
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('grid'), { key: 'Delete' });
        // Synchronous: the claim covers the selected-but-hidden case too,
        // so the bubble path to window is cut and the global layer cannot
        // delete the selected clips unconfirmed.
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        await Promise.resolve();
        await Promise.resolve();
        expect(confirmUser).not.toHaveBeenCalled();
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
    });

    it('claims Delete pressed on a header-band key for a hidden selection (#3602)', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
                normalizeTrack({
                    id: 't2',
                    name: 'Track 2',
                    kind: 'midi',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
                normalizeTrack({
                    id: 't3',
                    name: 'Master',
                    kind: 'master',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
            ],
            // The band's keys are focusable and sit beside the rows, and the
            // master track never appears in `visibleTracks` — the claim on
            // the outermost element must still cut the key from window.
            selectedTrackId: 't3',
        });
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Inline automation' }), { key: 'Delete' });
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        await Promise.resolve();
        await Promise.resolve();
        expect(confirmUser).not.toHaveBeenCalled();
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
    });

    it('claims Delete pressed on a header-band key and confirms for a visible selection (#3602)', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Inline automation' }), { key: 'Delete' });
        // Synchronous: the outermost-element claim cuts the bubble path to
        // window even though the gesture started in the header band, and
        // the header-band Delete opens the same confirmed track deletion
        // as a Delete from the rows.
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        await Promise.resolve();
        await Promise.resolve();
        expect(confirmUser).toHaveBeenCalledTimes(1);
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
    });

    it.each(
        ['Track options', 'Inline automation', 'Add track'].flatMap((keyName) => [
            { keyName, key: 'Delete' },
            { keyName, key: 'Backspace' },
        ])
    )('deletes no track on $key pressed on the $keyName header key (#3602)', async ({ keyName, key }) => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { confirmUser } = await import('#/utils/Notification/confirmUser');
        vi.mocked(confirmUser).mockResolvedValueOnce(false);
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        renderWithTooltip(<TrackListView />);

        fireEvent.keyDown(screen.getByRole('button', { name: keyName }), { key });

        // The list owns the key: the window layer would delete the selected clips unasked.
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        await Promise.resolve();
        await Promise.resolve();
        expect(confirmUser).toHaveBeenCalledTimes(1);
        expect(vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action)).not.toContainEqual(
            expect.objectContaining({ type: 'removeTrack' })
        );
    });

    it('reorders a track via drag and drop', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { container } = renderWithTooltip(<TrackListView />);
        const rows = container.querySelectorAll('[role="row"]');
        const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
        // Drag the second row onto the first.
        fireEvent.dragStart(rows[1]!, { dataTransfer });
        fireEvent.dragOver(rows[0]!, { dataTransfer });
        fireEvent.drop(rows[0]!, { dataTransfer });

        // The undoable `reorderTrack` action, not the bare use case (#4617).
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'reorderTrack',
            payload: { trackId: 't2', newIndex: 0 },
        });
    });

    it('marks the row under a drag as the drop target the forced-colours rule draws', () => {
        const drop = stylesheetRules().find((rule) => rule.selector.includes('[data-drop-target]'))!;
        const { container } = renderWithTooltip(<TrackListView />);
        const rows = container.querySelectorAll('[role="row"]');
        const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };

        fireEvent.dragStart(rows[1]!, { dataTransfer });
        expect(rows[0]!.matches(drop.selector)).toBe(false);
        fireEvent.dragOver(rows[0]!, { dataTransfer });

        expect(rows[0]!.matches(drop.selector)).toBe(true);
    });

    it.each(['mouse', 'pen'])(
        'marks the rows pressing, then used once the tap ends, until a %s moves over or enters them',
        (pointerType) => {
            renderWithTooltip(<TrackListView />);
            const grid = screen.getByRole('grid', { name: 'Track list' });
            const row = screen.getByTestId('track-t2');
            const touch = () => fireEvent.pointerDown(row, { pointerType: 'touch' });
            const mark = () => grid.getAttribute('data-touch-pointer');
            expect(mark()).toBeNull();

            touch();
            expect(mark()).toBe('pressing');

            fireEvent.pointerMove(row, { pointerType: 'touch' });
            fireEvent.pointerEnter(grid, { pointerType: 'touch' });
            touch();
            expect(mark()).toBe('pressing');

            fireEvent.click(row);
            expect(mark()).toBe('used');

            touch();
            expect(mark()).toBe('used');

            fireEvent.pointerMove(row, { pointerType });
            expect(mark()).toBeNull();

            touch();
            fireEvent.pointerEnter(grid, { pointerType });
            expect(mark()).toBeNull();

            touch();
            fireEvent.click(row);
            fireEvent.pointerEnter(grid, { pointerType });
            expect(mark()).toBeNull();
        }
    );

    it('marks the rows used when a touch press turns into a scroll', () => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid', { name: 'Track list' });
        const row = screen.getByTestId('track-t2');

        fireEvent.pointerDown(row, { pointerType: 'touch' });
        fireEvent.pointerCancel(row, { pointerType: 'touch' });

        expect(grid).toHaveAttribute('data-touch-pointer', 'used');
    });

    it('leaves the rows unmarked on a click or a cancel that no touch press led to', () => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid', { name: 'Track list' });
        const row = screen.getByTestId('track-t2');

        fireEvent.click(row);
        fireEvent.pointerCancel(row, { pointerType: 'mouse' });

        expect(grid).not.toHaveAttribute('data-touch-pointer');
    });

    it.each(['mouse', 'pen'])('leaves the rows unmarked on a %s press', (pointerType) => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid', { name: 'Track list' });

        fireEvent.pointerDown(screen.getByTestId('track-t2'), { pointerType });

        expect(grid).not.toHaveAttribute('data-touch-pointer');
    });

    it.each([
        { hovered: true, pressed: 'a key', mark: null },
        { hovered: false, pressed: 'a key', mark: 'pressing' },
        { hovered: true, pressed: 'the row beside its keys', mark: 'pressing' },
    ])('marks $mark on a touch press on $pressed of a row, hovered: $hovered', ({ hovered, pressed, mark }) => {
        renderWithTooltip(<TrackListView />);
        const grid = screen.getByRole('grid', { name: 'Track list' });
        const header = screen.getByTestId('track-t2');
        const row = header.closest('[data-track-id]')!;
        const key = document.createElement('button');
        header.append(key);
        // jsdom hovers nothing.
        const matches = row.matches.bind(row);
        vi.spyOn(row, 'matches').mockImplementation((selector) =>
            selector === ':hover' ? hovered : matches(selector)
        );

        fireEvent.pointerDown(pressed === 'a key' ? key : header, { pointerType: 'touch' });

        expect(grid.getAttribute('data-touch-pointer')).toBe(mark);
    });

    it('cycles track height from the Track options item', async () => {
        const { setTrackHeight } = await import('#/modules/Preferences/useCases');
        renderWithTooltip(<TrackListView />);
        openTrackOptions();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Track Height: Normal' }));
        // 'normal' -> next in [compact, normal, large] = 'large'.
        expect(setTrackHeight).toHaveBeenCalledWith('large');
    });

    it('creates a folder from the Track options item', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        renderWithTooltip(<TrackListView />);
        openTrackOptions();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add Folder' }));
        // The undoable `createFolder` action, not the bare use case (#4617).
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'createFolder',
            payload: { name: 'Folder 1' },
        });
    });

    it('adds an audio track through the registered addTrack action on the add-track menu click', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        const { addTrack } = await import('../../../useCases/addTrack');
        renderWithTooltip(<TrackListView />);
        // Radix DropdownMenu triggers open on pointerdown (see the
        // components/ui dropdown-menu spec for the canonical jsdom probe).
        fireEvent.pointerDown(screen.getByRole('button', { name: 'Add track' }), { pointerId: 1 });
        await waitFor(() => {
            expect(screen.getByTestId('add-track-audio')).toBeInTheDocument();
        });
        fireEvent.click(screen.getByTestId('add-track-audio'));
        // The undoable `addTrack` action, not the bare use case: the use case
        // captures no inverse, so a menu-created track left no history
        // (issue #3696). `trackCreateUndo.integration.spec.tsx` asserts the
        // resulting undo/redo end-to-end.
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'addTrack',
            // The track owner names it; the menu invents no name.
            payload: { kind: 'audio' },
        });
        expect(addTrack).not.toHaveBeenCalled();
    });

    it('adds a VCA track through the registered addTrack action from the add-track menu', async () => {
        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        renderWithTooltip(<TrackListView />);
        fireEvent.pointerDown(screen.getByRole('button', { name: 'Add track' }), { pointerId: 1 });
        await waitFor(() => {
            expect(screen.getByTestId('add-track-vca')).toBeInTheDocument();
        });
        fireEvent.click(screen.getByTestId('add-track-vca'));
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'addTrack',
            payload: { kind: 'vca' },
        });
    });

    it('seeds the canonical prompt draft without submitting the request', async () => {
        const { injectPromptDraft, submitAdmittedPromptRequest } = await import('#/modules/AiRuntime/useCases');
        renderWithTooltip(<TrackListView />);
        openTrackOptions();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Auto-Organize with AI…' }));
        await waitFor(() => {
            expect(injectPromptDraft).toHaveBeenCalledWith(expect.stringContaining('Auto-organize'));
        });
        expect(injectPromptDraft).toHaveBeenCalledTimes(1);
        expect(submitAdmittedPromptRequest).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('hides children of a collapsed folder from the visible list', () => {
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({
                    id: 'f1',
                    name: 'Folder',
                    kind: 'folder',
                    parentId: null,
                    collapsed: true,
                    height: 26,
                }),
                normalizeTrack({
                    id: 'child',
                    name: 'Child',
                    kind: 'audio',
                    parentId: 'f1',
                    collapsed: false,
                    height: 64,
                }),
            ],
            selectedTrackId: null,
        });
        renderWithTooltip(<TrackListView />);
        expect(screen.getByTestId('track-f1')).toBeInTheDocument();
        expect(screen.queryByTestId('track-child')).not.toBeInTheDocument();
    });

    it('hides the master track from the visible list', () => {
        const mockedUseTracks = vi.mocked(useTracks);
        mockedUseTracks.mockReturnValue({
            tracks: [
                normalizeTrack({ id: 't1', name: 'A', kind: 'audio', parentId: null, collapsed: false, height: 64 }),
                normalizeTrack({
                    id: 'master',
                    name: 'Master',
                    kind: 'master',
                    parentId: null,
                    collapsed: false,
                    height: 64,
                }),
            ],
            selectedTrackId: 't1',
        });
        renderWithTooltip(<TrackListView />);
        expect(screen.getByTestId('track-t1')).toBeInTheDocument();
        expect(screen.queryByTestId('track-master')).not.toBeInTheDocument();
    });
});

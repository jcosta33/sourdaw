import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { DAW_PANEL_SURFACE_BORDER_WIDTH } from '#/components/daw/DawPanelSurface';
import { scrollTimelineViewportHorizontallyFromWheel } from '#/modules/Arrangement/useCases';

import { type AutomationLane } from '../../../models/AutomationViewTypes';
import { type Track } from '../../../models/TrackViewTypes';
import { ArrangeFrame } from '../ArrangeView/ArrangeFrame';
import { AutomationBottomPanel } from '../AutomationBottomPanel';

const mocks = vi.hoisted(() => ({
    trackStore: { value: { tracks: [] as Track[], selectedTrackId: null as string | null } },
    timelineViewStore: {
        value: {
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 12,
            autoScrollEnabled: true,
        },
    },
    automationStore: { value: { lanes: [] as AutomationLane[] } },
    workspaceStore: { value: { trackListOpen: true, trackListWidth: 200 } },
    rawScrollTimeline: vi.fn(),
    scrollTimelineViewportHorizontallyFromWheel: vi.fn(),
    setAutomationMode: vi.fn(),
    addAutomationLane: vi.fn(),
    executeUserAppAction: vi.fn(() => Promise.resolve()),
    executeUserAppActionBatch: vi.fn(() => Promise.resolve()),
    toggleLaneCollapsed: vi.fn(),
    removeAutomationLane: vi.fn(),
    restoreAutomationLanes: vi.fn(),
    pushUndoEntry: vi.fn(),
    getAutomationParameterOptions: vi.fn(() => [
        { id: 'volume', name: 'Volume' },
        { id: 'pan', name: 'Pan' },
    ]),
}));

vi.mock('#/components/daw/DawBlockedState', () => ({
    DawBlockedState: ({ title, description }: { title: string; description: string }) => (
        <div data-testid="blocked-state">
            <span>{title}</span>
            <span>{description}</span>
        </div>
    ),
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({
        children,
        compact,
        className,
    }: {
        children: React.ReactNode;
        compact?: boolean;
        className?: string;
    }) => (
        <div className={className} data-compact={compact}>
            {children}
        </div>
    ),
}));

vi.mock('#/components/daw/DawPanelSurface', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/components/daw/DawPanelSurface')>();
    return {
        ...actual,
        DawPanelSurface: ({ children, className }: { children: React.ReactNode; className?: string }) => (
            <div className={className}>{children}</div>
        ),
    };
});

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    // The layout module reads the row heights from this barrel; the panel draws none of them.
    BEAT_RULER_HEIGHT: 22,
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT: 10,
    getAdjustmentLayerStripHeight: () => 0,
    getArrangementBarHeight: () => 0,
    BeatRulerBar: ({ showsPlayhead = false }: { showsPlayhead?: boolean }) => (
        <div data-testid="beat-ruler" data-shows-playhead={showsPlayhead}>
            Beat Ruler
        </div>
    ),
    TimelineChromeSurface: ({
        children,
        className,
        tone,
    }: {
        children?: React.ReactNode;
        className?: string;
        tone?: string;
    }) => (
        <div className={className} data-tone={tone}>
            {children}
        </div>
    ),
}));

vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: mocks.automationStore,
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: mocks.trackStore,
    timelineViewStore: mocks.timelineViewStore,
    scrollTimeline: mocks.rawScrollTimeline,
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    setAutomationMode: mocks.setAutomationMode,
    scrollTimelineViewportHorizontallyFromWheel: mocks.scrollTimelineViewportHorizontallyFromWheel,
}));

vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: mocks.workspaceStore,
    defaultWorkspaceState: { trackListOpen: true, trackListWidth: 200 },
}));

vi.mock('../AutomationView/AutomationLaneRow', () => ({
    AutomationLaneRow: ({
        lane,
        containerWidth,
        onCollapse,
    }: {
        lane: { id: string };
        containerWidth: number;
        onCollapse?: () => void;
    }) => (
        <div
            data-testid={`lane-row-${lane.id}`}
            data-width={containerWidth}
            data-has-collapse={String(typeof onCollapse === 'function')}
        >
            Lane {lane.id}
            {onCollapse ? (
                <button type="button" onClick={onCollapse}>
                    collapse-{lane.id}
                </button>
            ) : null}
        </div>
    ),
}));

vi.mock('../AutomationView/AutomationSidebarCell', () => ({
    AutomationSidebarCell: ({ children, className }: { children: React.ReactNode; className?: string }) => (
        <div className={className}>{children}</div>
    ),
}));

vi.mock('../AutomationView/AutomationControls', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../AutomationView/AutomationControls')>();
    return {
        ...actual,
        AutomationModeControl: ({ automationMode, laneCount }: { automationMode: string; laneCount: number }) => (
            <div data-testid="mode-control" data-mode={automationMode} data-count={laneCount} />
        ),
    };
});

vi.mock('../../helpers/automationViewHelpers', () => ({
    getAutomationParameterOptions: mocks.getAutomationParameterOptions,
    LANE_HEIGHT: 120,
}));

vi.mock('../../../models/AutomationViewTypes', () => ({
    // Type only
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
    executeUserAppActionBatch: mocks.executeUserAppActionBatch,
    pushUndoEntry: mocks.pushUndoEntry,
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    addAutomationLane: mocks.addAutomationLane,
    getSendAutomationBusId: () => null,
    toggleLaneCollapsed: mocks.toggleLaneCollapsed,
    removeAutomationLane: mocks.removeAutomationLane,
    restoreAutomationLanes: mocks.restoreAutomationLanes,
    getAutomationLaneCeiling: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: { value: unknown }, fallback?: unknown) => store.value ?? fallback),
}));

const makeTrack = (overrides: Partial<Track> = {}): Track => ({
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: 'var(--color-palette-steel)',
    clips: [],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 64,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'main',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
    ...overrides,
});

const renderSelectedTrack = () => {
    mocks.trackStore.value = {
        tracks: [makeTrack()],
        selectedTrackId: 'track-1',
    };
    mocks.workspaceStore.value = { trackListOpen: false, trackListWidth: 200 };

    const result = render(<AutomationBottomPanel />);
    const laneViewport = result.container.querySelector('.overflow-y-auto');
    if (!laneViewport) {
        throw new Error('Expected automation lane viewport to render');
    }

    return { laneViewport, ...result };
};

describe('AutomationBottomPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe(): void {}
                disconnect(): void {}
            }
        );
        mocks.getAutomationParameterOptions.mockReturnValue([
            { id: 'volume', name: 'Volume' },
            { id: 'pan', name: 'Pan' },
        ]);
        mocks.trackStore.value = { tracks: [], selectedTrackId: null };
        mocks.timelineViewStore.value = {
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 12,
            autoScrollEnabled: true,
        };
        mocks.automationStore.value = { lanes: [] };
        mocks.workspaceStore.value = { trackListOpen: true, trackListWidth: 200 };
    });

    it('should render without crashing', () => {
        render(<AutomationBottomPanel />);
        expect(screen.getByTestId('blocked-state')).toBeInTheDocument();
    });

    it('puts the name of a collapsed lane on an opaque ground above its curve', () => {
        mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
        mocks.automationStore.value.lanes = [
            {
                id: 'gain-lane',
                trackId: 'track-1',
                parameterId: 'gain',
                parameterName: 'Gain',
                // A curve, and so a name, is drawn from two points up.
                points: [
                    { beat: 0, value: 1, curve: 'linear', tension: 0 },
                    { beat: 4, value: 1.5, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: true,
                minValue: 0,
                maxValue: 2,
            },
        ];

        // The curve is drawn once the lane viewport has a width.
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(readonly receive: (entries: { contentRect: { width: number } }[]) => void) {}

                observe(): void {
                    this.receive([{ contentRect: { width: 480 } }]);
                }

                disconnect(): void {}
            }
        );

        render(<AutomationBottomPanel />);

        const curve = screen.getByRole('button', { name: 'Expand Gain lane' });
        expect(within(curve).getByText('Gain').parentElement).toHaveClass('z-10', 'rounded-micro', 'bg-surface-base');
    });

    it('removes a lane through one undoable entry that restores the lane with its points', () => {
        mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
        mocks.automationStore.value.lanes = [
            {
                id: 'gain-lane',
                trackId: 'track-1',
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [{ id: 'p1', beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 2,
            },
        ];

        render(<AutomationBottomPanel />);
        fireEvent.click(screen.getByRole('button', { name: 'Remove Gain lane' }));

        expect(mocks.removeAutomationLane).toHaveBeenCalledWith('gain-lane');
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);
        const [, undoFn] = mocks.pushUndoEntry.mock.calls[0]!;
        undoFn();
        expect(mocks.restoreAutomationLanes).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'gain-lane', points: [expect.objectContaining({ id: 'p1' })] })],
            ['gain-lane']
        );
    });

    it('should show blocked state when no track is selected', () => {
        render(<AutomationBottomPanel />);
        expect(screen.getByTestId('blocked-state')).toBeInTheDocument();
        expect(screen.getByText('No track selected')).toBeInTheDocument();
    });

    it('measures the mounted lane viewport after selecting a track and toggling the sidebar', () => {
        const observed = new Map<Element, (width: number) => void>();
        vi.stubGlobal(
            'ResizeObserver',
            class {
                private element: Element | undefined;

                constructor(readonly receive: (entries: { contentRect: { width: number } }[]) => void) {}

                observe(element: Element): void {
                    this.element = element;
                    observed.set(element, (width) => {
                        if (this.element === element) {
                            this.receive([{ contentRect: { width } }]);
                        }
                    });
                }

                disconnect(): void {
                    if (this.element) {
                        observed.delete(this.element);
                        this.element = undefined;
                    }
                }
            }
        );
        const width = vi
            .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
            .mockImplementation(() => (mocks.workspaceStore.value.trackListOpen ? 480 : 680));
        try {
            const view = render(<AutomationBottomPanel />);
            expect(screen.getByText('No track selected')).toBeVisible();
            mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
            view.rerender(<AutomationBottomPanel />);
            expect(screen.getByText('No automation lanes yet')).toBeVisible();

            mocks.automationStore.value.lanes = [
                {
                    id: 'gain-lane',
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 2,
                },
            ];
            const observeViewport = () => {
                expect(screen.queryByTestId('lane-row-gain-lane')).not.toBeInTheDocument();
                expect(observed.size).toBe(1);
                const observation = [...observed][0]!;
                expect(observation[0]).toBeInTheDocument();
                return observation;
            };

            const verifyWidths = (
                [element, resize]: [Element, (width: number) => void],
                firstWidth: number,
                resizedWidth: number
            ) => {
                act(() => resize(firstWidth));
                const row = screen.getByTestId('lane-row-gain-lane');
                expect(element).toContainElement(row);
                expect(row).toHaveAttribute('data-width', String(firstWidth));
                act(() => resize(resizedWidth));
                expect(row).toHaveAttribute('data-width', String(resizedWidth));
            };

            view.rerender(<AutomationBottomPanel />);
            let previousObservation = observeViewport();
            verifyWidths(previousObservation, 475.5, 321);

            for (const [open, firstWidth, resizedWidth] of [
                [false, 671.5, 532],
                [true, 453.5, 312],
            ] as const) {
                mocks.workspaceStore.value.trackListOpen = open;
                view.rerender(<AutomationBottomPanel />);
                const observation = observeViewport();
                const [previousElement, previousResize] = previousObservation;
                expect(previousElement).not.toBeInTheDocument();
                expect(observed.has(previousElement)).toBe(false);
                act(() => previousResize(123));
                expect(screen.queryByTestId('lane-row-gain-lane')).not.toBeInTheDocument();

                verifyWidths(observation, firstWidth, resizedWidth);
                previousObservation = observation;
            }
            view.unmount();
            expect(observed.size).toBe(0);
        } finally {
            width.mockRestore();
        }
    });

    describe('beat 1 under the arrangement’s frame', () => {
        const framePadding = () => {
            const { container, unmount } = render(<ArrangeFrame>{null}</ArrangeFrame>);
            const padding = Number.parseFloat((container.firstElementChild as HTMLElement).style.paddingLeft);
            unmount();
            return padding;
        };

        const renderPanel = (trackListOpen: boolean) => {
            mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
            mocks.workspaceStore.value = { trackListOpen, trackListWidth: 200 };
            render(<AutomationBottomPanel />);
            return screen.getByTestId('beat-ruler');
        };

        it('starts the ruler and lanes past the track list and the frame', () => {
            const padding = framePadding();
            const ruler = renderPanel(true);

            expect(padding).toBeGreaterThan(0);
            expect(ruler.closest('.grid')).toHaveStyle({
                gridTemplateColumns: `${200 + padding - DAW_PANEL_SURFACE_BORDER_WIDTH}px minmax(0,1fr)`,
            });
        });

        // No lanes under this ruler draw a playhead, so the ruler has to.
        it.each([true, false])('asks its ruler for the playhead, track list open: %s', (trackListOpen) => {
            expect(renderPanel(trackListOpen)).toHaveAttribute('data-shows-playhead', 'true');
        });

        it('keeps the frame’s inset with the track list closed', () => {
            const padding = framePadding();
            const ruler = renderPanel(false);

            expect(ruler.parentElement).toHaveStyle({
                paddingLeft: `${padding - DAW_PANEL_SURFACE_BORDER_WIDTH}px`,
            });
        });
    });

    it('lets the full track name wrap in its own header row', () => {
        const name = 'Long unbroken track identity with additional take and microphone details';
        mocks.trackStore.value = { tracks: [makeTrack({ name })], selectedTrackId: 'track-1' };
        render(<AutomationBottomPanel />);
        const label = screen.getByText(name);
        expect(label).toHaveClass('break-words', 'text-text-name');
        expect(label.closest('.h-7')).toBeNull();
        expect(screen.getByTestId('mode-control')).toHaveAttribute('data-count', '0');
    });

    it('adds the selected send target from the bottom panel picker', () => {
        mocks.getAutomationParameterOptions.mockReturnValue([{ id: 'send:room', name: 'Send: Room' }]);
        renderSelectedTrack();
        fireEvent.click(screen.getByRole('button', { name: 'Add Lane' }));
        fireEvent.click(within(screen.getByRole('menu')).getByRole('button', { name: 'Send: Room' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'addAutomationLane',
                payload: {
                    trackId: 'track-1',
                    parameterId: 'send:room',
                    parameterName: 'Send: Room',
                    laneId: expect.stringMatching(/^auto-/),
                },
            },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('puts the add-lane action inside the empty state it explains', () => {
        const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
        try {
            renderSelectedTrack();

            const title = screen.getByText('No automation lanes yet');
            const emptyState = title.closest<HTMLElement>('.daw-empty-state-surface');
            if (emptyState === null) {
                throw new Error('Expected the real compact empty-state surface');
            }
            expect(emptyState).toHaveClass('gap-1.5', 'p-4');
            expect(title).toHaveClass('text-xs');
            const addLaneButton = within(emptyState).getByRole('button', { name: 'Add Lane' });
            expect(addLaneButton).toBeInTheDocument();

            fireEvent.click(addLaneButton);
            const menu = screen.getByRole('menu');
            expect(menu).toHaveTextContent('Add parameter');
            fireEvent.click(within(menu).getByRole('button', { name: 'Volume' }));

            expect(mocks.addAutomationLane).not.toHaveBeenCalled();
            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
                {
                    type: 'addAutomationLane',
                    payload: {
                        trackId: 'track-1',
                        parameterId: 'volume',
                        parameterName: 'Volume',
                        laneId: expect.stringMatching(/^auto-/),
                    },
                },
                expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
            );
        } finally {
            clientWidth.mockRestore();
        }
    });

    it('batches a missing built-in device base value with addAutomationLane', () => {
        mocks.getAutomationParameterOptions.mockReturnValue([
            { id: 'dutch-oven-1:decay_eq_2', name: 'Proof Chamber → Decay EQ Mid' },
        ]);
        mocks.trackStore.value = {
            tracks: [
                makeTrack({
                    devices: [
                        {
                            id: 'dutch-oven-1',
                            name: 'Proof Chamber',
                            type: 'dutch-oven',
                            bypassed: false,
                            parameterValues: { mix: 1 },
                        },
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
        };
        mocks.workspaceStore.value = { trackListOpen: false, trackListWidth: 200 };

        render(<AutomationBottomPanel />);
        const addLaneButton = screen.getByRole('button', { name: 'Add Lane' });
        fireEvent.click(addLaneButton);
        const menu = screen.getByRole('menu');
        fireEvent.click(within(menu).getByRole('button', { name: 'Proof Chamber → Decay EQ Mid' }));

        expect(mocks.addAutomationLane).not.toHaveBeenCalled();
        expect(mocks.executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                expect.objectContaining({
                    type: 'setDeviceParameter',
                    payload: expect.objectContaining({
                        deviceId: 'dutch-oven-1',
                        paramId: 'decay_eq_2',
                        value: 1,
                        expectedValuePresent: false,
                        automationRecordingPolicy: 'suppressed',
                    }),
                }),
                {
                    type: 'addAutomationLane',
                    payload: {
                        trackId: 'track-1',
                        parameterId: 'dutch-oven-1:decay_eq_2',
                        parameterName: 'Proof Chamber → Decay EQ Mid',
                        laneId: expect.stringMatching(/^auto-/),
                    },
                },
            ],
            expect.objectContaining({ groupLabel: expect.any(String) })
        );
    });

    it('should route horizontal wheel movement through the Arrangement horizontal scroll use case', () => {
        const { laneViewport } = renderSelectedTrack();

        fireEvent.wheel(laneViewport, {
            deltaX: 32,
            deltaY: 4,
            shiftKey: false,
        });

        expect(scrollTimelineViewportHorizontallyFromWheel).toHaveBeenCalledTimes(1);
        expect(scrollTimelineViewportHorizontallyFromWheel).toHaveBeenCalledWith({
            deltaX: 32,
            deltaY: 4,
            shiftKey: false,
        });
        expect(mocks.rawScrollTimeline).not.toHaveBeenCalled();
    });

    it('should route shift wheel movement through the Arrangement horizontal scroll use case', () => {
        const { laneViewport } = renderSelectedTrack();

        fireEvent.wheel(laneViewport, {
            deltaX: 0,
            deltaY: 28,
            shiftKey: true,
        });

        expect(scrollTimelineViewportHorizontallyFromWheel).toHaveBeenCalledTimes(1);
        expect(scrollTimelineViewportHorizontallyFromWheel).toHaveBeenCalledWith({
            deltaX: 0,
            deltaY: 28,
            shiftKey: true,
        });
        expect(mocks.rawScrollTimeline).not.toHaveBeenCalled();
    });

    it('should delegate vertical-only wheel movement to the Arrangement horizontal scroll policy', () => {
        const { laneViewport } = renderSelectedTrack();

        fireEvent.wheel(laneViewport, {
            deltaX: 2,
            deltaY: 36,
            shiftKey: false,
        });

        expect(scrollTimelineViewportHorizontallyFromWheel).toHaveBeenCalledTimes(1);
        expect(scrollTimelineViewportHorizontallyFromWheel).toHaveBeenCalledWith({
            deltaX: 2,
            deltaY: 36,
            shiftKey: false,
        });
        expect(mocks.rawScrollTimeline).not.toHaveBeenCalled();
    });

    describe('lane collapse and expand controls with hidden track list', () => {
        const stubPositiveResizeObserver = () => {
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    constructor(readonly receive: (entries: { contentRect: { width: number } }[]) => void) {}

                    observe(): void {
                        this.receive([{ contentRect: { width: 480 } }]);
                    }

                    disconnect(): void {}
                }
            );
        };

        it('exposes a collapse control on each expanded lane when the track list is hidden', () => {
            stubPositiveResizeObserver();
            mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
            mocks.workspaceStore.value = { trackListOpen: false, trackListWidth: 200 };
            mocks.automationStore.value.lanes = [
                {
                    id: 'gain-lane',
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 2,
                },
                {
                    id: 'pan-lane',
                    trackId: 'track-1',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: -1,
                    maxValue: 1,
                },
            ];

            render(<AutomationBottomPanel />);

            expect(screen.getByTestId('lane-row-gain-lane')).toHaveAttribute('data-has-collapse', 'true');
            expect(screen.getByTestId('lane-row-pan-lane')).toHaveAttribute('data-has-collapse', 'true');

            fireEvent.click(screen.getByRole('button', { name: 'collapse-gain-lane' }));
            expect(mocks.toggleLaneCollapsed).toHaveBeenCalledWith('gain-lane');

            fireEvent.click(screen.getByRole('button', { name: 'collapse-pan-lane' }));
            expect(mocks.toggleLaneCollapsed).toHaveBeenCalledWith('pan-lane');
        });

        it('does not pass onCollapse to lane rows when the track list is open', () => {
            stubPositiveResizeObserver();
            mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
            mocks.workspaceStore.value = { trackListOpen: true, trackListWidth: 200 };
            mocks.automationStore.value.lanes = [
                {
                    id: 'gain-lane',
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 2,
                },
            ];

            render(<AutomationBottomPanel />);

            expect(screen.getByTestId('lane-row-gain-lane')).toHaveAttribute('data-has-collapse', 'false');
            expect(screen.queryByRole('button', { name: 'collapse-gain-lane' })).not.toBeInTheDocument();
        });

        it.each([
            ['zero points', []],
            ['one point', [{ beat: 0, value: 1, curve: 'linear' as const, tension: 0 }]],
        ])(
            'keeps the expand control and label on a collapsed lane with %s when the track list is hidden',
            (_label, points) => {
                stubPositiveResizeObserver();
                mocks.trackStore.value = { tracks: [makeTrack()], selectedTrackId: 'track-1' };
                mocks.workspaceStore.value = { trackListOpen: false, trackListWidth: 200 };
                mocks.automationStore.value.lanes = [
                    {
                        id: 'gain-lane',
                        trackId: 'track-1',
                        parameterId: 'gain',
                        parameterName: 'Gain',
                        points,
                        objects: [],
                        visible: true,
                        enabled: true,
                        collapsed: true,
                        minValue: 0,
                        maxValue: 2,
                    },
                ];

                render(<AutomationBottomPanel />);

                const expandButton = screen.getByRole('button', { name: 'Expand Gain lane' });
                expect(expandButton).toHaveAttribute('aria-expanded', 'false');
                expect(within(expandButton).getByText('Gain')).toBeInTheDocument();
                expect(expandButton.querySelector('svg:not(.lucide)')).toBeNull();

                fireEvent.click(expandButton);
                expect(mocks.toggleLaneCollapsed).toHaveBeenCalledWith('gain-lane');
            }
        );
    });
});

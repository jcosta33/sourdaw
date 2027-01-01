import { Component, type ReactNode } from 'react';

import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { type Store } from '#/infra/store/types';
import { automationStore } from '#/modules/Automation/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { setTrackHeight } from '#/modules/Preferences/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { createTrack, type Clip, type Track } from '../../../models/Track';
import { clipSelectionStore } from '../../../stores/clipSelectionStore';
import { defaultSoloModeState, soloModeStore } from '../../../stores/soloModeStore';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { setAutoScroll, setScrollX, setTimelineViewportSize, zoomTimeline } from '../../../stores/timelineViewStore';
import { toggleInlineAutomation } from '../../../useCases/timelineEditing/toggleInlineAutomation';
import { useTimelineGestures } from '../../hooks/useTimelineGestures';
import { useTimelineInteractions } from '../../hooks/useTimelineInteractions';
import { createTimelineRenderer } from '../../renderers/createTimelineRenderer';
import { TimelineSurface } from '../TimelineSurface';

// Capture the zoom/scroll handlers the component registers, so the effect
// callbacks (zoom-to-fit, zoom-to-selection, scroll-to-playhead) can be
// invoked directly rather than through their global event bus.
const zoomHandlers = vi.hoisted(() => ({
    fit: null as null | (() => void),
    selection: null as null | ((range: { startBeat: number; endBeat: number }) => void),
    playhead: null as null | (() => void),
    trackStoreRef: { current: null as null | Store<unknown> },
    warpStateStoreRef: { current: null as null | Store<unknown> },
    timelineViewStoreRef: { current: null as null | Store<unknown> },
    transportStoreRef: { current: null as null | Store<unknown> },
}));

const createReactiveStoreFixture = vi.hoisted(() => {
    return <TData,>({ initialValue }: { initialValue: TData | null }): Store<TData> => {
        let currentValue = initialValue;
        const subscribers = new Set<(value: TData | null) => void>();
        const reactListeners = new Set<() => void>();

        const notify = (): void => {
            for (const subscriber of subscribers) {
                subscriber(currentValue);
            }
            for (const listener of reactListeners) {
                listener();
            }
        };

        const store: Store<TData> = {
            get value(): TData | null {
                return currentValue;
            },
            set(value: TData | null): void {
                currentValue = value;
                notify();
            },
            trySet(value: TData | null): boolean {
                store.set(value);
                // An in-memory fake has no backing store that can refuse a write.
                return true;
            },
            update(updater: (current: TData | null) => TData | null): void {
                store.set(updater(currentValue));
            },
            clear(): void {
                store.set(null);
            },
            hydrate(): void {},
            subscribe(callback: (value: TData | null) => void): () => void {
                subscribers.add(callback);
                return () => {
                    subscribers.delete(callback);
                };
            },
            subscribeReact(listener: () => void): () => void {
                reactListeners.add(listener);
                return () => {
                    reactListeners.delete(listener);
                };
            },
            getSnapshot(): TData | null {
                return currentValue;
            },
        };

        return store;
    };
});

// Mock external dependencies
vi.mock('../../renderers/createTimelineRenderer', () => ({
    createTimelineRenderer: vi.fn((canvas: HTMLCanvasElement) =>
        Promise.resolve({
            // Mirror createCanvasRenderer.resize / createWebGpuRenderer.resize:
            // both size the backing store in DEVICE pixels (CSS px × dpr) while
            // the CSS box stays in CSS pixels. The stub has to reproduce that so
            // unit-mixing in the consumer is observable (audit M-013).
            resize: vi.fn((w: number, h: number) => {
                const dpr = window.devicePixelRatio || 1;
                canvas.width = w * dpr;
                canvas.height = h * dpr;
                canvas.style.width = `${w}px`;
                canvas.style.height = `${h}px`;
            }),
            render: vi.fn(),
            dispose: vi.fn(),
        })
    ),
}));

const pendingGain = vi.hoisted(() => ({
    active: false,
    preview: {
        confirmationId: 'gain-confirmation',
        laneId: 'gain-lane',
        trackId: 'bass',
        points: [
            { beat: 2, value: 0.25 },
            { beat: 6, value: 0.75 },
        ],
        valueAtBeat: (beat: number) => 0.25 + (beat - 2) / 8,
    },
}));
vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    getPendingGainAutomationPreviewSource: () => ({
        getSnapshot: () => (pendingGain.active ? pendingGain.preview : null),
        subscribeReact: () => () => {},
    }),
}));

const renderModelRef = vi.hoisted(() => ({
    tracks: [] as Array<{ id: string; height: number; variationLanes?: unknown[]; automationLanes?: unknown[] }>,
}));
vi.mock('../../../useCases/buildTimelineRenderModel', () => ({
    buildTimelineRenderModel: vi.fn(() => ({ tracks: renderModelRef.tracks })),
}));

vi.mock('../../../stores/timelineViewStore', () => {
    const store = createReactiveStoreFixture<{
        scrollX: number;
        scrollY: number;
        pixelsPerBeat: number;
        autoScrollEnabled: boolean;
    }>({
        initialValue: { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true },
    });
    zoomHandlers.timelineViewStoreRef.current = store;
    // Mirror the real store's own setters (and their clamp rules) against this
    // fixture, so the component's writes exercise the same clamp behaviour the
    // production `timelineViewStore` module provides.
    const setScrollX = (scrollX: number): void => {
        const state = store.value;
        if (!state) {
            return;
        }
        store.set({ ...state, scrollX: Math.max(0, scrollX) });
    };
    // scrollStartBeat is a BEAT position, not a pixel offset — the real
    // store derives scrollX from it using the CLAMPED pixelsPerBeat, so this
    // fixture must too.
    const setTimelineZoom = (pixelsPerBeat: number, scrollStartBeat: number): void => {
        const state = store.value;
        if (!state) {
            return;
        }
        const clampedPixelsPerBeat = Math.max(2, Math.min(80, pixelsPerBeat));
        store.set({
            ...state,
            pixelsPerBeat: clampedPixelsPerBeat,
            scrollX: Math.max(0, scrollStartBeat * clampedPixelsPerBeat),
        });
    };
    return {
        timelineViewStore: store,
        setAutoScroll: vi.fn(),
        setTimelineViewportSize: vi.fn(),
        // This fixture holds no viewport height and no rows, so there is nothing for the vertical bar to show.
        getTimelineMaxScrollY: vi.fn(() => 0),
        setScrollX: vi.fn(setScrollX),
        setTimelineZoom: vi.fn(setTimelineZoom),
        zoomTimeline: vi.fn(),
        scrollTimeline: vi.fn(),
        setScrollY: vi.fn(),
        setTimelineViewportHeight: vi.fn(),
    };
});

const scheduler = vi.hoisted(() => ({
    loop: null as null | (() => void),
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: vi.fn((_id: string, loop: () => void) => {
            scheduler.loop = loop;
        }),
        unregister: vi.fn(),
    },
}));

const presenceOverlayLoader = vi.hoisted(() => ({ loadPresenceOverlay: vi.fn<() => Promise<unknown>>() }));
vi.mock('../loadPresenceOverlay', () => ({ loadPresenceOverlay: presenceOverlayLoader.loadPresenceOverlay }));

vi.mock('../ClipContextMenu', () => ({
    ClipContextMenu: ({ onClose }: any) => (
        <div data-testid="clip-menu">
            <button onClick={onClose}>Close</button>
        </div>
    ),
}));

vi.mock('../TimelineEmptyMenu', () => ({
    TimelineEmptyMenu: ({ onClose }: any) => (
        <div data-testid="empty-menu">
            <button onClick={onClose}>Close</button>
        </div>
    ),
}));

vi.mock('../../hooks/useTimelineInteractions', () => ({
    useTimelineInteractions: vi.fn<() => Record<string, unknown>>(() => ({
        handleMouseDown: vi.fn<() => void>(),
        handleMouseMove: vi.fn<() => void>(),
        handleMouseUp: vi.fn<() => void>(),
        handleMouseLeave: vi.fn<() => void>(),
        handleDoubleClick: vi.fn<() => void>(),
        handleContextMenu: vi.fn<() => void>(),
        handlePointerDown: vi.fn<() => void>(),
        handlePointerMove: vi.fn<() => void>(),
        handlePointerUp: vi.fn<() => void>(),
        handlePointerCancel: vi.fn<() => void>(),
        handleFileDrop: vi.fn<() => void>(),
        getCursor: vi.fn<() => string>(() => 'default'),
        setIsDragOver: vi.fn<() => void>(),
        isDragOver: false,
        isImporting: false,
        rubberBand: null,
        contextMenu: null,
        setContextMenu: vi.fn<() => void>(),
    })),
}));

vi.mock('#/modules/WorkspaceShell/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/stores')>()),
    workspaceStore: createReactiveStoreFixture({ initialValue: {} }),
}));

vi.mock('#/modules/Collaboration/presentations/views', () => ({
    PresenceOverlay: (props: Record<string, unknown>) => {
        // Expose the coordinate-mapping callbacks so they can be invoked
        // directly: the real overlay is mocked away, so the beatToX /
        // trackIdToCenterY closures would otherwise never run.
        (globalThis as { __presenceProps?: Record<string, unknown> }).__presenceProps = props;
        return <div data-testid="presence-overlay">Presence</div>;
    },
}));

vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: createReactiveStoreFixture({ initialValue: {} }),
}));

vi.mock('../../../stores/trackStore', () => {
    const store = createReactiveStoreFixture({ initialValue: { tracks: [], selectedTrackId: null } });
    zoomHandlers.trackStoreRef.current = store;
    return { trackStore: store };
});

vi.mock('../../../stores/takeLaneStore', () => ({
    takeLaneStore: createReactiveStoreFixture({ initialValue: { lanes: [] } }),
}));

vi.mock('../../../stores/warpStates', () => {
    const store = createReactiveStoreFixture({ initialValue: { states: {} } });
    zoomHandlers.warpStateStoreRef.current = store;
    return { warpStateStore: store };
});

vi.mock('#/modules/Transport/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/stores')>();
    const store = createReactiveStoreFixture({ initialValue: { isPlaying: false } });
    zoomHandlers.transportStoreRef.current = store;
    return {
        ...actual,
        transportStore: store,
        playheadPositionRef: { current: 0 },
        tempoMapStore: createReactiveStoreFixture({ initialValue: {} }),
        timeSignatureMapStore: createReactiveStoreFixture({ initialValue: {} }),
    };
});

vi.mock('../../../stores/markerStore', () => ({
    markerStore: createReactiveStoreFixture({ initialValue: { markers: [] } }),
}));

vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>()),
    onScrollToPlayhead: vi.fn((handler: () => void) => {
        zoomHandlers.playhead = handler;
        return () => {};
    }),
    onZoomToSelection: vi.fn((handler: (range: { startBeat: number; endBeat: number }) => void) => {
        zoomHandlers.selection = handler;
        return () => {};
    }),
    onZoomToFit: vi.fn((handler: () => void) => {
        zoomHandlers.fit = handler;
        return () => {};
    }),
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

class TestAppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state: { failed: boolean } = { failed: false };

    static getDerivedStateFromError(): { failed: boolean } {
        return { failed: true };
    }

    render(): ReactNode {
        if (this.state.failed) {
            return <p>Something went wrong</p>;
        }
        return this.props.children;
    }
}

const enablePresenceOverlayLoader = async (): Promise<void> => {
    const { PresenceOverlay } = await import('#/modules/Collaboration/presentations/views');
    presenceOverlayLoader.loadPresenceOverlay.mockImplementation(async () => PresenceOverlay);
};

beforeEach(() => {
    // Tests that do not exercise presence keep its optional chunk pending, as it
    // is before the browser has fetched it; presence tests opt in explicitly.
    presenceOverlayLoader.loadPresenceOverlay.mockReset();
    presenceOverlayLoader.loadPresenceOverlay.mockImplementation(() => new Promise<unknown>(() => undefined));
});

describe('TimelineSurface', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);
        expect(container.firstChild).toBeTruthy();
    });

    it('marks the surface and its canvas for the tour', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);

        const marked = container.querySelector('[data-onboarding="timeline"]');
        expect(marked).toContainElement(container.querySelector('canvas'));
    });

    it('marks the timeline surface as a selection-delete focus scope', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);

        const scoped = container.querySelector('[data-selection-delete-scope]');
        expect(scoped).not.toBeNull();
        expect(scoped).toContainElement(container.querySelector('canvas'));
    });

    it('should render canvas element', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toBeInTheDocument();
    });

    it('should have correct aria attributes on canvas', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toHaveAttribute('aria-label', 'Timeline editor surface');
    });

    it('shows keyboard focus and clears the indicator for pointer interaction without blurring', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);
        const canvas = container.querySelector('canvas')!;

        act(() => canvas.focus());
        expect(canvas).toHaveClass('focus-visible:outline-ring', 'forced-colors:focus-visible:daw-forced-focus');

        fireEvent.pointerDown(canvas, { pointerType: 'mouse' });
        expect(canvas).toHaveFocus();
        expect(canvas).not.toHaveClass('focus-visible:outline-ring');

        fireEvent.keyDown(canvas, { key: 'ArrowRight' });
        expect(canvas).toHaveFocus();
        expect(canvas).toHaveClass('focus-visible:outline-ring');

        fireEvent.pointerDown(canvas, { pointerType: 'touch' });
        act(() => canvas.blur());
        act(() => canvas.focus());
        expect(canvas).toHaveClass('focus-visible:outline-ring');
    });

    it('restores focus styling when a pointer interaction did not focus the canvas', () => {
        const { container } = renderWithTooltip(
            <>
                <button>Other control</button>
                <TimelineSurface />
            </>
        );
        const canvas = container.querySelector('canvas')!;
        const button = screen.getByRole('button', { name: 'Other control' });

        act(() => button.focus());
        fireEvent.pointerDown(canvas, { pointerType: 'touch' });
        expect(button).toHaveFocus();
        expect(canvas).not.toHaveClass('focus-visible:outline-ring');

        act(() => canvas.focus());
        expect(canvas).toHaveFocus();
        expect(canvas).toHaveClass('focus-visible:outline-ring', 'forced-colors:focus-visible:daw-forced-focus');
    });

    it('keeps the measured canvas viewport free of the Browse control', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);

        expect(container.querySelector('canvas')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Browse timeline clips' })).not.toBeInTheDocument();
        expect(screen.queryByRole('listbox', { name: 'Timeline clips' })).not.toBeInTheDocument();
    });

    it('observes the rendered container and reports both canvas viewport dimensions', () => {
        const resizeCallbacks: ResizeObserverCallback[] = [];
        const observedTargets: Element[] = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: ResizeObserverCallback) {
                    resizeCallbacks.push(callback);
                }
                observe(target: Element): void {
                    observedTargets.push(target);
                }
                unobserve(): void {}
                disconnect(): void {}
            }
        );

        try {
            const { container } = renderWithTooltip(<TimelineSurface />);
            const canvasContainer = container.querySelector('canvas')?.parentElement;
            expect(canvasContainer).not.toBeNull();
            expect(observedTargets).toContain(canvasContainer);
            expect(setTimelineViewportSize).not.toHaveBeenCalled();

            for (const callback of resizeCallbacks) {
                callback(
                    [{ contentRect: new DOMRectReadOnly(0, 0, 900, 312) } as ResizeObserverEntry],
                    {} as ResizeObserver
                );
            }

            expect(setTimelineViewportSize).toHaveBeenCalledWith({ viewportWidth: 900, viewportHeight: 312 });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('remeasures equal numeric working views on each deferred restore without a resize or remount', () => {
        const measure = vi
            .spyOn(HTMLDivElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, 0, 500, 50));
        try {
            const view = {
                scrollX: 9000,
                scrollY: 900,
                pixelsPerBeat: 10,
                autoScrollEnabled: false,
                viewportWidth: 500,
                viewportHeight: 50,
                viewportMeasurementRevision: 0,
            };
            act(() => zoomHandlers.timelineViewStoreRef.current?.set(view));
            renderWithTooltip(<TimelineSurface />);
            vi.mocked(setTimelineViewportSize).mockClear();
            measure.mockClear();

            act(() => {
                zoomHandlers.timelineViewStoreRef.current?.set({ ...view, viewportMeasurementRevision: 1 });
            });

            expect(measure).toHaveBeenCalled();
            expect(setTimelineViewportSize).toHaveBeenCalledWith({ viewportWidth: 500, viewportHeight: 50 });
            vi.mocked(setTimelineViewportSize).mockClear();
            measure.mockClear();
            act(() => {
                zoomHandlers.timelineViewStoreRef.current?.set({ ...view, viewportMeasurementRevision: 2 });
            });
            expect(measure).toHaveBeenCalled();
            expect(setTimelineViewportSize).toHaveBeenCalledExactlyOnceWith({ viewportWidth: 500, viewportHeight: 50 });
        } finally {
            measure.mockRestore();
        }
    });

    it('should render PresenceOverlay', async () => {
        await enablePresenceOverlayLoader();
        renderWithTooltip(<TimelineSurface />);
        expect(await screen.findByTestId('presence-overlay')).toBeInTheDocument();
    });

    it('keeps the timeline usable when the optional presence overlay chunk rejects, then retries it', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const failure = new Error('Failed to fetch dynamically imported module');
        presenceOverlayLoader.loadPresenceOverlay.mockRejectedValueOnce(failure).mockImplementationOnce(async () => {
            const { PresenceOverlay } = await import('#/modules/Collaboration/presentations/views');
            return PresenceOverlay;
        });

        try {
            const { container } = renderWithTooltip(
                <TestAppErrorBoundary>
                    <TimelineSurface />
                </TestAppErrorBoundary>
            );
            expect(container.querySelector('canvas')).toBeInTheDocument();

            await act(async () => {});

            expect(container.querySelector('canvas')).toBeInTheDocument();
            expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
            expect(screen.queryByTestId('presence-overlay')).not.toBeInTheDocument();
            expect(warn).toHaveBeenCalledExactlyOnceWith(
                '[Arrangement] Could not load the presence overlay; retrying later',
                failure
            );

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_000);
            });

            expect(screen.getByTestId('presence-overlay')).toBeInTheDocument();
            expect(container.querySelector('canvas')).toBeInTheDocument();
            expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
            expect(presenceOverlayLoader.loadPresenceOverlay).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
            vi.useRealTimers();
        }
    });

    it('should handle drag over state', () => {
        const mockedUseTimelineInteractions = vi.mocked(useTimelineInteractions);
        mockedUseTimelineInteractions.mockReturnValue({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp: vi.fn(),
            handleMouseLeave: vi.fn(),
            handleDoubleClick: vi.fn(),
            handleContextMenu: vi.fn(),
            handlePointerDown: vi.fn(),
            handlePointerMove: vi.fn(),
            handlePointerUp: vi.fn(),
            handlePointerCancel: vi.fn(),
            handleFileDrop: vi.fn(),
            getCursor: vi.fn(() => 'default'),
            setIsDragOver: vi.fn(),
            isDragOver: true,
            isImporting: false,
            rubberBand: null,
            contextMenu: null,
            setContextMenu: vi.fn(),
        });

        renderWithTooltip(<TimelineSurface />);
        expect(screen.getByText('Drop audio or MIDI files here')).toBeInTheDocument();
    });

    it('should handle importing state', () => {
        const mockedUseTimelineInteractions = vi.mocked(useTimelineInteractions);
        mockedUseTimelineInteractions.mockReturnValue({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp: vi.fn(),
            handleMouseLeave: vi.fn(),
            handleDoubleClick: vi.fn(),
            handleContextMenu: vi.fn(),
            handlePointerDown: vi.fn(),
            handlePointerMove: vi.fn(),
            handlePointerUp: vi.fn(),
            handlePointerCancel: vi.fn(),
            handleFileDrop: vi.fn(),
            getCursor: vi.fn(() => 'default'),
            setIsDragOver: vi.fn(),
            isDragOver: false,
            isImporting: true,
            rubberBand: null,
            contextMenu: null,
            setContextMenu: vi.fn(),
        });

        renderWithTooltip(<TimelineSurface />);
        expect(screen.getByText('Importing audio…')).toBeInTheDocument();
    });

    it('should have relative flex container', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);
        expect(container.firstChild).toHaveClass('relative');
        expect(container.firstChild).toHaveClass('flex-1');
    });

    it('should have overflow hidden', () => {
        const { container } = renderWithTooltip(<TimelineSurface />);
        expect(container.firstChild).toHaveClass('overflow-hidden');
    });

    it('reserves the selected visible track height for the canvas', () => {
        zoomHandlers.trackStoreRef.current?.set({
            tracks: [makeTrack({ id: 'selected', kind: 'midi', height: 96 })],
            selectedTrackId: 'selected',
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        expect(container.firstChild).toHaveStyle({ minHeight: '96px' });
    });

    it('skips a hidden selected track for the canvas floor unless hidden tracks are shown', () => {
        zoomHandlers.trackStoreRef.current?.set({
            tracks: [
                makeTrack({ id: 'selected', kind: 'midi', height: 96, hidden: true }),
                makeTrack({ id: 'other', kind: 'midi', height: 64 }),
            ],
            selectedTrackId: 'selected',
        });
        try {
            const { container, unmount } = renderWithTooltip(<TimelineSurface />);
            expect(container.firstChild).toHaveStyle({ minHeight: '64px' });
            unmount();

            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
            const shown = renderWithTooltip(<TimelineSurface />);
            expect(shown.container.firstChild).toHaveStyle({ minHeight: '96px' });
        } finally {
            timelineEditingStore.set(defaultTimelineEditingState);
        }
    });

    it('updates the canvas floor and paints scaled rows while transport is paused', async () => {
        const previousMode = preferencesStore.value?.trackHeight ?? 'normal';
        const selectedTrack = makeTrack({ id: 'selected', kind: 'midi', height: 96 });
        try {
            setTrackHeight('normal');
            scheduler.loop = null;
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
            zoomHandlers.trackStoreRef.current?.set({ tracks: [selectedTrack], selectedTrackId: selectedTrack.id });
            renderModelRef.tracks = [{ id: selectedTrack.id, height: 96 }];
            const { container } = renderWithTooltip(<TimelineSurface />);
            expect(container.firstChild).toHaveStyle({ minHeight: '96px' });
            await waitFor(() => expect(scheduler.loop).not.toBeNull());
            const renderer = await vi.mocked(createTimelineRenderer).mock.results.at(-1)!.value;
            act(() => scheduler.loop!());
            expect(renderer.render).toHaveBeenLastCalledWith({ tracks: [{ id: selectedTrack.id, height: 96 }] });
            vi.mocked(renderer.render).mockClear();
            act(() => scheduler.loop!());
            expect(renderer.render).not.toHaveBeenCalled();

            renderModelRef.tracks = [{ id: selectedTrack.id, height: 60 }];
            act(() => setTrackHeight('compact'));
            expect(container.firstChild).toHaveStyle({ minHeight: '60px' });
            act(() => scheduler.loop!());

            expect(renderer.render).toHaveBeenCalledExactlyOnceWith({
                tracks: [{ id: selectedTrack.id, height: 60 }],
            });
        } finally {
            renderModelRef.tracks = [];
            act(() => setTrackHeight(previousMode));
        }
    });

    it('repaints a paused timeline when the document theme changes', async () => {
        const root = document.documentElement;
        try {
            scheduler.loop = null;
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
            renderWithTooltip(<TimelineSurface />);
            await waitFor(() => expect(scheduler.loop).not.toBeNull());
            const renderer = await vi.mocked(createTimelineRenderer).mock.results.at(-1)!.value;
            act(() => scheduler.loop!());
            vi.mocked(renderer.render).mockClear();
            act(() => scheduler.loop!());
            expect(renderer.render).not.toHaveBeenCalled();

            act(() => {
                root.classList.add('light');
            });

            await waitFor(() => {
                act(() => scheduler.loop!());
                expect(renderer.render).toHaveBeenCalled();
            });
        } finally {
            root.classList.remove('light');
        }
    });

    it('redraws when warpStateStore updates while transport is stopped and unsubscribes on unmount', async () => {
        try {
            scheduler.loop = null;
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
            renderModelRef.tracks = [{ id: 'audio-1', height: 64 }];
            const { unmount } = renderWithTooltip(<TimelineSurface />);
            await waitFor(() => expect(scheduler.loop).not.toBeNull());
            const renderer = await vi.mocked(createTimelineRenderer).mock.results.at(-1)!.value;

            act(() => scheduler.loop!());
            vi.mocked(renderer.render).mockClear();
            act(() => scheduler.loop!());
            expect(renderer.render).not.toHaveBeenCalled();

            act(() => {
                zoomHandlers.warpStateStoreRef.current?.set({
                    states: {
                        'clip-1': {
                            enabled: true,
                            originalTempo: 120,
                            stretchMode: 'repitch',
                            markers: [{ id: 'm1', originalBeat: 2, warpedBeat: 3 }],
                        },
                    },
                });
            });
            act(() => scheduler.loop!());
            expect(renderer.render).toHaveBeenCalledOnce();

            vi.mocked(renderer.render).mockClear();
            unmount();
            act(() => {
                zoomHandlers.warpStateStoreRef.current?.set({ states: {} });
            });
            expect(renderer.render).not.toHaveBeenCalled();
        } finally {
            renderModelRef.tracks = [];
            zoomHandlers.warpStateStoreRef.current?.set({ states: {} });
        }
    });

    it('redraws when the solo mode changes while transport is stopped', async () => {
        try {
            scheduler.loop = null;
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
            renderWithTooltip(<TimelineSurface />);
            await waitFor(() => expect(scheduler.loop).not.toBeNull());
            const renderer = await vi.mocked(createTimelineRenderer).mock.results.at(-1)!.value;

            act(() => scheduler.loop!());
            vi.mocked(renderer.render).mockClear();
            act(() => scheduler.loop!());
            expect(renderer.render).not.toHaveBeenCalled();

            act(() => {
                soloModeStore.set({ soloMode: 'pfl' });
            });
            act(() => scheduler.loop!());
            expect(renderer.render).toHaveBeenCalledOnce();
        } finally {
            soloModeStore.set(defaultSoloModeState);
        }
    });
});

const makeClip = (overrides: Partial<Clip> = {}): Clip => ({
    id: 'clip-1',
    trackId: 't1',
    name: 'Clip',
    startBeat: 0,
    endBeat: 1,
    type: 'midi',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ffffff',
    locked: false,
    muted: false,
    ...overrides,
});

// Use the production Track factory so reactive subscribers receive the complete
// project shape, including the device chain read by Yeast.
const makeTrack = (overrides: Partial<Pick<Track, 'id' | 'kind' | 'height' | 'clips' | 'hidden'>> = {}): Track => {
    const id = overrides.id ?? 't1';
    const kind = overrides.kind ?? 'midi';
    return {
        ...createTrack({
            id,
            name: 'Track',
            kind,
            initialDeviceId: `${id}-device`,
            initialAlternativeId: `${id}-alternative`,
        }),
        height: 48,
        ...overrides,
    };
};

describe('TimelineSurface — marquee selection box', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: null,
        });
    });

    afterEach(() => {
        renderModelRef.tracks = [];
    });

    it('renders a marquee box spanning the selected tracks and beat range', () => {
        renderModelRef.tracks = [
            { id: 'a', height: 40 },
            { id: 'b', height: 60 },
        ];
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 2, endBeat: 6, trackIds: ['a', 'b'] },
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        // The marquee box is the only absolutely-positioned div with a numeric
        // left/top style derived from the selection.
        const marquee = container.querySelector<HTMLElement>('[style*="left: 20px"]');
        expect(marquee).not.toBeNull();
        // 40px (track a) + 60px (track b) = 100px tall; left=20px (2 beats * 10ppb).
        expect(marquee!.style.height).toBe('100px');
    });

    it('spans the variation lanes under a selected track, as the canvas lays them out', () => {
        renderModelRef.tracks = [
            { id: 'a', height: 40, variationLanes: [{}, {}] },
            { id: 'b', height: 50 },
        ];
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['a', 'b'] },
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        const marquee = container.querySelector<HTMLElement>('[style*="left: 0px"]');
        expect(marquee).not.toBeNull();
        // Row a 40 + two 24px lanes, then row b 50.
        expect(marquee!.style.height).toBe('138px');
    });

    it('spans the lanes of the last selected track', () => {
        renderModelRef.tracks = [{ id: 'a', height: 40, variationLanes: [{}] }];
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['a'] },
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        const marquee = container.querySelector<HTMLElement>('[style*="left: 0px"]');
        expect(marquee!.style.height).toBe('64px');
    });

    it('starts the marquee below the lanes of an unselected track above it', () => {
        renderModelRef.tracks = [
            { id: 'a', height: 40, variationLanes: [{}] },
            { id: 'b', height: 50 },
        ];
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['b'] },
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        const marquee = container.querySelector<HTMLElement>('[style*="left: 0px"]');
        expect(marquee).not.toBeNull();
        expect(marquee!.style.top).toBe('64px');
        expect(marquee!.style.height).toBe('50px');
    });

    it('moves the following marquee and presence with automation layout changes alone', async () => {
        await enablePresenceOverlayLoader();
        const track = { id: 'a', height: 40, variationLanes: [{}] };
        const following = { id: 'b', height: 50 };
        renderModelRef.tracks = [track, following];
        const view = { scrollX: 0, scrollY: 10, pixelsPerBeat: 10, autoScrollEnabled: true };
        zoomHandlers.timelineViewStoreRef.current?.set(view);
        const trackSnapshot = zoomHandlers.trackStoreRef.current?.value;
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 2, endBeat: 4, trackIds: ['b'] },
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        await screen.findByTestId('presence-overlay');
        const marquee = container.querySelector<HTMLElement>('[style*="left: 20px"]');
        const presenceY = () => {
            const props = (globalThis as { __presenceProps?: { trackIdToCenterY: (id: string) => number | null } })
                .__presenceProps;
            return props?.trackIdToCenterY('b');
        };
        expect(marquee).toBeInTheDocument();
        expect(marquee?.style.top).toBe('54px');
        expect(presenceY()).toBe(79);

        try {
            act(() => {
                renderModelRef.tracks = [{ ...track, automationLanes: [{}] }, following];
                toggleInlineAutomation();
            });
            expect(marquee?.style.top).toBe('94px');
            expect(presenceY()).toBe(119);

            act(() => {
                renderModelRef.tracks = [track, following];
                automationStore.set({ lanes: [] });
            });
            expect(marquee?.style.top).toBe('54px');
            expect(presenceY()).toBe(79);
            expect(zoomHandlers.timelineViewStoreRef.current?.value).toBe(view);
            expect(zoomHandlers.trackStoreRef.current?.value).toBe(trackSnapshot);
        } finally {
            act(toggleInlineAutomation);
        }
    });

    it.each([
        { view: 'fully in view', scrollX: 0, frame: { left: '48px', width: '48px' } },
        { view: 'its start scrolled off', scrollX: 72, frame: { left: '0px', width: '24px' } },
        { view: 'scrolled away completely', scrollX: 96, frame: null },
    ])('ends the marquee box at its last beat: $view', ({ scrollX, frame }) => {
        renderModelRef.tracks = [{ id: 'a', height: 40 }];
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX,
            scrollY: 0,
            pixelsPerBeat: 12,
            autoScrollEnabled: true,
        });
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 4, endBeat: 8, trackIds: ['a'] },
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        const marquee = container.querySelector<HTMLElement>('.border-dashed');

        expect(marquee && { left: marquee.style.left, width: marquee.style.width }).toEqual(frame);
    });

    it('renders no marquee box when the selection trackIds match no rendered track', () => {
        renderModelRef.tracks = [{ id: 'a', height: 40 }];
        clipSelectionStore.set({
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['nonexistent'] },
        });
        const { container } = renderWithTooltip(<TimelineSurface />);
        expect(container.querySelector('[style*="left: 0px"]')).toBeNull();
    });
});

describe('TimelineSurface — zoom & scroll handlers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        zoomHandlers.fit = null;
        zoomHandlers.selection = null;
        zoomHandlers.playhead = null;
    });

    it('zoom-to-fit sets pixelsPerBeat to fit the longest clip content', () => {
        zoomHandlers.trackStoreRef.current?.set({
            tracks: [makeTrack({ id: 'a' }), makeTrack({ id: 'b' })],
            selectedTrackId: null,
        });
        // Give the second track a clip ending at beat 100.
        zoomHandlers.trackStoreRef.current?.set({
            tracks: [
                makeTrack({ id: 'a' }),
                makeTrack({ id: 'b', clips: [makeClip({ id: 'clip-b', trackId: 'b', endBeat: 100 })] }),
            ],
            selectedTrackId: null,
        });

        renderWithTooltip(<TimelineSurface />);
        expect(zoomHandlers.fit).not.toBeNull();

        const before = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        act(() => {
            zoomHandlers.fit!();
        });
        const after = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        expect(after.pixelsPerBeat).not.toBe(before.pixelsPerBeat);
        // Container width 0 → ppb clamped to the minimum (2).
        expect(after.pixelsPerBeat).toBeGreaterThanOrEqual(2);
    });

    it('zoom-to-fit bails out when there are no tracks', () => {
        zoomHandlers.trackStoreRef.current?.set({ tracks: [], selectedTrackId: null });
        renderWithTooltip(<TimelineSurface />);
        const before = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        act(() => {
            zoomHandlers.fit!();
        });
        const after = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        // No tracks → early return, ppb unchanged.
        expect(after.pixelsPerBeat).toBe(before.pixelsPerBeat);
    });

    it('zoom-to-fit bails out when all clips end at or before beat 0', () => {
        zoomHandlers.trackStoreRef.current?.set({
            tracks: [makeTrack({ id: 'a', clips: [makeClip({ id: 'clip-a', trackId: 'a', endBeat: 0 })] })],
            selectedTrackId: null,
        });
        renderWithTooltip(<TimelineSurface />);
        const before = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        act(() => {
            zoomHandlers.fit!();
        });
        const after = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        expect(after.pixelsPerBeat).toBe(before.pixelsPerBeat);
    });

    it('zoom-to-selection bails out for a non-positive range', () => {
        renderWithTooltip(<TimelineSurface />);
        const before = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        act(() => {
            zoomHandlers.selection!({ startBeat: 4, endBeat: 4 });
        });
        const after = zoomHandlers.timelineViewStoreRef.current?.value as { pixelsPerBeat: number };
        expect(after.pixelsPerBeat).toBe(before.pixelsPerBeat);
    });

    it('zoom-to-selection sets exact pixelsPerBeat and scrollX for a range that clamps above 80', () => {
        const originalGetBoundingClientRect = HTMLDivElement.prototype.getBoundingClientRect;
        HTMLDivElement.prototype.getBoundingClientRect = () => ({
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 1000,
            bottom: 600,
            width: 1000,
            height: 600,
            toJSON: () => ({}),
        });
        try {
            renderWithTooltip(<TimelineSurface />);
            act(() => {
                zoomHandlers.selection!({ startBeat: 100, endBeat: 100.5 });
            });
            const after = zoomHandlers.timelineViewStoreRef.current?.value as {
                pixelsPerBeat: number;
                scrollX: number;
            };
            // range 0.5 beats padded to 0.6 → raw ppb 1000/0.6 ≈ 1666.67,
            // clamped to 80. paddingBeats = 0.05 → scroll target beat 99.95
            // → scrollX = 99.95 * 80 = 7996 (not 99.95 * 1666.67 ≈ 166583,
            // which is what deriving from the raw, pre-clamp ppb would give).
            expect(after.pixelsPerBeat).toBe(80);
            expect(after.scrollX).toBe(7996);
        } finally {
            HTMLDivElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
        }
    });

    it('zoom-to-selection sets pixelsPerBeat and scrollX inside the 2..80 range', () => {
        const originalGetBoundingClientRect = HTMLDivElement.prototype.getBoundingClientRect;
        HTMLDivElement.prototype.getBoundingClientRect = () => ({
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 1000,
            bottom: 600,
            width: 1000,
            height: 600,
            toJSON: () => ({}),
        });
        try {
            renderWithTooltip(<TimelineSurface />);
            act(() => {
                zoomHandlers.selection!({ startBeat: 10, endBeat: 40 });
            });
            const after = zoomHandlers.timelineViewStoreRef.current?.value as {
                pixelsPerBeat: number;
                scrollX: number;
            };
            // range 30 beats, padded to 36 → raw ppb 1000/36 = 27.777…,
            // stays inside 2..80 so no clamp. paddingBeats = 3 → scroll target
            // beat 7 → scrollX = 7 × 27.777… = 194.444…
            expect(after.pixelsPerBeat).toBeCloseTo(27.7778, 3);
            expect(after.scrollX).toBeCloseTo(194.4444, 3);
        } finally {
            HTMLDivElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
        }
    });

    it('scroll-to-playhead sets scrollX to keep the playhead centred', () => {
        const originalGetBoundingClientRect = HTMLDivElement.prototype.getBoundingClientRect;
        HTMLDivElement.prototype.getBoundingClientRect = () => ({
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 800,
            bottom: 600,
            width: 800,
            height: 600,
            toJSON: () => ({}),
        });
        const previousPlayheadPosition = playheadPositionRef.current;
        try {
            renderWithTooltip(<TimelineSurface />);
            act(() => {
                zoomHandlers.timelineViewStoreRef.current?.set({
                    scrollX: 0,
                    scrollY: 0,
                    pixelsPerBeat: 10,
                    autoScrollEnabled: true,
                });
            });
            act(() => {
                playheadPositionRef.current = 50;
            });

            act(() => {
                zoomHandlers.playhead!();
            });
            const after = zoomHandlers.timelineViewStoreRef.current?.value as { scrollX: number };
            // playheadPx = 50 beats * 10 px/beat = 500. targetScrollX = 500 - 800/2 = 100.
            expect(after.scrollX).toBe(100);
        } finally {
            playheadPositionRef.current = previousPlayheadPosition;
            HTMLDivElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
        }
    });
});

describe('TimelineSurface — drag leave & presence overlay', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('cancels the in-progress gesture on mouse leave instead of committing it', () => {
        const handleMouseUp = vi.fn();
        const handleMouseLeave = vi.fn();
        vi.mocked(useTimelineInteractions).mockReturnValue({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp,
            handleMouseLeave,
            handleDoubleClick: vi.fn(),
            handleContextMenu: vi.fn(),
            handlePointerDown: vi.fn(),
            handlePointerMove: vi.fn(),
            handlePointerUp: vi.fn(),
            handlePointerCancel: vi.fn(),
            handleFileDrop: vi.fn(),
            getCursor: vi.fn(() => 'default'),
            setIsDragOver: vi.fn(),
            isDragOver: false,
            isImporting: false,
            rubberBand: null,
            contextMenu: null,
            setContextMenu: vi.fn(),
        });

        renderWithTooltip(<TimelineSurface />);
        fireEvent.mouseLeave(screen.getByLabelText('Timeline editor surface'));

        // Pointer leaving the canvas mid-drag cancels (handleMouseLeave); it
        // must not commit the gesture at the last position (handleMouseUp).
        expect(handleMouseLeave).toHaveBeenCalledTimes(1);
        expect(handleMouseUp).not.toHaveBeenCalled();
    });

    it('keeps the drawn selection band on its starting beat and track as the view moves', () => {
        vi.mocked(useTimelineInteractions).mockReturnValue({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp: vi.fn(),
            handleMouseLeave: vi.fn(),
            handleDoubleClick: vi.fn(),
            handleContextMenu: vi.fn(),
            handlePointerDown: vi.fn(),
            handlePointerMove: vi.fn(),
            handlePointerUp: vi.fn(),
            handlePointerCancel: vi.fn(),
            handleFileDrop: vi.fn(),
            getCursor: vi.fn(() => 'default'),
            setIsDragOver: vi.fn(),
            isDragOver: false,
            isImporting: false,
            rubberBand: { start: { beat: 2, contentY: 100 }, end: { x: 300, y: 200 } },
            contextMenu: null,
            setContextMenu: vi.fn(),
        });
        const view = { scrollX: 0, scrollY: 0, pixelsPerBeat: 100, autoScrollEnabled: true };
        const showView = (change: Partial<typeof view>) =>
            act(() => {
                zoomHandlers.timelineViewStoreRef.current?.set({ ...view, ...change });
            });
        showView({});
        const { container } = renderWithTooltip(<TimelineSurface />);
        const band = container.querySelector<HTMLElement>('[style*="left: 200px"]');
        expect(band).toHaveStyle({ left: '200px', top: '100px', width: '100px', height: '100px' });

        showView({ scrollX: 150, scrollY: 40 });
        expect(band).toHaveStyle({ left: '50px', top: '60px', width: '250px', height: '140px' });

        showView({ scrollX: 150, pixelsPerBeat: 200 });
        expect(band).toHaveStyle({ left: '250px', top: '100px', width: '50px', height: '100px' });
    });

    it('clears the drag-over state on drag leave when leaving the container', () => {
        const setIsDragOver = vi.fn();
        vi.mocked(useTimelineInteractions).mockReturnValue({
            handleMouseDown: vi.fn(),
            handleMouseMove: vi.fn(),
            handleMouseUp: vi.fn(),
            handleMouseLeave: vi.fn(),
            handleDoubleClick: vi.fn(),
            handleContextMenu: vi.fn(),
            handlePointerDown: vi.fn(),
            handlePointerMove: vi.fn(),
            handlePointerUp: vi.fn(),
            handlePointerCancel: vi.fn(),
            handleFileDrop: vi.fn(),
            getCursor: vi.fn(() => 'default'),
            setIsDragOver,
            isDragOver: true,
            isImporting: false,
            rubberBand: null,
            contextMenu: null,
            setContextMenu: vi.fn(),
        });
        const { container } = renderWithTooltip(<TimelineSurface />);
        // Drop overlay is shown while isDragOver.
        expect(screen.getByText('Drop audio or MIDI files here')).toBeInTheDocument();
        // Fire a drag leave where currentTarget === target (leaves the container).
        fireEvent.dragLeave(container.firstChild as HTMLElement, {
            currentTarget: container.firstChild,
            target: container.firstChild,
        });
        expect(setIsDragOver).toHaveBeenCalledWith(false);
    });
});

describe('TimelineSurface — presence overlay coordinate callbacks', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        delete (globalThis as { __presenceProps?: unknown }).__presenceProps;
    });

    it('maps a beat to an x pixel via beatToX', async () => {
        await enablePresenceOverlayLoader();
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 100,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        renderWithTooltip(<TimelineSurface />);
        await screen.findByTestId('presence-overlay');
        const props = (globalThis as { __presenceProps?: Record<string, unknown> }).__presenceProps!;
        const beatToX = props.beatToX as (beat: number) => number;
        // beat 10, scrollX 100, ppb 10 → (10 - 100/10) * 10 = (10-10)*10 = 0.
        expect(beatToX(10)).toBe(0);
    });

    it('returns 0 from beatToX when the view store is null', async () => {
        await enablePresenceOverlayLoader();
        zoomHandlers.timelineViewStoreRef.current?.set(null);
        renderWithTooltip(<TimelineSurface />);
        await screen.findByTestId('presence-overlay');
        const props = (globalThis as { __presenceProps?: Record<string, unknown> }).__presenceProps!;
        const beatToX = props.beatToX as (beat: number) => number;
        expect(beatToX(5)).toBe(0);
    });

    it('maps a track id to its center across alternative lanes and vertical scroll, or null when absent', async () => {
        await enablePresenceOverlayLoader();
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 10,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        renderModelRef.tracks = [
            { id: 'a', height: 40, variationLanes: [{}] },
            { id: 'b', height: 60 },
        ];
        renderWithTooltip(<TimelineSurface />);
        await screen.findByTestId('presence-overlay');
        const props = (globalThis as { __presenceProps?: Record<string, unknown> }).__presenceProps!;
        const trackIdToCenterY = props.trackIdToCenterY as (trackId: string) => number | null;
        expect(trackIdToCenterY('b')).toBe(40 + 24 + 30 - 10);
        expect(trackIdToCenterY('missing')).toBeNull();
        renderModelRef.tracks = [];
    });

    it('returns null from trackIdToCenterY when the view store is null', async () => {
        await enablePresenceOverlayLoader();
        zoomHandlers.timelineViewStoreRef.current?.set(null);
        renderWithTooltip(<TimelineSurface />);
        await screen.findByTestId('presence-overlay');
        const props = (globalThis as { __presenceProps?: Record<string, unknown> }).__presenceProps!;
        const trackIdToCenterY = props.trackIdToCenterY as (trackId: string) => number | null;
        expect(trackIdToCenterY('a')).toBeNull();
    });
});

describe('TimelineSurface — transport auto-scroll transition', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('enables auto-scroll on the stopped → playing transport transition', () => {
        renderWithTooltip(<TimelineSurface />);
        // Move from stopped to playing: the effect should call setAutoScroll(true).
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: true });
        });
        expect(vi.mocked(setAutoScroll)).toHaveBeenCalledWith(true);
    });

    it('does not toggle auto-scroll when transport stays stopped', () => {
        renderWithTooltip(<TimelineSurface />);
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
        });
        expect(vi.mocked(setAutoScroll)).not.toHaveBeenCalled();
    });
});

describe('TimelineSurface — render loop', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        scheduler.loop = null;
    });

    it('auto-scrolls the view when the playhead crosses the right threshold while playing', async () => {
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        // Playing with a playhead far past the canvas width → triggers scroll.
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: true });
        const { playheadPositionRef } = await import('#/modules/Transport/stores');
        playheadPositionRef.current = 1000;

        renderWithTooltip(<TimelineSurface />);
        // Wait for the async renderer init to register the render loop.
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        expect(scheduler.loop).not.toBeNull();

        const store = zoomHandlers.timelineViewStoreRef.current as Store<{ scrollX: number }>;
        const before = store.value!.scrollX;
        act(() => {
            scheduler.loop!();
        });
        const after = store.value!.scrollX;
        // playheadPx (10000) exceeds the right threshold → scrollX advances.
        expect(after).toBeGreaterThan(before);
    });

    it('marks the model dirty and renders when transport is playing', async () => {
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: true });
        renderWithTooltip(<TimelineSurface />);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        const { buildTimelineRenderModel } = await import('../../../useCases/buildTimelineRenderModel');
        vi.mocked(buildTimelineRenderModel).mockClear();
        act(() => {
            scheduler.loop!();
        });
        // dirty becomes true on the playing frame → render model is built.
        expect(buildTimelineRenderModel).toHaveBeenCalled();
    });
});

// audit M-013: the follow-playhead auto-scroll threshold is expressed in CSS
// pixels (scrollX and playheadPx both are), so it must be derived from the
// container's CSS box — never from canvas.width, which the renderers size in
// DEVICE pixels. dpr 1 is precisely where the two units coincide, so these
// cases drive devicePixelRatio between 1 and 2 and demand the same CSS-pixel
// answer from both.
describe('TimelineSurface — follow-playhead auto-scroll is measured in CSS pixels', () => {
    const VIEWPORT_CSS_WIDTH = 800;
    const VIEWPORT_CSS_HEIGHT = 600;
    const originalDevicePixelRatio = window.devicePixelRatio;
    const originalGetBoundingClientRect = HTMLDivElement.prototype.getBoundingClientRect;
    const viewportRect: DOMRect = {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: VIEWPORT_CSS_WIDTH,
        bottom: VIEWPORT_CSS_HEIGHT,
        width: VIEWPORT_CSS_WIDTH,
        height: VIEWPORT_CSS_HEIGHT,
        toJSON: () => ({}),
    };

    const setDevicePixelRatio = (value: number): void => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value });
    };

    beforeEach(() => {
        vi.clearAllMocks();
        scheduler.loop = null;
        // jsdom lays nothing out, so the container's CSS box is 0×0 by default.
        // Give it a real CSS size — that box is the unit the threshold must use.
        HTMLDivElement.prototype.getBoundingClientRect = () => viewportRect;
    });

    afterEach(() => {
        HTMLDivElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
        Object.defineProperty(window, 'devicePixelRatio', {
            configurable: true,
            value: originalDevicePixelRatio,
        });
    });

    // Runs one dirty frame of the render loop with the playhead at `playheadBeat`
    // and returns the scrollX the loop settled on.
    const runOneAutoScrollFrame = async ({
        devicePixelRatio,
        playheadBeat,
    }: {
        devicePixelRatio: number;
        playheadBeat: number;
    }): Promise<number> => {
        setDevicePixelRatio(devicePixelRatio);
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: true });
        const { playheadPositionRef } = await import('#/modules/Transport/stores');
        playheadPositionRef.current = playheadBeat;

        renderWithTooltip(<TimelineSurface />);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        expect(scheduler.loop).not.toBeNull();

        act(() => {
            scheduler.loop!();
        });

        const store = zoomHandlers.timelineViewStoreRef.current as Store<{ scrollX: number }>;
        return store.value!.scrollX;
    };

    // playheadPx = 70 beats * 10 px/beat = 700 CSS px. The right threshold is
    // 75% of the 800 CSS px viewport = 600, so the playhead is past it and the
    // view recentres to playheadPx - 25% * 800 = 500 CSS px. At dpr 2 a
    // canvas.width-based threshold would read 1600 * 0.75 = 1200 and never fire.
    it.each([
        { devicePixelRatio: 1, label: 'dpr 1 (device px === CSS px — the blind spot)' },
        { devicePixelRatio: 2, label: 'dpr 2 (Retina/HiDPI)' },
    ])('recentres the view at 500 CSS px on $label', async ({ devicePixelRatio }) => {
        const scrollX = await runOneAutoScrollFrame({ devicePixelRatio, playheadBeat: 70 });
        expect(scrollX).toBe(500);
    });

    // playheadPx = 500 CSS px sits left of the 600 CSS px threshold and right of
    // the left edge (0), so no frame should move the view at either dpr.
    it.each([{ devicePixelRatio: 1 }, { devicePixelRatio: 2 }])(
        'leaves scrollX at 0 while the playhead is inside the CSS viewport threshold (dpr $devicePixelRatio)',
        async ({ devicePixelRatio }) => {
            const scrollX = await runOneAutoScrollFrame({ devicePixelRatio, playheadBeat: 50 });
            expect(scrollX).toBe(0);
        }
    );
});

describe('TimelineSurface — stopped locate scrolls the playhead into view', () => {
    const VIEWPORT_CSS_WIDTH = 800;
    const originalGetBoundingClientRect = HTMLDivElement.prototype.getBoundingClientRect;
    const viewportRect: DOMRect = {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: VIEWPORT_CSS_WIDTH,
        bottom: 600,
        width: VIEWPORT_CSS_WIDTH,
        height: 600,
        toJSON: () => ({}),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        scheduler.loop = null;
        HTMLDivElement.prototype.getBoundingClientRect = () => viewportRect;
    });

    afterEach(() => {
        HTMLDivElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
        playheadPositionRef.current = 0;
    });

    // Mounts stopped, scrolled far right (5000..5800 px at 10 px/beat) with the
    // playhead at beat 520 (inside the view), and waits for the render loop.
    const mountStoppedFarRight = async (): Promise<void> => {
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 5000,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
        playheadPositionRef.current = 520;
        renderWithTooltip(<TimelineSurface />);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        expect(scheduler.loop).not.toBeNull();
        act(() => {
            scheduler.loop!();
        });
        vi.mocked(setScrollX).mockClear();
    };

    it('scrolls the view to a playhead located off-screen to the left', async () => {
        await mountStoppedFarRight();

        playheadPositionRef.current = 0;
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false, playheadPosition: 0 });
        });
        act(() => {
            scheduler.loop!();
        });

        expect(setScrollX).toHaveBeenCalledTimes(1);
        // The store clamps the requested placement to 0, which brings beat 0 into view.
        const store = zoomHandlers.timelineViewStoreRef.current as Store<{ scrollX: number }>;
        expect(store.value!.scrollX).toBe(0);
    });

    it('records the baseline of a located playhead that needs no scroll', async () => {
        await mountStoppedFarRight();

        // A locate that lands inside the view: no scroll, but it is the new baseline.
        playheadPositionRef.current = 530;
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false, playheadPosition: 530 });
        });
        act(() => {
            scheduler.loop!();
        });
        expect(setScrollX).not.toHaveBeenCalled();

        // Only the view moves; the playhead has not been located again.
        act(() => {
            zoomHandlers.timelineViewStoreRef.current?.set({
                scrollX: 9000,
                scrollY: 0,
                pixelsPerBeat: 10,
                autoScrollEnabled: true,
            });
        });
        act(() => {
            scheduler.loop!();
        });

        expect(setScrollX).not.toHaveBeenCalled();
    });

    it('leaves the view alone when playback pauses with follow off and the playhead off-screen', async () => {
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: false,
        });
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: true });
        playheadPositionRef.current = 100;
        renderWithTooltip(<TimelineSurface />);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        act(() => {
            scheduler.loop!();
        });
        vi.mocked(setScrollX).mockClear();

        // The scheduler parks a tick past the last playing frame's beat.
        playheadPositionRef.current = 101;
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false, playheadPosition: 101 });
        });
        act(() => {
            scheduler.loop!();
        });

        expect(setScrollX).not.toHaveBeenCalled();
    });

    it('leaves the view alone when a roll started after mount stops with follow off and the playhead off-screen', async () => {
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
        playheadPositionRef.current = 10;
        renderWithTooltip(<TimelineSurface />);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        act(() => {
            scheduler.loop!();
        });

        // A playing frame inside the view, follow on.
        playheadPositionRef.current = 20;
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: true });
        });
        act(() => {
            scheduler.loop!();
        });

        // The user scrolls away, which turns follow off and leaves the playhead off-screen.
        act(() => {
            zoomHandlers.timelineViewStoreRef.current?.set({
                scrollX: 5000,
                scrollY: 0,
                pixelsPerBeat: 10,
                autoScrollEnabled: false,
            });
        });
        vi.mocked(setScrollX).mockClear();

        playheadPositionRef.current = 21;
        act(() => {
            zoomHandlers.transportStoreRef.current?.set({ isPlaying: false, playheadPosition: 21 });
        });
        act(() => {
            scheduler.loop!();
        });

        expect(setScrollX).not.toHaveBeenCalled();
    });

    it('does not treat the first frame of a stopped mount as a stop transition', async () => {
        zoomHandlers.timelineViewStoreRef.current?.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
        });
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
        // Beat 1000 is pixel 10000, far outside the 800 px view.
        playheadPositionRef.current = 1000;
        renderWithTooltip(<TimelineSurface />);
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        act(() => {
            scheduler.loop!();
        });

        expect(setScrollX).not.toHaveBeenCalled();
    });

    it('does not move the view when only scrollX changes and the playhead stays still', async () => {
        await mountStoppedFarRight();

        // Manual scroll or zoom away from the playhead leaves it out of view.
        act(() => {
            zoomHandlers.timelineViewStoreRef.current?.set({
                scrollX: 9000,
                scrollY: 0,
                pixelsPerBeat: 10,
                autoScrollEnabled: true,
            });
        });
        act(() => {
            scheduler.loop!();
        });

        expect(setScrollX).not.toHaveBeenCalled();
    });
});

describe('TimelineSurface — GPU device loss recovery', () => {
    const defaultRendererImpl = (canvas: HTMLCanvasElement) =>
        Promise.resolve({
            backend: 'webgpu' as const,
            resize: vi.fn((w: number, h: number) => {
                const dpr = window.devicePixelRatio || 1;
                canvas.width = w * dpr;
                canvas.height = h * dpr;
                canvas.style.width = `${w}px`;
                canvas.style.height = `${h}px`;
            }),
            render: vi.fn(),
            dispose: vi.fn(),
        });

    type Interactions = ReturnType<typeof useTimelineInteractions>;

    const defaultInteractionsImpl = (): Interactions => ({
        handleMouseDown: vi.fn<Interactions['handleMouseDown']>(),
        handleMouseMove: vi.fn<Interactions['handleMouseMove']>(),
        handleMouseUp: vi.fn<Interactions['handleMouseUp']>(),
        handleMouseLeave: vi.fn<Interactions['handleMouseLeave']>(),
        handleDoubleClick: vi.fn<Interactions['handleDoubleClick']>(),
        handleContextMenu: vi.fn<Interactions['handleContextMenu']>(),
        handlePointerDown: vi.fn<Interactions['handlePointerDown']>(),
        handlePointerMove: vi.fn<Interactions['handlePointerMove']>(),
        handlePointerUp: vi.fn<Interactions['handlePointerUp']>(),
        handlePointerCancel: vi.fn<Interactions['handlePointerCancel']>(),
        handleFileDrop: vi.fn<Interactions['handleFileDrop']>(),
        getCursor: vi.fn<Interactions['getCursor']>(() => 'default'),
        setIsDragOver: vi.fn<Interactions['setIsDragOver']>(),
        isDragOver: false,
        isImporting: false,
        rubberBand: null,
        contextMenu: null,
        setContextMenu: vi.fn<Interactions['setContextMenu']>(),
    });

    const makeStubRenderer = (backend: 'webgpu' | 'canvas2d' = 'webgpu') => ({
        backend,
        resize: vi.fn(),
        render: vi.fn(),
        dispose: vi.fn(),
    });

    beforeEach(() => {
        vi.clearAllMocks();
        scheduler.loop = null;
        zoomHandlers.transportStoreRef.current?.set({ isPlaying: false });
    });

    afterEach(() => {
        vi.mocked(createTimelineRenderer).mockImplementation(defaultRendererImpl);
        vi.mocked(useTimelineInteractions).mockImplementation(defaultInteractionsImpl);
        vi.restoreAllMocks();
    });

    it('recovers onto a fresh canvas, restores focus, resizes, repaints, and keeps wheel handling active', async () => {
        const rectSpy = vi
            .spyOn(HTMLDivElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, 0, 640, 240));
        const renderers: ReturnType<typeof makeStubRenderer>[] = [];
        const callbacks: Array<(() => void) | undefined> = [];
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementation((_canvas, options?: { onDeviceLost?: () => void }) => {
            const renderer = makeStubRenderer('webgpu');
            renderers.push(renderer);
            callbacks.push(options?.onDeviceLost);
            return Promise.resolve(renderer);
        });
        vi.mocked(useTimelineInteractions).mockImplementation((canvasRef, surfaceVersion) => {
            useTimelineGestures(canvasRef, surfaceVersion);
            return defaultInteractionsImpl();
        });

        const { container } = renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        const firstCanvas = container.querySelector('canvas')!;
        expect(firstCanvas).toBeInTheDocument();
        firstCanvas.focus();
        expect(document.activeElement).toBe(firstCanvas);
        expect(callbacks[0]).toBeTypeOf('function');

        act(() => {
            callbacks[0]!();
        });

        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
        const secondCanvas = container.querySelector('canvas')!;
        expect(secondCanvas).not.toBe(firstCanvas);
        expect(renderers[0]!.dispose).toHaveBeenCalledOnce();
        expect(mockCreate.mock.calls[1]![0]).toBe(secondCanvas);
        expect(mockCreate.mock.calls[1]![1]).toEqual({
            onDeviceLost: expect.any(Function),
            onWebGpuContextLocked: expect.any(Function),
        });
        expect(renderers[1]!.resize).toHaveBeenCalledWith(640, 240);
        expect(document.activeElement).toBe(secondCanvas);

        act(() => {
            scheduler.loop!();
        });
        expect(renderers[1]!.render).toHaveBeenCalledOnce();

        act(() => {
            fireEvent.wheel(secondCanvas, { deltaY: -10, ctrlKey: true, cancelable: true });
        });
        expect(zoomTimeline).toHaveBeenCalled();
        rectSpy.mockRestore();
    });

    it('disposes the lost renderer and recovers when onDeviceLost fires before creation resolves', async () => {
        let resolveFirst!: (renderer: ReturnType<typeof makeStubRenderer>) => void;
        let firstOnDeviceLost: (() => void) | undefined;
        const firstRenderer = makeStubRenderer('webgpu');
        const secondRenderer = makeStubRenderer('webgpu');
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate
            .mockImplementationOnce((_canvas, options?: { onDeviceLost?: () => void }) => {
                firstOnDeviceLost = options?.onDeviceLost;
                return new Promise((resolve) => {
                    resolveFirst = resolve;
                });
            })
            .mockImplementationOnce(() => Promise.resolve(secondRenderer));

        const { container } = renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        const firstCanvas = container.querySelector('canvas')!;
        expect(firstOnDeviceLost).toBeTypeOf('function');

        act(() => {
            firstOnDeviceLost!();
        });
        await act(async () => {
            resolveFirst(firstRenderer);
            await Promise.resolve();
            await Promise.resolve();
        });

        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
        expect(firstRenderer.dispose).toHaveBeenCalledOnce();
        expect(container.querySelector('canvas')).not.toBe(firstCanvas);
        expect(mockCreate.mock.calls[1]![1]).toEqual({
            onDeviceLost: expect.any(Function),
            onWebGpuContextLocked: expect.any(Function),
        });
    });

    it('remounts directly into canvas2d when onWebGpuContextLocked fires during creation', async () => {
        let resolveFirst!: (renderer: ReturnType<typeof makeStubRenderer>) => void;
        let firstOnContextLocked: (() => void) | undefined;
        const firstRenderer = makeStubRenderer('canvas2d');
        const secondRenderer = makeStubRenderer('canvas2d');
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate
            .mockImplementationOnce((_canvas, options?: { onWebGpuContextLocked?: () => void }) => {
                firstOnContextLocked = options?.onWebGpuContextLocked;
                return new Promise((resolve) => {
                    resolveFirst = resolve;
                });
            })
            .mockImplementationOnce(() => Promise.resolve(secondRenderer));

        const { container } = renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        const firstCanvas = container.querySelector('canvas')!;
        expect(firstOnContextLocked).toBeTypeOf('function');

        act(() => {
            firstOnContextLocked!();
        });
        await act(async () => {
            resolveFirst(firstRenderer);
            await Promise.resolve();
            await Promise.resolve();
        });

        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
        expect(firstRenderer.dispose).toHaveBeenCalledOnce();
        expect(container.querySelector('canvas')).not.toBe(firstCanvas);
        expect(mockCreate.mock.calls[1]![1]).toMatchObject({
            onDeviceLost: expect.any(Function),
            onWebGpuContextLocked: expect.any(Function),
            preferredBackend: 'canvas2d',
        });
    });

    it('does not steal focus to the recovered canvas when another element is focused', async () => {
        const callbacks: Array<(() => void) | undefined> = [];
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementation((_canvas, options?: { onDeviceLost?: () => void }) => {
            callbacks.push(options?.onDeviceLost);
            return Promise.resolve(makeStubRenderer('webgpu'));
        });

        const { container } = renderWithTooltip(
            <div>
                <button type="button">Other control</button>
                <TimelineSurface />
            </div>
        );
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        const button = screen.getByRole('button', { name: 'Other control' });
        button.focus();
        expect(document.activeElement).toBe(button);

        act(() => {
            callbacks[0]!();
        });

        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
        expect(document.activeElement).toBe(button);
        expect(document.activeElement).not.toBe(container.querySelector('canvas'));
    });

    it('treats performance.now() === 0 as a valid first loss timestamp', async () => {
        let now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const callbacks: Array<(() => void) | undefined> = [];
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementation((_canvas, options?: { onDeviceLost?: () => void }) => {
            callbacks.push(options?.onDeviceLost);
            return Promise.resolve(makeStubRenderer('webgpu'));
        });

        renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

        act(() => {
            callbacks[0]!();
        });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
        expect(mockCreate.mock.calls[1]![1]).not.toHaveProperty('preferredBackend');

        now = 9_999;
        act(() => {
            callbacks[1]!();
        });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(3));
        expect(mockCreate.mock.calls[2]![1]).toMatchObject({
            onDeviceLost: expect.any(Function),
            onWebGpuContextLocked: expect.any(Function),
            preferredBackend: 'canvas2d',
        });
    });

    it('disposes a renderer that resolves after unmount and ignores a device loss fired while pending', async () => {
        let resolvePending!: (renderer: ReturnType<typeof makeStubRenderer>) => void;
        let capturedOnDeviceLost: (() => void) | undefined;
        const renderer = makeStubRenderer('webgpu');
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementationOnce((_canvas, options?: { onDeviceLost?: () => void }) => {
            capturedOnDeviceLost = options?.onDeviceLost;
            return new Promise((resolve) => {
                resolvePending = resolve;
            });
        });

        const { unmount } = renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        expect(capturedOnDeviceLost).toBeTypeOf('function');

        unmount();
        act(() => {
            capturedOnDeviceLost!();
        });
        await act(async () => {
            resolvePending(renderer);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(renderer.dispose).toHaveBeenCalledOnce();
        expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('falls back to canvas2d when a second device loss occurs within 10 seconds', async () => {
        let now = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const callbacks: Array<(() => void) | undefined> = [];
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementation((_canvas, options?: { onDeviceLost?: () => void }) => {
            callbacks.push(options?.onDeviceLost);
            return Promise.resolve(makeStubRenderer('webgpu'));
        });

        renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

        act(() => {
            callbacks[0]!();
        });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
        expect(mockCreate.mock.calls[1]![1]).not.toHaveProperty('preferredBackend');

        now = 10_999;
        act(() => {
            callbacks[1]!();
        });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(3));
        expect(mockCreate.mock.calls[2]![1]).toMatchObject({
            onDeviceLost: expect.any(Function),
            preferredBackend: 'canvas2d',
        });
    });

    it('retries WebGPU when a second device loss occurs at least 10 seconds after the first', async () => {
        let now = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const callbacks: Array<(() => void) | undefined> = [];
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementation((_canvas, options?: { onDeviceLost?: () => void }) => {
            callbacks.push(options?.onDeviceLost);
            return Promise.resolve(makeStubRenderer('webgpu'));
        });

        renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

        act(() => {
            callbacks[0]!();
        });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));

        now = 11_000;
        act(() => {
            callbacks[1]!();
        });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(3));
        expect(mockCreate.mock.calls[2]![1]).toEqual({
            onDeviceLost: expect.any(Function),
            onWebGpuContextLocked: expect.any(Function),
        });
        expect(mockCreate.mock.calls[2]![1]).not.toHaveProperty('preferredBackend');
    });

    it('disposes cleanly on unmount and ignores a late onDeviceLost', async () => {
        let capturedOnDeviceLost: (() => void) | undefined;
        const renderer = makeStubRenderer('webgpu');
        const mockCreate = vi.mocked(createTimelineRenderer);
        mockCreate.mockImplementationOnce((_canvas, options?: { onDeviceLost?: () => void }) => {
            capturedOnDeviceLost = options?.onDeviceLost;
            return Promise.resolve(renderer);
        });

        const { unmount } = renderWithTooltip(<TimelineSurface />);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        expect(capturedOnDeviceLost).toBeTypeOf('function');

        unmount();
        expect(renderer.dispose).toHaveBeenCalledOnce();

        act(() => {
            capturedOnDeviceLost!();
        });
        expect(mockCreate).toHaveBeenCalledTimes(1);
    });
});
describe('TimelineSurface — pending gain automation', () => {
    afterEach(() => {
        pendingGain.active = false;
        renderModelRef.tracks = [];
    });

    it('draws a dashed noninteractive curve in the visible gain row and follows the shared view geometry', () => {
        pendingGain.active = true;
        const preceding = {
            id: 'other',
            height: 60,
            variationLanes: [{}],
            automationLanes: [{}],
        };
        const gain = {
            id: 'gain-lane',
            trackId: 'bass',
            parameterId: 'gain',
            parameterName: 'Volume',
            minValue: 0,
            maxValue: 1,
            valueAtBeat: () => 0.8,
        };
        const pan = { ...gain, id: 'pan-lane', parameterId: 'pan' };
        const bass = {
            id: 'bass',
            height: 80,
            variationLanes: [{}, {}],
            automationLanes: [pan, gain],
        };
        renderModelRef.tracks = [preceding, bass];
        const view = {
            scrollX: 10,
            scrollY: 20,
            pixelsPerBeat: 20,
            viewportWidth: 120,
            autoScrollEnabled: false,
        };
        const movedView = { ...view, scrollX: 40, scrollY: 50, pixelsPerBeat: 40 };
        zoomHandlers.timelineViewStoreRef.current?.set(view);
        const mounted = renderWithTooltip(<TimelineSurface />);
        const overlay = screen.getByTestId('pending-gain-automation-overlay');
        expect(overlay.style.top).toBe('272px');
        expect(overlay.style.pointerEvents).toBe('none');
        expect(overlay).toHaveAttribute('aria-hidden', 'true');
        expect(overlay.querySelectorAll('button, input, [tabindex]')).toHaveLength(0);
        const path = overlay.querySelector('path');
        expect(path).toHaveAttribute('stroke-dasharray', '4 3');
        const coordinates = () => {
            const data = path?.getAttribute('d');
            const numbers = data?.match(/-?\d+(?:\.\d+)?/g);
            return numbers?.map(Number);
        };
        expect(coordinates()?.slice(0, 4)).toEqual([0, expect.closeTo(35.75), 4, expect.closeTo(34.85)]);
        expect(path?.getAttribute('d')?.match(/M /g)).toHaveLength(1);
        act(() => {
            zoomHandlers.timelineViewStoreRef.current?.set(movedView);
        });
        expect(overlay.style.top).toBe('242px');
        expect(coordinates()?.slice(0, 4)).toEqual([0, expect.closeTo(33.5), 4, expect.closeTo(33.05)]);
        act(() => {
            renderModelRef.tracks = [preceding];
            zoomHandlers.timelineViewStoreRef.current?.set(view);
        });
        expect(screen.queryByTestId('pending-gain-automation-overlay')).toBeNull();
        mounted.unmount();
    });
});

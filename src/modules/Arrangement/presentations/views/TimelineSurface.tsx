import { type ReactElement, useId, useRef, useState, useEffect, useLayoutEffect } from 'react';

import { Row, Stack } from '#/components/layout';
import { useThemeRevision } from '#/components/useThemeRevision';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { automationStore } from '#/modules/Automation/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { transportStore, playheadPositionRef, tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import { onZoomToFit, onZoomToSelection, onScrollToPlayhead } from '#/modules/WorkspaceShell/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { type TimelineRenderer } from '../../models/RendererBackend';
import { getRenderedTrackExtent, getRenderedTrackTops } from '../../models/TimelineTrackExtent';
import { previewDirtyFlag } from '../../stores/clipDragPreviewRef';
import { clipSelectionStore, defaultClipSelectionState } from '../../stores/clipSelectionStore';
import { markerStore } from '../../stores/markerStore';
import { soloModeStore } from '../../stores/soloModeStore';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import {
    setAutoScroll,
    setScrollX,
    setTimelineViewportSize,
    setTimelineZoom,
    timelineViewStore,
} from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { warpStateStore } from '../../stores/warpStates';
import { buildTimelineRenderModel } from '../../useCases/buildTimelineRenderModel';
import { getTimelineSurfaceMinimumHeight } from '../../useCases/getTimelineSurfaceMinimumHeight';
import { resolvePlayheadFollowScroll } from '../../useCases/resolvePlayheadFollowScroll';
import { useTimelineInteractions } from '../hooks/useTimelineInteractions';
import { createTimelineRenderer, type TimelineRendererOptions } from '../renderers/createTimelineRenderer';

import { ClipContextMenu } from './ClipContextMenu';
import { PendingMidiClipOverlay } from './PendingMidiClipOverlay';
import { PresenceOverlayHost } from './PresenceOverlayHost';
import { TimelineEmptyMenu } from './TimelineEmptyMenu';
import { TimelineVScrollbar } from './TimelineVScrollbar';

const GPU_LOSS_FALLBACK_WINDOW_MS = 10_000;

function getTimelineCanvasClass(pointerInteraction: boolean): string {
    if (pointerInteraction) {
        return 'peer absolute inset-0 touch-none outline-none';
    }

    return 'peer absolute inset-0 touch-none outline-none focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring forced-colors:focus-visible:daw-forced-focus';
}

const DIRTY_STORES: readonly { subscribe: (listener: () => void) => () => void }[] = [
    transportStore,
    timelineViewStore,
    trackStore,
    preferencesStore,
    clipSelectionStore,
    markerStore,
    tempoMapStore,
    timeSignatureMapStore,
    takeLaneStore,
    warpStateStore,
    timelineEditingStore,
    soloModeStore,
];

export const TimelineSurface = (): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const containerId = useId();
    const rendererRef = useRef<TimelineRenderer | null>(null);
    const markDirtyRef = useRef<(() => void) | null>(null);
    const lastGpuLossAtRef = useRef<number | null>(null);
    const preferCanvas2dRef = useRef(false);
    const refocusCanvasRef = useRef(false);
    const [canvasGeneration, setCanvasGeneration] = useState(0);
    const [pointerInteraction, setPointerInteraction] = useState(false);
    const themeRevision = useThemeRevision();
    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);
    const marqueeSelection = clipSelection.marqueeSelection;
    const timelineView = useStoreSelector(timelineViewStore, (view) => view);
    const currentViewStore = timelineView ?? {
        scrollX: 0,
        scrollY: 0,
        pixelsPerBeat: 20,
        autoScrollEnabled: true,
    };
    const currentTrackStore = useStore(trackStore, { tracks: [], selectedTrackId: null });
    const heightMode = useStoreSelector(preferencesStore, (preferences) => preferences?.trackHeight ?? 'normal');
    const viewportMeasurementRevision = timelineView?.viewportMeasurementRevision ?? 0;
    const inlineEditing = useStoreSelector(timelineEditingStore, (state) =>
        state?.automationVisibility === 'overlay' ? state : null
    );
    const inlineLanes = useStoreSelector(automationStore, (state) => (inlineEditing ? (state?.lanes ?? null) : null));
    const inlineAutomation = { editing: inlineEditing, lanes: inlineLanes };
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container || viewportMeasurementRevision === 0) {
            return;
        }
        const { width, height } = container.getBoundingClientRect();
        setTimelineViewportSize({ viewportWidth: width, viewportHeight: height });
    }, [viewportMeasurementRevision]);
    const timelineMinimumHeight = getTimelineSurfaceMinimumHeight(
        currentTrackStore.tracks,
        currentTrackStore.selectedTrackId,
        heightMode,
        showHiddenTracks
    );

    const interactions = useTimelineInteractions(canvasRef, canvasGeneration);
    const { rubberBand, contextMenu, setContextMenu } = interactions;

    const closeContextMenu = () => setContextMenu(null);

    // The band's start is a beat and a content y, so it stays on them while the view moves.
    const rubberBandStyle = (() => {
        if (!rubberBand) {
            return null;
        }
        const startX = rubberBand.start.beat * currentViewStore.pixelsPerBeat - currentViewStore.scrollX;
        const startY = rubberBand.start.contentY - currentViewStore.scrollY;
        return {
            left: Math.min(startX, rubberBand.end.x),
            top: Math.min(startY, rubberBand.end.y),
            width: Math.abs(rubberBand.end.x - startX),
            height: Math.abs(rubberBand.end.y - startY),
        };
    })();

    const marqueeStyle = (() => {
        if (!marqueeSelection || !currentViewStore || !currentTrackStore) {
            return null;
        }

        const pixelsPerBeat = currentViewStore.pixelsPerBeat;
        const scrollX = currentViewStore.scrollX;
        const scrollY = currentViewStore.scrollY ?? 0;

        const left = Math.max(0, marqueeSelection.startBeat * pixelsPerBeat - scrollX);
        const right = marqueeSelection.endBeat * pixelsPerBeat - scrollX;

        // The marquee spans the same rendered rows as the canvas.
        const rows = buildTimelineRenderModel(inlineAutomation, heightMode).tracks;
        const tops = getRenderedTrackTops(rows);
        let topRow = -1;
        let bottomRow = -1;
        for (const [idx, track] of rows.entries()) {
            if (marqueeSelection.trackIds.includes(track.id)) {
                if (topRow === -1) {
                    topRow = idx;
                }
                bottomRow = idx;
            }
        }

        if (topRow === -1 || right <= 0) {
            return null;
        }

        const top = tops[topRow]!;
        const bottom = tops[bottomRow]! + getRenderedTrackExtent(rows[bottomRow]!);

        return {
            left,
            top: top - scrollY,
            width: right - left,
            height: bottom - top,
        };
    })();

    useEffect(() => {
        const handleZoomToFit = () => {
            const container = containerRef.current;
            if (!container) {
                return;
            }
            const state = trackStore.value;
            if (!state || state.tracks.length === 0) {
                return;
            }

            let maxEndBeat = 0;
            for (const track of state.tracks) {
                for (const clip of track.clips) {
                    if (clip.endBeat > maxEndBeat) {
                        maxEndBeat = clip.endBeat;
                    }
                }
            }

            if (maxEndBeat <= 0) {
                return;
            }

            const padding = maxEndBeat * 0.05;
            const totalBeats = maxEndBeat + padding;
            const canvasWidth = container.getBoundingClientRect().width;
            const ppb = canvasWidth / totalBeats;

            setTimelineZoom(ppb, 0);
        };

        const handleZoomToSelection = ({ startBeat, endBeat }: { startBeat: number; endBeat: number }) => {
            const container = containerRef.current;
            if (!container) {
                return;
            }
            const range = endBeat - startBeat;
            if (range <= 0) {
                return;
            }

            const paddedRange = range * 1.2;
            const canvasWidth = container.getBoundingClientRect().width;
            const ppb = canvasWidth / paddedRange;
            const paddingBeats = range * 0.1;

            setTimelineZoom(ppb, startBeat - paddingBeats);
        };

        const handleScrollToPlayhead = () => {
            const container = containerRef.current;
            if (!container) {
                return;
            }
            const transport = transportStore.value;
            const viewState = timelineViewStore.value;
            if (!transport || !viewState) {
                return;
            }
            const playheadPx = playheadPositionRef.current * viewState.pixelsPerBeat;
            const canvasWidth = container.getBoundingClientRect().width;
            setScrollX(playheadPx - canvasWidth / 2);
        };

        const unsubs = [
            onZoomToFit(handleZoomToFit),
            onZoomToSelection(handleZoomToSelection),
            onScrollToPlayhead(handleScrollToPlayhead),
        ];
        return () => {
            for (const unsub of unsubs) {
                unsub();
            }
        };
    }, []);

    useEffect(() => {
        // Only re-enable auto-scroll on the stopped → playing transition.
        // Forcing it true on every transport tick (tempo, playhead, etc.) while
        // already playing defeated a user-initiated setAutoScroll(false) made by
        // manually scrolling horizontally during playback.
        let wasPlaying = transportStore.value?.isPlaying ?? false;
        const unsubscribe = transportStore.subscribe(() => {
            const transport = transportStore.value;
            if (!transport) {
                return;
            }
            if (transport.isPlaying && !wasPlaying) {
                setAutoScroll(true);
            }
            wasPlaying = transport.isPlaying;
        });
        return unsubscribe;
    }, []);

    // NOTE: wheel zoom and scroll are owned solely by useTimelineGestures
    // (invoked via useTimelineInteractions). A duplicate listener block
    // previously lived here too, so every zoom event was applied twice. Do not
    // re-add it.

    useEffect(() => {
        const canvas = canvasRef.current;
        const container = containerRef.current;
        if (!canvas || !container) {
            return undefined;
        }

        if (refocusCanvasRef.current) {
            refocusCanvasRef.current = false;
            canvas.focus({ preventScroll: true });
        }

        let disposed = false;
        let rendererInstance: TimelineRenderer | null = null;
        let pendingRecovery: 'none' | 'retry' | 'canvas2d' = 'none';
        let recoveryTriggered = false;
        let dirty = true;
        let lastPlayheadBeat = playheadPositionRef.current;
        let lastFrameWasPlaying = transportStore.value?.isPlaying ?? false;
        const renderId = crypto.randomUUID();

        const markDirty = () => {
            dirty = true;
        };
        markDirtyRef.current = markDirty;

        const unsubs = DIRTY_STORES.map((store) => store.subscribe(markDirty));
        unsubs.push(
            automationStore.subscribe(() => {
                if (timelineEditingStore.value?.automationVisibility === 'overlay') {
                    markDirty();
                }
            })
        );

        const recoverFromDeviceLoss = (forceCanvas2d = false) => {
            if (disposed || recoveryTriggered) {
                return;
            }
            recoveryTriggered = true;
            if (rendererRef.current === rendererInstance) {
                rendererRef.current = null;
            }
            rendererInstance?.dispose();
            rendererInstance = null;
            if (document.activeElement === canvas) {
                refocusCanvasRef.current = true;
            }
            if (forceCanvas2d) {
                preferCanvas2dRef.current = true;
            } else {
                const now = performance.now();
                if (lastGpuLossAtRef.current !== null && now - lastGpuLossAtRef.current < GPU_LOSS_FALLBACK_WINDOW_MS) {
                    preferCanvas2dRef.current = true;
                } else {
                    lastGpuLossAtRef.current = now;
                }
            }
            setPointerInteraction(false);
            setCanvasGeneration((generation) => generation + 1);
        };

        const scheduleRecovery = (mode: 'retry' | 'canvas2d') => {
            if (disposed) {
                return;
            }
            if (!rendererInstance) {
                if (mode === 'canvas2d' || pendingRecovery === 'none') {
                    pendingRecovery = mode;
                }
                return;
            }
            recoverFromDeviceLoss(mode === 'canvas2d');
        };
        const onDeviceLost = () => scheduleRecovery('retry');
        const onWebGpuContextLocked = () => scheduleRecovery('canvas2d');

        const initRenderer = async () => {
            const opts: TimelineRendererOptions = { onDeviceLost, onWebGpuContextLocked };
            if (preferCanvas2dRef.current) {
                opts.preferredBackend = 'canvas2d';
            }
            const renderer = await createTimelineRenderer(canvas, opts);

            if (disposed) {
                renderer.dispose();
                return;
            }

            rendererInstance = renderer;
            rendererRef.current = renderer;
            if (pendingRecovery !== 'none') {
                recoverFromDeviceLoss(pendingRecovery === 'canvas2d');
                return;
            }

            const rect = container.getBoundingClientRect();
            renderer.resize(rect.width, rect.height);

            const renderLoop = () => {
                if (disposed || recoveryTriggered) {
                    return;
                }

                const transport = transportStore.value;
                const isPlaying = transport?.isPlaying ?? false;

                if (isPlaying) {
                    dirty = true;
                }

                if (previewDirtyFlag.value) {
                    previewDirtyFlag.value = false;
                    dirty = true;
                }

                if (dirty) {
                    dirty = false;

                    const viewState = timelineViewStore.value;
                    const playheadBeat = playheadPositionRef.current;
                    if (viewState) {
                        // audit M-013: measure the viewport in CSS pixels, the
                        // same unit scrollX and the playhead pixel use.
                        // `canvas.width` is the DEVICE-pixel backing store (both
                        // renderers set it to CSS width × devicePixelRatio), so
                        // reading it inflated the threshold by the dpr: at dpr 2
                        // it sat at 150% of the viewport and the playhead ran off
                        // screen before follow-playhead ever fired. Use the
                        // container's CSS box, as the zoom/scroll handlers above
                        // already do.
                        const nextScrollX = resolvePlayheadFollowScroll({
                            previousPlayheadBeat: lastPlayheadBeat,
                            playheadBeat,
                            isPlaying,
                            wasPlaying: lastFrameWasPlaying,
                            autoScrollEnabled: viewState.autoScrollEnabled,
                            scrollX: viewState.scrollX,
                            viewportWidth: container.getBoundingClientRect().width,
                            pixelsPerBeat: viewState.pixelsPerBeat,
                        });
                        if (nextScrollX !== null) {
                            setScrollX(nextScrollX);
                        }
                    }
                    lastPlayheadBeat = playheadBeat;
                    lastFrameWasPlaying = isPlaying;

                    const model = buildTimelineRenderModel();
                    renderer.render(model);
                }
            };

            animationScheduler.register(`timeline-${renderId}`, renderLoop);
        };

        // Async renderer setup inside an effect. A rejection (e.g. WebGPU init
        // failing) leaves the canvas blank, so it is surfaced rather than dropped.
        initRenderer().catch((error: unknown) => {
            console.error('Failed to initialize timeline renderer', error);
        });

        const resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const { width, height } = entry.contentRect;
                rendererRef.current?.resize(width, height);
                // Both restored offsets are clamped against the real canvas,
                // which must be recorded before the first wheel event.
                setTimelineViewportSize({ viewportWidth: width, viewportHeight: height });
            }
            // Immediately re-render after resize to prevent a 1-frame flash.
            // Setting canvas.width/height clears all pixel data, but the dirty
            // flag would only trigger a redraw on the NEXT animation frame,
            // leaving the canvas blank for one frame.
            if (rendererRef.current) {
                const model = buildTimelineRenderModel();
                rendererRef.current.render(model);
                dirty = false;
            }
        });
        resizeObserver.observe(container);

        return () => {
            disposed = true;
            animationScheduler.unregister(`timeline-${renderId}`);
            resizeObserver.disconnect();
            rendererRef.current?.dispose();
            rendererRef.current = null;
            for (const unsub of unsubs) {
                unsub();
            }
        };
    }, [canvasGeneration]);

    // A stopped timeline repaints only when marked dirty, and no store changes with the theme.
    useEffect(() => {
        markDirtyRef.current?.();
    }, [themeRevision]);

    return (
        <div
            ref={containerRef}
            id={containerId}
            className="relative flex-1 overflow-hidden"
            style={{ minHeight: timelineMinimumHeight }}
            onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                interactions.setIsDragOver(true);
            }}
            onDragLeave={(e) => {
                if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) {
                    interactions.setIsDragOver(false);
                }
            }}
            onDrop={interactions.handleFileDrop}
        >
            {interactions.isDragOver ? (
                <Stack
                    align="center"
                    justify="center"
                    className="absolute inset-0 z-10 bg-lit/10 border-2 border-dashed border-lit pointer-events-none"
                    role="status"
                    aria-live="polite"
                >
                    <Stack align="center" gap={2} className="daw-floating-surface rounded-lg px-4 py-3">
                        <span className="text-sm font-medium text-lit">Drop audio or MIDI files here</span>
                        <span className="text-xs text-text-secondary">WAV, MP3, FLAC, AIFF, OGG, MIDI</span>
                    </Stack>
                </Stack>
            ) : null}
            {interactions.isImporting ? (
                <Row
                    justify="center"
                    className="absolute inset-0 z-20 bg-surface-base/60 pointer-events-none"
                    role="status"
                    aria-live="polite"
                >
                    <Row gap={2} className="daw-floating-surface rounded-lg px-4 py-2">
                        {/* Decorative spinner: only animate when the user has not
                            requested reduced motion (prefers-reduced-motion). */}
                        <div className="size-4 motion-safe:animate-spin rounded-full border-2 border-lit border-t-transparent" />
                        <span className="text-sm font-medium text-foreground">Importing audio…</span>
                    </Row>
                </Row>
            ) : null}
            <canvas
                key={canvasGeneration}
                ref={canvasRef}
                // `peer`: while it is pressed, the vertical scrollbar's thumb takes no pointer.
                className={getTimelineCanvasClass(pointerInteraction)}
                style={{ cursor: interactions.getCursor() }}
                aria-label="Timeline editor surface"
                aria-description="Arrangement timeline showing tracks, clips, and playhead position. Scroll to pan, Ctrl+scroll to zoom. Click to set playhead. Click clips to select. Double-click clip to edit."
                tabIndex={0}
                onFocus={() => setPointerInteraction(false)}
                onBlur={() => setPointerInteraction(false)}
                onKeyDown={() => setPointerInteraction(false)}
                onMouseDown={(e) => {
                    closeContextMenu();
                    interactions.handleMouseDown(e);
                }}
                onMouseMove={interactions.handleMouseMove}
                onMouseUp={interactions.handleMouseUp}
                onMouseLeave={interactions.handleMouseLeave}
                onDoubleClick={interactions.handleDoubleClick}
                onContextMenu={interactions.handleContextMenu}
                onPointerDown={(event) => {
                    setPointerInteraction(true);
                    interactions.handlePointerDown(event);
                }}
                onPointerMove={interactions.handlePointerMove}
                onPointerUp={interactions.handlePointerUp}
                onPointerCancel={interactions.handlePointerCancel}
            />

            <PresenceOverlayHost
                beatToX={(beat) => {
                    if (!timelineView) {
                        return 0;
                    }
                    return beat * timelineView.pixelsPerBeat - timelineView.scrollX;
                }}
                trackIdToCenterY={(trackId) => {
                    if (!timelineView) {
                        return null;
                    }
                    const model = buildTimelineRenderModel(inlineAutomation, heightMode);
                    const scrollY = timelineView.scrollY ?? 0;
                    let y = 0;
                    for (const track of model.tracks) {
                        if (track.id === trackId) {
                            return y + track.height / 2 - scrollY;
                        }
                        y += getRenderedTrackExtent(track);
                    }
                    return null;
                }}
            />

            <PendingMidiClipOverlay />
            <TimelineVScrollbar controlsId={containerId} canvasRef={canvasRef} />

            {rubberBandStyle ? (
                <div
                    className="absolute border border-solid border-state-selection bg-state-selection/10 pointer-events-none z-10"
                    style={rubberBandStyle}
                />
            ) : null}

            {marqueeStyle ? (
                <div
                    className="absolute border border-dashed border-lit bg-lit/10 pointer-events-none z-10"
                    style={marqueeStyle}
                />
            ) : null}

            {contextMenu?.kind === 'clip' ? (
                <ClipContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    clipId={contextMenu.clipId}
                    splitBeat={contextMenu.splitBeat}
                    onClose={closeContextMenu}
                />
            ) : null}
            {contextMenu?.kind === 'empty' ? (
                <TimelineEmptyMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    trackId={contextMenu.trackId}
                    beat={contextMenu.beat}
                    onClose={closeContextMenu}
                />
            ) : null}
        </div>
    );
};

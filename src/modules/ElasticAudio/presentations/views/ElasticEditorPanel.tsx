import { type ReactElement, type PointerEvent, type MouseEvent, useEffect, useRef, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawControlStrip } from '#/components/daw/DawControlStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { useStore } from '#/infra/store/useStore';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultTimelineEditingState,
    defaultTrackState,
    timelineEditingStore,
    trackStore,
    defaultWarpStateStoreState,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import {
    addManualWarpMarker,
    getStretchModeInfo,
    removeWarpMarker,
    removeWarpMarkers,
    setStretchMode,
    STRETCH_MODES,
    toggleWarpMarkerLock,
} from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { resolveToken } from '#/utils/UI/resolveToken';

import { audioWarpStore, WARP_ALGORITHMS, type WarpAlgorithm } from '../../stores/audioWarp';
import { defaultElasticAudioState, elasticAudioStore, type ElasticEditorTool } from '../../stores/elasticAudio';
import { getAlgorithmInfo } from '../../useCases/audioWarping/getAlgorithmInfo';
import { setDefaultAlgorithm } from '../../useCases/audioWarping/setDefaultAlgorithm';
import { cancelTransientDetection } from '../../useCases/elasticAudio/cancelTransientDetection';
import { detectElasticEditorTransients } from '../../useCases/elasticAudio/detectElasticEditorTransients';
import { resolveAudibleSourceSpans } from '../../useCases/elasticAudio/resolveAudibleSourceSpans';
import { resolveElasticEditorTarget } from '../../useCases/elasticAudio/resolveElasticEditorTarget';
import { selectElasticMarkers } from '../../useCases/elasticAudio/selectElasticMarkers';
import { setElasticSensitivity } from '../../useCases/elasticAudio/setElasticSensitivity';
import { setElasticTool } from '../../useCases/elasticAudio/setElasticTool';
import { quantizeTransients } from '../../useCases/quantizeTransients';
import { useMarkerDragPreview } from '../hooks/useMarkerDragPreview';

import {
    backingPixelRatio,
    dimmedRanges,
    markerColor,
    strokeBeatGrid,
    visibleBinRange,
    visibleMarkers,
    type WarpMarkerView,
} from '../renderers/elasticWaveformDrawing';

type StretchMode = 'repitch' | 'phase-vocoder' | 'wsola';

// Stretch modes selectable today. Same treatment as the Algorithm selector
// below: only modes with a live executor are offered, so the toolbar never
// presents a choice the product cannot perform. `phase-vocoder` and `wsola`
// await the in-house streaming engine.
const AVAILABLE_STRETCH_MODES: StretchMode[] = STRETCH_MODES.filter((mode) => getStretchModeInfo(mode).available);

// Warp algorithms selectable today. Only executors that actually run are offered
// (SPEC-time-stretch-engine AC-002 / AC-015). Repitch is the sole available mode;
// phase-vocoder and wsola stay hidden until the in-house engine lands, so the
// toolbar never presents a fake or third-party-branded choice.
const AVAILABLE_ALGORITHMS: WarpAlgorithm[] = WARP_ALGORITHMS.filter(
    (algorithm) => getAlgorithmInfo(algorithm).available
);

type WarpStateView = {
    enabled: boolean;
    markers: WarpMarkerView[];
    stretchMode: StretchMode;
    originalTempo: number | null;
};

type DragState = {
    markerId: string;
    pointerId: number;
    altKey: boolean;
    ctrlKey: boolean;
    startOriginalBeat: number;
    startWarpedBeat: number;
};

const TOOL_BUTTONS: Array<{ id: ElasticEditorTool; label: string }> = [
    { id: 'select', label: 'Select' },
    { id: 'add-marker', label: 'Add' },
    { id: 'remove-marker', label: 'Remove' },
    { id: 'lock-marker', label: 'Lock' },
];

const EMPTY_WARP_STATE: WarpStateView = { enabled: false, markers: [], stretchMode: 'repitch', originalTempo: null };

export const ElasticEditorPanel = (): ReactElement => {
    const elasticState = useStore(elasticAudioStore, defaultElasticAudioState);
    const preferences = useStore(preferencesStore, defaultPreferences);
    const timelineEditing = useStore(timelineEditingStore, defaultTimelineEditingState);
    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);
    const trackState = useStore(trackStore, defaultTrackState);
    const warpStates = useStore(warpStateStore, defaultWarpStateStoreState);
    const warpSnapshot = useStore(audioWarpStore, {
        clipSettings: new Map(),
        defaultAlgorithm: 'repitch' as WarpAlgorithm,
        globalPitchShift: 0,
    });

    const { clipId, clip } = resolveElasticEditorTarget(elasticState, clipSelection, trackState);
    const snapValue = timelineEditing.snapValue;
    const transientSensitivity = preferences.elasticTransientSensitivity;
    const isAudioClip = clip !== null && clip.type === 'audio';

    const tempo = useStore(transportStore, defaultTransportState).tempo;
    const storedWarpState = (clipId === null ? undefined : warpStates.states[clipId]) ?? EMPTY_WARP_STATE;
    // A marker drag previews here and writes the document once, on release.
    const markerDrag = useMarkerDragPreview(clipId);
    const warpState = markerDrag.overlay(storedWarpState);
    const [detectionStatus, setDetectionStatus] = useState('');
    const detectRequest = useRef(0);
    useEffect(() => {
        setDetectionStatus('');
        return () => {
            detectRequest.current++;
            if (clipId) {
                cancelTransientDetection(clipId);
            }
        };
    }, [clipId]);
    const [zoom, setZoom] = useState(1);
    const [viewScrollLeft, setViewScrollLeft] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const previousDrawingRef = useRef<WaveformDrawing | null>(null);
    const sourceFrameRef = useRef<{ key: string; tempo: number } | null>(null);
    const scrolledToWindowRef = useRef<string | null>(null);
    const dragRef = useRef<DragState | null>(null);
    const didDragRef = useRef(false);

    useEffect(() => {
        if (clipId === null) {
            return undefined;
        }
        const onKeyDown = (event: KeyboardEvent): void => {
            const target = event.target as HTMLElement | null;
            if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) {
                return;
            }
            if (!elasticState.openClipId) {
                return;
            }
            if (event.key === 't' || event.key === 'T') {
                setElasticTool('add-marker');
                event.preventDefault();
            } else if (event.key === 'g' || event.key === 'G') {
                void quantizeTransients(clipId, snapValue, transientSensitivity);
                event.preventDefault();
            } else if (event.key === 'Delete' || event.key === 'Backspace') {
                void removeWarpMarkers(clipId, elasticState.selectedMarkerIds);
                event.preventDefault();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [clipId, elasticState.openClipId, elasticState.selectedMarkerIds, snapValue, transientSensitivity]);

    const beatWidth = Math.max(1, 40 * zoom);
    const sourceFrameKey = `${clipId ?? ''}:${clip?.audioBufferId ?? ''}`;
    let sourceFrame = sourceFrameRef.current;
    if (sourceFrame?.key !== sourceFrameKey) {
        sourceFrame = { key: sourceFrameKey, tempo: warpState.originalTempo ?? tempo };
        sourceFrameRef.current = sourceFrame;
    }
    const sourceTempo = sourceFrame.tempo;

    useEffect(() => {
        const audibleSpans = resolveAudibleSourceSpans(clip, sourceTempo, tempo);
        const args: DrawArgs = {
            canvasRef,
            containerRef,
            previousDrawingRef,
            beatWidth,
            warpState,
            clipAudioBufferId: clip?.audioBufferId ?? null,
            audibleSpans,
            tempo: sourceTempo,
            scrollKey: `${sourceFrameKey}:${audibleSpans[0]?.startBeats ?? 0}`,
            scrolledToWindowRef,
            viewScrollLeft,
        };
        // Paint in the next frame, so a marker commit's task never also pays for the canvas;
        // a newer change cancels this frame and the latest arguments win.
        const frame = requestAnimationFrame(() => drawWaveform(args));
        const canvas = canvasRef.current;
        const invalidate = (): void => {
            previousDrawingRef.current = null;
        };
        const restore = (): void => {
            invalidate();
            drawWaveform(args);
        };
        canvas?.addEventListener('contextlost', invalidate);
        canvas?.addEventListener('contextrestored', restore);
        return () => {
            cancelAnimationFrame(frame);
            canvas?.removeEventListener('contextlost', invalidate);
            canvas?.removeEventListener('contextrestored', restore);
        };
    }, [clipId, zoom, warpState, beatWidth, viewScrollLeft, clip, tempo, sourceTempo, sourceFrameKey]);

    if (clipId === null || !isAudioClip) {
        return (
            <Row justify="center" className="h-full p-6 text-center">
                <div>
                    <div className="text-sm text-muted-foreground">Select an audio clip to open the Elastic editor</div>
                    <div className="mt-2 text-[11px] text-muted-foreground/70">
                        Detect transients, correct them manually, then quantize to the grid.
                    </div>
                </div>
            </Row>
        );
    }

    const handleDetect = (): void => {
        const request = ++detectRequest.current;
        setDetectionStatus('Detecting…');
        void detectElasticEditorTransients(clipId, preferences.elasticTransientSensitivity).then(
            (completed) => {
                if (request !== detectRequest.current) {
                    return;
                }
                setDetectionStatus(completed ? 'Detection complete' : '');
            },
            () => {
                if (request === detectRequest.current) {
                    setDetectionStatus('Detection cancelled or failed. Try again.');
                }
            }
        );
    };

    const handleQuantize = (): void => {
        void quantizeTransients(clipId, snapValue, transientSensitivity);
    };

    const handleToolClick = (tool: ElasticEditorTool): void => {
        setElasticTool(tool);
    };

    const handleSensitivity = (value: number): void => {
        const request = ++detectRequest.current;
        setDetectionStatus('Detecting…');
        void setElasticSensitivity(value).then(
            () => {
                if (request === detectRequest.current) {
                    setDetectionStatus('');
                }
            },
            () => {
                if (request === detectRequest.current) {
                    setDetectionStatus('Detection cancelled or failed. Try again.');
                }
            }
        );
    };

    const handleStretchMode = (mode: StretchMode): void => {
        void setStretchMode(clipId, mode);
    };

    const handleAlgorithm = (algorithm: WarpAlgorithm): void => {
        setDefaultAlgorithm(algorithm);
    };

    const hitTestMarker = (x: number): WarpMarkerView | null => {
        const markers = visibleMarkers(
            warpState.markers,
            beatWidth,
            viewScrollLeft,
            containerRef.current?.clientWidth ?? 0
        );
        return markers.find((m) => Math.abs(m.warpedBeat * beatWidth - x) < 8) ?? null;
    };

    const getCanvasX = (e: { clientX: number }): number => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return 0;
        }
        const rect = canvas.getBoundingClientRect();
        return e.clientX - rect.left + (containerRef.current?.scrollLeft ?? 0);
    };

    const onPointerDown = (event: PointerEvent<HTMLCanvasElement>): void => {
        const x = getCanvasX(event);
        const hit = hitTestMarker(x);
        const tool = elasticState.tool;

        if (tool === 'add-marker') {
            if (!hit) {
                void addManualWarpMarker({ clipId, beat: x / beatWidth });
            }
            return;
        }
        if (tool === 'remove-marker') {
            if (hit) {
                void removeWarpMarker(clipId, hit.id);
            }
            return;
        }
        if (tool === 'lock-marker') {
            if (hit) {
                void toggleWarpMarkerLock(clipId, hit.id);
            }
            return;
        }

        if (hit) {
            markerDrag.begin(hit.id);
            dragRef.current = {
                markerId: hit.id,
                pointerId: event.pointerId,
                altKey: event.altKey,
                ctrlKey: event.ctrlKey,
                startOriginalBeat: hit.originalBeat,
                startWarpedBeat: hit.warpedBeat,
            };
            didDragRef.current = false;
            (event.target as HTMLCanvasElement).setPointerCapture(event.pointerId);
            selectElasticMarkers([hit.id]);
        }
    };

    const onPointerMove = (event: PointerEvent<HTMLCanvasElement>): void => {
        const drag = dragRef.current;
        if (!drag) {
            return;
        }
        didDragRef.current = true;
        const x = getCanvasX(event);
        const beatRaw = Math.max(0, x / beatWidth);
        const beat = drag.ctrlKey || event.ctrlKey ? snapToGrid(beatRaw, timelineEditing.snapValue ?? 1) : beatRaw;
        const movesOriginal = drag.altKey || event.altKey;
        markerDrag.move(drag.markerId, movesOriginal ? { originalBeat: beat } : { warpedBeat: beat });
    };

    const finishMarkerDrag = (): void => {
        const drag = dragRef.current;
        if (!drag) {
            return;
        }
        dragRef.current = null;
        markerDrag.release(drag.markerId);
    };

    // A cancelled gesture leaves the document untouched.
    const cancelMarkerDrag = (): void => {
        dragRef.current = null;
        markerDrag.cancel();
    };

    const onPointerUp = (event: PointerEvent<HTMLCanvasElement>): void => {
        const drag = dragRef.current;
        if (drag) {
            (event.target as HTMLCanvasElement).releasePointerCapture(drag.pointerId);
        }
        finishMarkerDrag();
    };

    const onContextMenu = (event: MouseEvent<HTMLCanvasElement>): void => {
        event.preventDefault();
    };

    const counts = countMarkers(warpState.markers);
    const quantizeDisabled = !elasticState.detected || warpState.markers.length === 0;

    return (
        <Stack className="h-full overflow-hidden" data-testid="elastic-editor-panel">
            <DawControlStrip className="px-3 py-1.5 gap-2">
                <Row
                    gap={0.5}
                    className="rounded-md border border-border/40 p-0.5"
                    role="radiogroup"
                    aria-label="Elastic tool"
                >
                    {TOOL_BUTTONS.map((tool) => (
                        <Button
                            key={tool.id}
                            variant={elasticState.tool === tool.id ? 'secondary' : 'ghost'}
                            size="xs"
                            className="h-6 px-2 text-[10px]"
                            aria-pressed={elasticState.tool === tool.id}
                            data-testid={`elastic-tool-${tool.id}`}
                            onClick={() => handleToolClick(tool.id)}
                        >
                            {tool.label}
                        </Button>
                    ))}
                </Row>

                <Row gap={2}>
                    <span className="text-[10px] text-muted-foreground">Sensitivity</span>
                    <Slider
                        value={[preferences.elasticTransientSensitivity * 100]}
                        onValueChange={([v]) => {
                            if (v !== undefined) {
                                handleSensitivity(v / 100);
                            }
                        }}
                        min={0}
                        max={100}
                        step={1}
                        className="w-24"
                        aria-label="Transient detection sensitivity"
                    />
                    <span className="w-8 text-right text-[10px] tabular-nums text-muted-foreground">
                        {(preferences.elasticTransientSensitivity * 100).toFixed(0)}
                    </span>
                </Row>

                <Button
                    variant="secondary"
                    size="xs"
                    className="h-6 px-2 text-[10px]"
                    data-testid="elastic-detect-button"
                    onClick={handleDetect}
                >
                    Detect
                </Button>
                <Button
                    variant="secondary"
                    size="xs"
                    className="h-6 px-2 text-[10px]"
                    data-testid="elastic-quantize-button"
                    onClick={handleQuantize}
                    disabled={quantizeDisabled}
                >
                    Quantize
                </Button>

                {AVAILABLE_STRETCH_MODES.length > 1 ? (
                    <Row as="label" gap={1} className="text-[10px] text-muted-foreground">
                        Stretch
                        <DawCompactSelect
                            className="daw-inset-surface rounded px-1 py-0.5 text-[10px] text-foreground"
                            value={warpState.stretchMode}
                            onChange={(e) => handleStretchMode(e.target.value as StretchMode)}
                            aria-label="Stretch mode"
                        >
                            {AVAILABLE_STRETCH_MODES.map((mode) => (
                                <option key={mode} value={mode}>
                                    {getStretchModeInfo(mode).name}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </Row>
                ) : null}

                {AVAILABLE_ALGORITHMS.length > 1 ? (
                    <Row as="label" gap={1} className="text-[10px] text-muted-foreground">
                        Algorithm
                        <DawCompactSelect
                            className="daw-inset-surface rounded px-1 py-0.5 text-[10px] text-foreground"
                            value={warpSnapshot.defaultAlgorithm}
                            onChange={(e) => handleAlgorithm(e.target.value as WarpAlgorithm)}
                            aria-label="Warp algorithm"
                        >
                            {AVAILABLE_ALGORITHMS.map((algo) => (
                                <option key={algo} value={algo}>
                                    {getAlgorithmInfo(algo).name}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </Row>
                ) : null}

                <Row gap={2} className="ml-auto text-[10px] text-muted-foreground">
                    <span>Zoom</span>
                    <Slider
                        value={[zoom * 100]}
                        onValueChange={([v]) => {
                            if (v !== undefined) {
                                setZoom(v / 100);
                            }
                        }}
                        min={25}
                        max={400}
                        step={25}
                        className="w-20"
                        aria-label="Waveform zoom"
                    />
                </Row>
            </DawControlStrip>

            <div
                ref={containerRef}
                className="relative flex-1 overflow-auto"
                onScroll={(e) => setViewScrollLeft((e.target as HTMLDivElement).scrollLeft)}
            >
                <canvas
                    ref={canvasRef}
                    className="cursor-crosshair"
                    aria-label="Elastic waveform canvas"
                    data-testid="elastic-waveform-canvas"
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={cancelMarkerDrag}
                    onLostPointerCapture={finishMarkerDrag}
                    onContextMenu={onContextMenu}
                />
            </div>

            <Row
                justify="between"
                gap={3}
                className="border-t border-border/40 px-3 py-1 text-[10px] text-muted-foreground"
                data-testid="elastic-detail-strip"
            >
                <span>
                    {counts.transient} transient{plural(counts.transient)}, {counts.user} user, {counts.locked} locked
                </span>
                <span role="status">{detectionStatus}</span>
                <span className="text-[9px] opacity-70">T: transient tool · G: quantize · Delete: remove selected</span>
            </Row>
        </Stack>
    );
};

function countMarkers(markers: ReadonlyArray<WarpMarkerView>): {
    transient: number;
    user: number;
    locked: number;
} {
    let transient = 0;
    let user = 0;
    let locked = 0;
    for (const marker of markers) {
        const origin = marker.origin ?? 'user';
        if (origin === 'transient-auto') {
            transient++;
        } else if (origin === 'user') {
            user++;
        }
        if (marker.locked) {
            locked++;
        }
    }
    return { transient, user, locked };
}

function plural(count: number): string {
    return count === 1 ? '' : 's';
}

function snapToGrid(beat: number, snap: number): number {
    if (snap <= 0) {
        return beat;
    }
    return Math.round(beat / snap) * snap;
}

type DrawArgs = {
    canvasRef: { current: HTMLCanvasElement | null };
    containerRef: { current: HTMLDivElement | null };
    previousDrawingRef: { current: WaveformDrawing | null };
    beatWidth: number;
    warpState: WarpStateView;
    clipAudioBufferId: string | null;
    audibleSpans: ReturnType<typeof resolveAudibleSourceSpans>;
    tempo: number;
    scrollKey: string;
    scrolledToWindowRef: { current: string | null };
    viewScrollLeft: number;
};

type WaveformDrawing = {
    canvas: HTMLCanvasElement;
    context: CanvasRenderingContext2D;
    peaks: Float32Array | null;
    sourceId: string | null;
    width: number;
    height: number;
    backingWidth: number;
    backingHeight: number;
    containerWidth: number;
    dpr: number;
    beatWidth: number;
    scrollLeft: number;
    windowsKey: string;
    background: string;
    cssWidth: string;
    cssHeight: string;
    markers: WarpMarkerView[];
    strokeStyle: CanvasRenderingContext2D['strokeStyle'];
};

function sameMarkerVisuals(previous: readonly WarpMarkerView[], current: readonly WarpMarkerView[]): boolean {
    return (
        previous.length === current.length &&
        previous.every((marker, index) => {
            const other = current[index];
            return (
                other !== undefined &&
                marker.id === other.id &&
                marker.originalBeat === other.originalBeat &&
                marker.warpedBeat === other.warpedBeat &&
                marker.origin === other.origin &&
                marker.confidence === other.confidence &&
                marker.locked === other.locked
            );
        })
    );
}

function sameWaveformDrawing(previous: WaveformDrawing | null, current: WaveformDrawing): boolean {
    return (
        previous !== null &&
        previous.canvas === current.canvas &&
        previous.context === current.context &&
        previous.peaks === current.peaks &&
        previous.sourceId === current.sourceId &&
        previous.width === current.width &&
        previous.height === current.height &&
        previous.containerWidth === current.containerWidth &&
        previous.dpr === current.dpr &&
        previous.beatWidth === current.beatWidth &&
        previous.scrollLeft === current.scrollLeft &&
        previous.windowsKey === current.windowsKey &&
        previous.background === current.background &&
        current.canvas.width === current.backingWidth &&
        current.canvas.height === current.backingHeight &&
        current.canvas.style.width === previous.cssWidth &&
        current.canvas.style.height === previous.cssHeight &&
        // Even a same-size backing assignment or context.reset() erases pixels and
        // resets strokeStyle to black. Every completed draw leaves a nonblack grid/marker stroke.
        previous.strokeStyle === current.context.strokeStyle &&
        sameMarkerVisuals(previous.markers, current.markers)
    );
}

function drawWaveform(args: DrawArgs): void {
    const {
        canvasRef,
        containerRef,
        previousDrawingRef,
        beatWidth,
        warpState,
        clipAudioBufferId,
        audibleSpans,
        tempo,
        scrollKey,
        scrolledToWindowRef,
        viewScrollLeft,
    } = args;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) {
        return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }
    // Markers and peaks share the source tempo captured for this clip and buffer. Live project tempo
    // changes only the playback projection, never this saved marker coordinate frame.
    const sourceSeconds = clipAudioBufferId ? (audioBufferCache.get(clipAudioBufferId)?.duration ?? 0) : 0;
    const sourceBeats = (sourceSeconds * tempo) / 60;
    const lastWindowEndBeats = audibleSpans.reduce((max, span) => Math.max(max, span.endBeats), 0);
    // The source and the audible windows set the extent, so the canvas keeps its size when Detect adds
    // markers: growing the backing store inside the commit frame re-layouts, repaints and re-commits it.
    const contentBeats = Math.max(
        64,
        sourceBeats + 8,
        lastWindowEndBeats + 8,
        warpState.markers.reduce((max, m) => Math.max(max, m.warpedBeat, m.originalBeat), 0) + 8
    );
    const width = Math.max(container.clientWidth, contentBeats * beatWidth);
    const height = Math.max(120, container.clientHeight);
    const dpr = backingPixelRatio(window.devicePixelRatio || 1, width, height);
    const backingWidth = Math.floor(width * dpr);
    const backingHeight = Math.floor(height * dpr);
    const background = resolveToken('--color-bg-overlay', '#151515');
    const windows = audibleSpans.map((span) => ({
        startX: span.startBeats * beatWidth,
        endX: span.endBeats * beatWidth,
    }));
    const windowsKey = windows.map((window) => `${window.startX}:${window.endX}`).join('|');
    const sourceBins = Math.max(1, Math.floor(sourceBeats * beatWidth));
    // Peak arrays are retained unchanged by audioBufferCache; publishing/replacing or
    // removing a source invalidates its waveform cache. A new peak identity must redraw.
    const peaks = clipAudioBufferId ? audioBufferCache.getWaveformPeaks(clipAudioBufferId, sourceBins) : null;
    const drawing: WaveformDrawing = {
        canvas,
        context: ctx,
        peaks,
        sourceId: clipAudioBufferId,
        width,
        height,
        backingWidth,
        backingHeight,
        containerWidth: container.clientWidth,
        dpr,
        beatWidth,
        scrollLeft: viewScrollLeft,
        windowsKey,
        background,
        cssWidth: canvas.style.width,
        cssHeight: canvas.style.height,
        markers: warpState.markers,
        strokeStyle: ctx.strokeStyle,
    };
    if (sameWaveformDrawing(previousDrawingRef.current, drawing)) {
        return;
    }
    previousDrawingRef.current = null;
    if (canvas.width !== backingWidth) {
        canvas.width = backingWidth;
    }
    if (canvas.height !== backingHeight) {
        canvas.height = backingHeight;
    }
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (scrolledToWindowRef.current !== scrollKey) {
        scrolledToWindowRef.current = scrollKey;
        container.scrollLeft = windows[0]?.startX ?? 0;
    }
    // Only the bins in view are stroked, so a scroll redraw costs the viewport, not the source length.
    const binRange = visibleBinRange(container.scrollLeft, container.clientWidth, peaks?.length ?? 0);

    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    const midY = height / 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    if (peaks) {
        if (peaks.some((v) => v > 0)) {
            ctx.fillStyle = 'rgba(90,150,115,0.5)';
            ctx.beginPath();
            ctx.moveTo(binRange.first, midY);
            for (let i = binRange.first; i <= binRange.last; i++) {
                ctx.lineTo(i, midY - peaks[i]! * midY * 0.9);
            }
            ctx.lineTo(binRange.last, midY);
            for (let i = binRange.last; i >= binRange.first; i--) {
                ctx.lineTo(i, midY + peaks[i]! * midY * 0.9);
            }
            ctx.closePath();
            ctx.fill();
        }
    }

    // Source outside the clip's audible windows stays visible, dimmed.
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    for (const range of dimmedRanges(windows, width)) {
        ctx.fillRect(range.x, 0, range.width, height);
    }

    const grid = { width, height, beatWidth };
    strokeBeatGrid(ctx, grid, 'rgba(255,255,255,0.03)', (beat) => beat % 4 !== 0);
    strokeBeatGrid(ctx, grid, 'rgba(255,255,255,0.1)', (beat) => beat % 4 === 0);

    const markers = visibleMarkers(warpState.markers, beatWidth, viewScrollLeft, container.clientWidth);
    for (const marker of markers) {
        const x = marker.warpedBeat * beatWidth;
        if (x < -16 || x > width + 16) {
            continue;
        }
        const color = markerColor(marker);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
        ctx.lineWidth = 1;

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x - 5, 0);
        ctx.lineTo(x + 5, 0);
        ctx.lineTo(x, 8);
        ctx.closePath();
        ctx.fill();

        if (marker.locked) {
            ctx.fillStyle = 'rgba(255,255,255,0.8)';
            ctx.fillRect(x - 2, 10, 4, 4);
        }
    }
    previousDrawingRef.current = {
        canvas,
        context: ctx,
        peaks,
        sourceId: clipAudioBufferId,
        width,
        height,
        backingWidth,
        backingHeight,
        containerWidth: container.clientWidth,
        dpr,
        beatWidth,
        scrollLeft: viewScrollLeft,
        windowsKey,
        background,
        cssWidth: canvas.style.width,
        cssHeight: canvas.style.height,
        markers: structuredClone(warpState.markers),
        strokeStyle: ctx.strokeStyle,
    };
}

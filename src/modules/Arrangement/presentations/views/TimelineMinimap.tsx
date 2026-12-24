import {
    type ReactElement,
    type MouseEvent,
    type KeyboardEvent,
    useEffect,
    useRef,
    useLayoutEffect,
    useState,
    useId,
} from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { formatMusicalPosition, getBarNumberAtBeat, getLastBarNumberBeforeBeat } from '#/modules/Transport/useCases';
import {
    getTimelineMinimapDisplayHeight,
    TIMELINE_MINIMAP_COMPACT_HEIGHT,
    TIMELINE_MINIMAP_DEFAULT_HEIGHT,
} from '#/utils/TimelineMinimap/timelineMinimapHeight';
import { resolveToken } from '#/utils/UI/resolveToken';
import { liftSignalColor } from '#/utils/UI/signalInk';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { type ArrangementSection } from '../../models/Marker';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';
import { timelineViewStore, type TimelineViewState } from '../../stores/timelineViewStore';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';
import { getTimelineHorizontalContentWidth } from '../../useCases/getTimelineHorizontalContentWidth';
import { setTimelineMinimapAutoScroll } from '../../useCases/setTimelineMinimapAutoScroll';
import { setTimelineMinimapScrollX } from '../../useCases/setTimelineMinimapScrollX';
import { useThemeRevision } from '../hooks/useThemeRevision';

import { TimelineChromeSurface } from './TimelineChromeSurface';
import {
    getTimelineOverviewFrame,
    getTimelineOverviewJumpLeft,
    getTimelineOverviewScale,
    getTimelineOverviewScrollX,
    getTimelineOverviewX,
    type TimelineOverviewScale,
} from './timelineOverviewGeometry';
import { TIMELINE_OVERVIEW_PAINT } from './timelineOverviewPaint';
import { type BusyTrackStep, getBusyTrackSteps } from './timelineOverviewShape';
import { getTimelineVisibleBeats, getTimelineVisibleSpanPx } from './timelineVisibleSpan';

/** Clips are quiet on the minimap, so the view frame and section names read over them. */
const MINIMAP_CLIP_ALPHA = 0.55;
/** How high the busiest part of the song stands on the compact strip. */
const SHAPE_MAX_HEIGHT = 12;

type TimelineMinimapProps = {
    /** The stored height, or the height on screen: both show the same strip. */
    height?: number;
    /** The id of the timeline column the strip scrolls. */
    controlsId?: string;
};

type CanvasMetrics = {
    width: number;
    dpr: number;
};

function getDevicePixelRatio(): number {
    const dpr = window.devicePixelRatio;
    if (!Number.isFinite(dpr) || dpr <= 0) {
        return 1;
    }

    return dpr;
}

function getOrderedSections(sections: ArrangementSection[]): ArrangementSection[] {
    return sections
        .filter((section) => section.endBeat > section.startBeat)
        .toSorted(
            (first, second) =>
                first.startBeat - second.startBeat ||
                first.endBeat - second.endBeat ||
                first.id.localeCompare(second.id)
        );
}

/** The strip stands for the same scroll range as the scrollbar and the scroll clamps. */
function getOverviewScale(
    tracks: TrackStoreState['tracks'],
    stripWidth: number,
    viewportWidth: number,
    pixelsPerBeat: number
): TimelineOverviewScale {
    const contentWidth = getTimelineHorizontalContentWidth(tracks, pixelsPerBeat);
    return getTimelineOverviewScale({ stripWidth, contentWidth, viewportWidth, pixelsPerBeat });
}

/** One neutral shape standing on the bottom of the strip. */
function drawShape(
    ctx: CanvasRenderingContext2D,
    scale: TimelineOverviewScale,
    steps: readonly BusyTrackStep[],
    stripHeight: number
): void {
    const mostBusy = steps.reduce((most, step) => Math.max(most, step.count), 0);
    if (mostBusy === 0) {
        return;
    }

    ctx.fillStyle = resolveToken(TIMELINE_OVERVIEW_PAINT.shape.token, UNSTYLED_TOKEN_COLOR);
    ctx.globalAlpha = TIMELINE_OVERVIEW_PAINT.shape.alpha;
    ctx.beginPath();
    ctx.moveTo(0, stripHeight);
    let top = stripHeight;
    for (const step of steps) {
        const x = getTimelineOverviewX(scale, step.beat);
        ctx.lineTo(x, top);
        top = stripHeight;
        if (step.count > 0) {
            top -= Math.max(1, (step.count / mostBusy) * SHAPE_MAX_HEIGHT);
        }
        ctx.lineTo(x, top);
    }
    ctx.fill();
    ctx.globalAlpha = 1;
}

/** The visible range, on whole pixels so that its edge keeps its full contrast. */
function getViewFrameSpan(scale: TimelineOverviewScale, scrollX: number): { left: number; width: number } {
    const frame = getTimelineOverviewFrame(scale, scrollX);
    const left = Math.round(frame.left);
    return { left, width: Math.round(frame.left + frame.width) - left };
}

/** Painted before the song, so that the song stays visible inside the frame. */
function drawViewGround(
    ctx: CanvasRenderingContext2D,
    scale: TimelineOverviewScale,
    scrollX: number,
    stripHeight: number
): void {
    const { left, width } = getViewFrameSpan(scale, scrollX);
    ctx.fillStyle = resolveToken(TIMELINE_OVERVIEW_PAINT.frame.ground, UNSTYLED_TOKEN_COLOR);
    ctx.fillRect(left, 0, width, stripHeight);
}

function drawViewLine(
    ctx: CanvasRenderingContext2D,
    scale: TimelineOverviewScale,
    scrollX: number,
    stripHeight: number,
    isBright: boolean
): void {
    const { left, width } = getViewFrameSpan(scale, scrollX);
    if (width <= 1) {
        return;
    }

    const { rest, bright } = TIMELINE_OVERVIEW_PAINT.frame;
    ctx.strokeStyle = resolveToken(isBright ? bright : rest, UNSTYLED_TOKEN_COLOR);
    ctx.lineWidth = 1;
    ctx.strokeRect(left + 0.5, 0.5, width - 1, stripHeight - 1);
}

/** Lifts each distinct colour once, however many clips carry it. */
function createSignalColorLifter(): (color: string) => string {
    const lifted = new Map<string, string>();
    return (color) => {
        const known = lifted.get(color);
        if (known !== undefined) {
            return known;
        }
        const next = liftSignalColor(color);
        lifted.set(color, next);
        return next;
    };
}

type SignalColorCache = {
    tracks: TrackStoreState['tracks'];
    sections: ArrangementSection[];
    lift: (color: string) => string;
};

const EMPTY_METER_MAP = { changes: [] };

const defaultTrackState: TrackStoreState = { tracks: [], selectedTrackId: null };
const defaultTimelineView: TimelineViewState = {
    scrollX: 0,
    scrollY: 0,
    pixelsPerBeat: 12,
    autoScrollEnabled: true,
};

export const TimelineMinimap = ({
    height = TIMELINE_MINIMAP_DEFAULT_HEIGHT,
    controlsId,
}: TimelineMinimapProps): ReactElement => {
    const sectionDescriptionId = useId();
    const activeHeight = getTimelineMinimapDisplayHeight(height);
    const isCompact = activeHeight === TIMELINE_MINIMAP_COMPACT_HEIGHT;
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const isDraggingRef = useRef(false);
    const dragOffsetRef = useRef(0);
    // Holds the teardown for the in-flight drag's global listeners so an unmount
    // mid-drag can detach them; null when no drag is active.
    const dragCleanupRef = useRef<(() => void) | null>(null);
    /** Lifted colours survive scroll redraws and are dropped when the tracks or sections change. */
    const signalColorsRef = useRef<SignalColorCache | null>(null);
    /** The compact shape is counted when the tracks change, never on a scroll. */
    const shapeRef = useRef<{ tracks: TrackStoreState['tracks']; steps: BusyTrackStep[] } | null>(null);
    const [canvasMetrics, setCanvasMetrics] = useState<CanvasMetrics>({ width: 0, dpr: 1 });
    const themeRevision = useThemeRevision();
    const [isPointerOver, setIsPointerOver] = useState(false);
    /** A drag holds the frame bright after the pointer has left the strip. */
    const [isDragging, setIsDragging] = useState(false);
    const isFrameBright = isPointerOver || isDragging;

    const trackState = useStore(trackStore, defaultTrackState);
    const markerState = useStore(markerStore, defaultMarkerStoreState);
    const viewState = useStore(timelineViewStore, defaultTimelineView);

    const tracks = trackState.tracks;
    const sections = markerState.sections;
    const pixelsPerBeat = viewState.pixelsPerBeat;
    const scrollX = viewState.scrollX;
    const timelineViewportWidth = viewState.viewportWidth ?? 0;

    const transport = useStore(transportStore, defaultTransportState);
    const meterMap = useStore(timeSignatureMapStore, EMPTY_METER_MAP);
    const meter = {
        changes: meterMap.changes,
        defaultNumerator: transport.timeSignatureNumerator,
        defaultDenominator: transport.timeSignatureDenominator,
    };
    const readoutPixelsPerBeat = pixelsPerBeat > 0 && Number.isFinite(pixelsPerBeat) ? pixelsPerBeat : 12;
    const { contentWidth } = getOverviewScale(tracks, 0, timelineViewportWidth, readoutPixelsPerBeat);
    const sliderMaxBeats = Math.round(contentWidth / readoutPixelsPerBeat);
    const scrollStartBeat = Math.max(0, scrollX / readoutPixelsPerBeat);
    const sliderStartBeat = Math.min(sliderMaxBeats, Math.round(scrollStartBeat));
    const visibleEndBeat = scrollStartBeat + getTimelineVisibleBeats(timelineViewportWidth, readoutPixelsPerBeat);
    const sliderStartBar = getBarNumberAtBeat({ ...meter, beat: scrollStartBeat });
    const sliderEndBar = Math.max(sliderStartBar, getLastBarNumberBeforeBeat({ ...meter, beat: visibleEndBeat }));
    const sectionDescriptions = getOrderedSections(sections)
        .map(
            (section) =>
                `${section.name}, start ${formatMusicalPosition({ ...meter, beat: section.startBeat })}, end ${formatMusicalPosition({ ...meter, beat: section.endBeat })}.`
        )
        .join(' ');

    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }

        const canvasWidth = canvasMetrics.width;
        const dpr = canvasMetrics.dpr;
        const backingWidth = Math.round(canvasWidth * dpr);
        const backingHeight = Math.round(activeHeight * dpr);
        canvas.width = backingWidth;
        canvas.height = backingHeight;

        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, backingWidth, backingHeight);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, canvasWidth, activeHeight);

        if (canvasWidth <= 0) {
            return;
        }

        const safePixelsPerBeat = pixelsPerBeat > 0 && Number.isFinite(pixelsPerBeat) ? pixelsPerBeat : 12;
        const scale = getOverviewScale(tracks, canvasWidth, timelineViewportWidth, safePixelsPerBeat);

        ctx.fillStyle = resolveToken(TIMELINE_OVERVIEW_PAINT.ground, UNSTYLED_TOKEN_COLOR);
        ctx.fillRect(0, 0, canvasWidth, activeHeight);
        drawViewGround(ctx, scale, scrollX, activeHeight);

        if (isCompact) {
            let shape = shapeRef.current;
            if (!shape || shape.tracks !== tracks) {
                shape = { tracks, steps: getBusyTrackSteps(tracks) };
                shapeRef.current = shape;
            }
            drawShape(ctx, scale, shape.steps, activeHeight);
            drawViewLine(ctx, scale, scrollX, activeHeight, isFrameBright);
            return;
        }

        let signalColors = signalColorsRef.current;
        if (!signalColors || signalColors.tracks !== tracks || signalColors.sections !== sections) {
            signalColors = { tracks, sections, lift: createSignalColorLifter() };
            signalColorsRef.current = signalColors;
        }

        const trackCount = tracks.length;

        const beatsToPixels = getTimelineOverviewX(scale, 1);
        // Two pixels more than the 11px names, so accents on capitals are not cut.
        const sectionLabelHeight = sections.length > 0 ? 13 : 0;
        const contentTop = 1 + sectionLabelHeight;
        const drawableHeight = Math.max(1, activeHeight - contentTop - 1);
        const laneStep = trackCount > 0 ? drawableHeight / trackCount : drawableHeight;

        if (trackCount > 0) {
            ctx.globalAlpha = MINIMAP_CLIP_ALPHA;
            for (let index = 0; index < tracks.length; index++) {
                const track = tracks[index]!;
                const y = contentTop + index * laneStep;
                const availableHeight = Math.max(1, activeHeight - 1 - y);
                const clipHeight = Math.min(Math.max(1, laneStep - 1), availableHeight);

                for (const clip of track.clips) {
                    const x = clip.startBeat * beatsToPixels;
                    const w = Math.max(1, (clip.endBeat - clip.startBeat) * beatsToPixels);
                    ctx.fillStyle = signalColors.lift(clip.color || track.color || 'oklch(0.40 0.08 250)');

                    if (w > 3 && clipHeight > 2) {
                        ctx.beginPath();
                        ctx.roundRect(x, y, w, clipHeight, 1);
                        ctx.fill();
                    } else {
                        ctx.fillRect(x, y, w, clipHeight);
                    }
                }
            }
            ctx.globalAlpha = 1;
        }

        const orderedSections = getOrderedSections(sections);
        const sectionLabelColor = resolveToken('--color-text-primary', UNSTYLED_TOKEN_COLOR);
        ctx.font = '450 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        let previousLabelRight = -Infinity;
        for (const [index, section] of orderedSections.entries()) {
            const startX = section.startBeat * beatsToPixels;
            const endX = section.endBeat * beatsToPixels;
            const color = section.color || SECTION_COLORS[index % SECTION_COLORS.length]!;

            ctx.strokeStyle = signalColors.lift(color);
            ctx.globalAlpha = 0.6;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(startX + 0.5, 0.5);
            ctx.lineTo(startX + 0.5, activeHeight - 0.5);
            ctx.moveTo(endX - 0.5, 0.5);
            ctx.lineTo(endX - 0.5, activeHeight - 0.5);
            ctx.stroke();
            ctx.globalAlpha = 1;

            if (sectionLabelHeight === 0) {
                continue;
            }
            const labelX = startX + 4;
            const labelWidth = ctx.measureText(section.name).width;
            const labelRight = labelX + labelWidth;
            if (labelRight > endX - 3 || labelRight > canvasWidth || labelX < previousLabelRight + 4) {
                continue;
            }
            ctx.fillStyle = sectionLabelColor;
            // Rounded down the band, where the tallest accent clears the canvas top.
            ctx.fillText(section.name, labelX, Math.ceil(sectionLabelHeight / 2));
            previousLabelRight = labelRight;
        }
        ctx.globalAlpha = 1;

        drawViewLine(ctx, scale, scrollX, activeHeight, isFrameBright);
    }, [
        tracks,
        sections,
        pixelsPerBeat,
        scrollX,
        timelineViewportWidth,
        canvasMetrics,
        activeHeight,
        isCompact,
        themeRevision,
        isFrameBright,
    ]);

    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container) {
            return undefined;
        }

        const measure = (): void => {
            const rect = container.getBoundingClientRect();
            const dpr = getDevicePixelRatio();
            const width = Math.max(0, rect.width);
            setCanvasMetrics((current) => {
                if (current.width === width && current.dpr === dpr) {
                    return current;
                }
                return { width, dpr };
            });
        };

        const observer = new ResizeObserver(measure);
        let densityQuery: MediaQueryList | null = null;

        const stopObservingDensity = (): void => {
            if (!densityQuery) {
                return;
            }

            densityQuery.onchange = null;
            densityQuery = null;
        };

        const observeDensity = (): void => {
            stopObservingDensity();
            if (typeof window.matchMedia !== 'function') {
                return;
            }

            densityQuery = window.matchMedia(`(resolution: ${getDevicePixelRatio()}dppx)`);
            densityQuery.onchange = handleDensityChange;
        };

        function handleDensityChange(): void {
            measure();
            observeDensity();
        }

        observer.observe(container);
        observeDensity();
        window.addEventListener('resize', measure);

        return () => {
            observer.disconnect();
            stopObservingDensity();
            window.removeEventListener('resize', measure);
        };
    }, []);

    // Detach any global drag listeners still attached when the minimap unmounts.
    useEffect(() => {
        return () => {
            dragCleanupRef.current?.();
            dragCleanupRef.current = null;
        };
    }, []);

    /** Measured on each use, so a resize during a drag is computed against current geometry. */
    const measureStrip = (container: HTMLDivElement) => {
        const rect = container.getBoundingClientRect();
        const scale = getOverviewScale(tracks, rect.width, timelineViewportWidth, readoutPixelsPerBeat);
        return { left: rect.left, scale };
    };

    const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();

        const container = containerRef.current;
        if (!container) {
            return;
        }

        if (transportStore.value?.isPlaying) {
            setTimelineMinimapAutoScroll(false);
        }

        const strip = measureStrip(container);
        const clickX = event.clientX - strip.left;
        const frame = getTimelineOverviewFrame(strip.scale, scrollX);

        // Inside the frame the drag keeps hold of the clicked point. Outside it, the frame jumps
        // to centre there, and the drag holds it from where it really landed.
        let frameLeft = frame.left;
        if (clickX < frame.left || clickX > frame.left + frame.width) {
            frameLeft = getTimelineOverviewJumpLeft(strip.scale, clickX);
            setTimelineMinimapScrollX(getTimelineOverviewScrollX(strip.scale, frameLeft));
        }

        isDraggingRef.current = true;
        setIsDragging(true);
        dragOffsetRef.current = clickX - frameLeft;

        const handleMouseMove = (moveEvent: globalThis.MouseEvent) => {
            if (!isDraggingRef.current) {
                return;
            }
            const currentContainer = containerRef.current;
            if (!currentContainer) {
                return;
            }
            const current = measureStrip(currentContainer);
            const newFrameLeft = moveEvent.clientX - current.left - dragOffsetRef.current;
            setTimelineMinimapScrollX(getTimelineOverviewScrollX(current.scale, newFrameLeft));
        };

        const detachListeners = () => {
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
        };

        const handleMouseUp = () => {
            isDraggingRef.current = false;
            setIsDragging(false);
            detachListeners();
            dragCleanupRef.current = null;
        };

        dragCleanupRef.current = detachListeners;
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        // A modified key belongs to the window shortcut layer.
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
        }
        // Keys can arrive faster than React re-renders (held auto-repeat), so each step
        // starts from the store's current scroll, not the render-time closure value.
        const {
            scrollX: currentScrollX,
            pixelsPerBeat: currentPixelsPerBeat,
            viewportWidth: currentViewportWidth = 0,
        } = timelineViewStore.value ?? defaultTimelineView;
        const stepPx = 4 * currentPixelsPerBeat;
        const pagePx = getTimelineVisibleSpanPx(currentViewportWidth, currentPixelsPerBeat);
        let targetScrollX: number;

        switch (event.key) {
            case 'ArrowLeft':
            case 'ArrowDown':
                targetScrollX = currentScrollX - stepPx;
                break;
            case 'ArrowRight':
            case 'ArrowUp':
                targetScrollX = currentScrollX + stepPx;
                break;
            case 'PageUp':
                targetScrollX = currentScrollX - pagePx;
                break;
            case 'PageDown':
                targetScrollX = currentScrollX + pagePx;
                break;
            case 'Home':
                targetScrollX = 0;
                break;
            case 'End':
                targetScrollX = getOverviewScale(tracks, 0, currentViewportWidth, currentPixelsPerBeat).contentWidth;
                break;
            default:
                return;
        }

        event.preventDefault();
        event.stopPropagation();
        if (transportStore.value?.isPlaying) {
            setTimelineMinimapAutoScroll(false);
        }
        setTimelineMinimapScrollX(targetScrollX);
    };

    return (
        <>
            <TimelineChromeSurface
                tone="subtle"
                ref={containerRef}
                // No bottom border: it would cut the view frame's lower edge.
                className="group cursor-pointer border-b-0 outline-none"
                style={{ height: activeHeight }}
                onMouseDown={handleMouseDown}
                onKeyDown={handleKeyDown}
                onPointerEnter={() => setIsPointerOver(true)}
                onPointerLeave={() => setIsPointerOver(false)}
                tabIndex={0}
                aria-label="Timeline minimap — drag the viewport to scroll, click to jump, or use arrow keys"
                aria-describedby={sectionDescriptionId}
                data-testid="timeline-minimap"
                role="slider"
                aria-controls={controlsId}
                aria-valuemin={0}
                aria-valuemax={sliderMaxBeats}
                aria-valuenow={sliderStartBeat}
                aria-valuetext={`Bars ${sliderStartBar} to ${sliderEndBar}`}
            >
                <canvas ref={canvasRef} className="absolute inset-0" style={{ width: '100%', height: activeHeight }} />
                {/* Over the canvas and inside the strip, so nothing paints over or clips it. */}
                <span
                    aria-hidden="true"
                    data-testid="timeline-minimap-focus-outline"
                    className="pointer-events-none absolute inset-0 hidden ring-1 ring-inset ring-border-focus group-focus-visible:block"
                />
            </TimelineChromeSurface>
            <span id={sectionDescriptionId} className="sr-only">
                {sectionDescriptions ? `Sections: ${sectionDescriptions}` : 'No sections.'}
            </span>
        </>
    );
};

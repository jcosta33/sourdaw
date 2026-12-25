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

import { useThemeRevision } from '#/components/useThemeRevision';
import { useStore } from '#/infra/store/useStore';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { formatMusicalPosition, getBarNumberAtBeat, getLastBarNumberBeforeBeat } from '#/modules/Transport/useCases';
import {
    normalizeTimelineMinimapHeight,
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
import { setTimelineMinimapAutoScroll } from '../../useCases/setTimelineMinimapAutoScroll';
import { setTimelineMinimapScrollX } from '../../useCases/setTimelineMinimapScrollX';

import { TimelineChromeSurface } from './TimelineChromeSurface';
import { getTimelineVisibleBeats, getTimelineVisibleSpanPx } from './timelineVisibleSpan';

const MIN_PROJECT_BEATS = 64;
const VIEWPORT_MIN_WIDTH = 6;
/** Clips are quiet on the minimap, so the view frame and section names read over them. */
const MINIMAP_CLIP_ALPHA = 0.55;

type TimelineMinimapProps = {
    height?: number;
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

/** The span the minimap draws: the project's last clip or section end plus headroom. */
function getMinimapTotalBeats(tracks: TrackStoreState['tracks'], sections: ArrangementSection[]): number {
    let maxEndBeat = 0;
    for (const track of tracks) {
        for (const clip of track.clips) {
            if (clip.endBeat > maxEndBeat) {
                maxEndBeat = clip.endBeat;
            }
        }
    }
    for (const section of sections) {
        if (section.endBeat > maxEndBeat) {
            maxEndBeat = section.endBeat;
        }
    }
    return Math.max(MIN_PROJECT_BEATS, maxEndBeat * 1.1);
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

export const TimelineMinimap = ({ height = TIMELINE_MINIMAP_DEFAULT_HEIGHT }: TimelineMinimapProps): ReactElement => {
    const sectionDescriptionId = useId();
    const activeHeight = normalizeTimelineMinimapHeight(height);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const isDraggingRef = useRef(false);
    const dragOffsetRef = useRef(0);
    // Holds the teardown for the in-flight drag's global listeners so an unmount
    // mid-drag can detach them; null when no drag is active.
    const dragCleanupRef = useRef<(() => void) | null>(null);
    /** Lifted colours survive scroll redraws and are dropped when the tracks or sections change. */
    const signalColorsRef = useRef<SignalColorCache | null>(null);
    const [canvasMetrics, setCanvasMetrics] = useState<CanvasMetrics>({ width: 0, dpr: 1 });
    const themeRevision = useThemeRevision();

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
    const sliderMaxBeats = Math.round(getMinimapTotalBeats(tracks, sections));
    const readoutPixelsPerBeat = pixelsPerBeat > 0 && Number.isFinite(pixelsPerBeat) ? pixelsPerBeat : 12;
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

        let signalColors = signalColorsRef.current;
        if (!signalColors || signalColors.tracks !== tracks || signalColors.sections !== sections) {
            signalColors = { tracks, sections, lift: createSignalColorLifter() };
            signalColorsRef.current = signalColors;
        }

        const trackCount = tracks.length;

        const totalBeats = getMinimapTotalBeats(tracks, sections);
        const beatsToPixels = canvasWidth / totalBeats;
        // Two pixels more than the 11px names, so accents on capitals are not cut.
        const sectionLabelHeight = sections.length > 0 && activeHeight >= 22 ? 13 : 0;
        const contentTop = 1 + sectionLabelHeight;
        const drawableHeight = Math.max(1, activeHeight - contentTop - 1);
        const laneStep = trackCount > 0 ? drawableHeight / trackCount : drawableHeight;

        ctx.fillStyle = resolveToken('--color-bg-well', UNSTYLED_TOKEN_COLOR);
        ctx.fillRect(0, 0, canvasWidth, activeHeight);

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

        const safePixelsPerBeat = pixelsPerBeat > 0 && Number.isFinite(pixelsPerBeat) ? pixelsPerBeat : 12;
        const viewportStartPx = (scrollX / safePixelsPerBeat) * beatsToPixels;
        const visibleBeats = getTimelineVisibleBeats(timelineViewportWidth, safePixelsPerBeat);
        const viewportWidthPx = Math.max(VIEWPORT_MIN_WIDTH, visibleBeats * beatsToPixels);
        const boundedViewportStart = Math.max(0, Math.min(canvasWidth, viewportStartPx));
        const boundedViewportWidth = Math.max(0, Math.min(viewportWidthPx, canvasWidth - boundedViewportStart));

        // The visible range: a barely-there wash inside a fine neutral edge.
        const frameColor = resolveToken('--color-text-tertiary', UNSTYLED_TOKEN_COLOR);
        ctx.fillStyle = frameColor;
        ctx.globalAlpha = 0.04;
        ctx.fillRect(boundedViewportStart, 0, boundedViewportWidth, activeHeight);

        if (boundedViewportWidth > 1) {
            ctx.strokeStyle = frameColor;
            ctx.lineWidth = 1;
            ctx.globalAlpha = 0.5;
            ctx.strokeRect(boundedViewportStart + 0.5, 0.5, boundedViewportWidth - 1, activeHeight - 1);
        }
        ctx.globalAlpha = 1;
    }, [tracks, sections, pixelsPerBeat, scrollX, timelineViewportWidth, canvasMetrics, activeHeight, themeRevision]);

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

    const getMinimapMetrics = () => {
        const container = containerRef.current;
        if (!container) {
            return null;
        }
        const rect = container.getBoundingClientRect();
        const canvasWidth = rect.width;

        const totalBeats = getMinimapTotalBeats(tracks, sections);
        const beatsToPixels = canvasWidth / totalBeats;
        const visibleBeats = getTimelineVisibleBeats(timelineViewportWidth, pixelsPerBeat);
        const viewportWidthPx = Math.max(VIEWPORT_MIN_WIDTH, visibleBeats * beatsToPixels);
        const viewportStartPx = (scrollX / pixelsPerBeat) * beatsToPixels;

        return { canvasWidth, totalBeats, visibleBeats, beatsToPixels, viewportWidthPx, viewportStartPx };
    };

    const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();

        const metrics = getMinimapMetrics();
        if (!metrics) {
            return;
        }

        if (transportStore.value?.isPlaying) {
            setTimelineMinimapAutoScroll(false);
        }

        const rect = containerRef.current!.getBoundingClientRect();
        const clickX = event.clientX - rect.left;
        const { viewportStartPx, viewportWidthPx, beatsToPixels } = metrics;

        let dragOffsetInMinimapPx: number;

        if (clickX >= viewportStartPx && clickX <= viewportStartPx + viewportWidthPx) {
            // Click inside viewport — drag from current offset within it
            dragOffsetInMinimapPx = clickX - viewportStartPx;
        } else {
            // Click outside viewport — jump to center on that point
            const visibleBeats = metrics.visibleBeats;
            const clickedBeat = clickX / beatsToPixels;
            const targetBeat = Math.max(0, clickedBeat - visibleBeats / 2);
            const newScrollX = targetBeat * pixelsPerBeat;
            setTimelineMinimapScrollX(newScrollX);
            // After jump, the viewport starts at newScrollX in minimap coords
            dragOffsetInMinimapPx = clickX - (newScrollX / pixelsPerBeat) * beatsToPixels;
        }

        isDraggingRef.current = true;
        dragOffsetRef.current = dragOffsetInMinimapPx;

        const handleMouseMove = (moveEvent: globalThis.MouseEvent) => {
            if (!isDraggingRef.current) {
                return;
            }
            const container = containerRef.current;
            if (!container) {
                return;
            }
            const currentMetrics = getMinimapMetrics();
            if (!currentMetrics) {
                return;
            }
            // Re-read the rect each move so a remount/resize mid-drag computes
            // against current geometry rather than the rect captured on mousedown.
            const currentRect = container.getBoundingClientRect();
            const moveX = moveEvent.clientX - currentRect.left;
            const newViewportStartPx = moveX - dragOffsetRef.current;
            const targetScrollX = Math.max(0, (newViewportStartPx / currentMetrics.beatsToPixels) * pixelsPerBeat);
            setTimelineMinimapScrollX(targetScrollX);
        };

        const detachListeners = () => {
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
        };

        const handleMouseUp = () => {
            isDraggingRef.current = false;
            detachListeners();
            dragCleanupRef.current = null;
        };

        dragCleanupRef.current = detachListeners;
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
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
                targetScrollX = sliderMaxBeats * currentPixelsPerBeat;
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
                className="cursor-pointer"
                style={{ height: activeHeight }}
                onMouseDown={handleMouseDown}
                onKeyDown={handleKeyDown}
                tabIndex={0}
                aria-label="Timeline minimap — drag the viewport to scroll, click to jump, or use arrow keys"
                aria-describedby={sectionDescriptionId}
                data-testid="timeline-minimap"
                role="slider"
                aria-valuemin={0}
                aria-valuemax={sliderMaxBeats}
                aria-valuenow={sliderStartBeat}
                aria-valuetext={`Bars ${sliderStartBar} to ${sliderEndBar}`}
            >
                <canvas ref={canvasRef} className="absolute inset-0" style={{ width: '100%', height: activeHeight }} />
            </TimelineChromeSurface>
            <span id={sectionDescriptionId} className="sr-only">
                {sectionDescriptions ? `Sections: ${sectionDescriptions}` : 'No sections.'}
            </span>
        </>
    );
};

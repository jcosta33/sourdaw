import { type ReactElement, useRef, useLayoutEffect, useState, useId } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';
import { useStore } from '#/infra/store/useStore';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { formatMusicalPosition, getBarNumberAtBeat, getLastBarNumberBeforeBeat } from '#/modules/Transport/useCases';
import {
    getTimelineMinimapDisplayHeight,
    TIMELINE_MINIMAP_COMPACT_HEIGHT,
    TIMELINE_MINIMAP_DEFAULT_HEIGHT,
} from '#/utils/TimelineMinimap/timelineMinimapHeight';
import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { type ArrangementSection } from '../../models/Marker';
import { hasTimelineRow } from '../../models/TimelineRowKinds';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';
import { timelineViewStore, type TimelineViewState } from '../../stores/timelineViewStore';
import { trackStore, type TrackStoreState } from '../../stores/trackStore';

import { TimelineChromeSurface } from './TimelineChromeSurface';
import {
    createClipInk,
    createSignalColorLifter,
    drawShape,
    drawViewGround,
    drawViewLine,
    getViewFrameSpan,
} from './timelineOverviewDraw';
import { getTimelineOverviewX, getTrackOverviewScale } from './timelineOverviewGeometry';
import { TIMELINE_OVERVIEW_PAINT } from './timelineOverviewPaint';
import { type BusyTrackStep, getBusyTrackSteps } from './timelineOverviewShape';
import { getTimelineVisibleBeats } from './timelineVisibleSpan';
import { useTimelineOverviewControls } from './useTimelineOverviewControls';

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
    /** Lifted colours survive scroll redraws and are dropped when the tracks or sections change. */
    const signalColorsRef = useRef<SignalColorCache | null>(null);
    /** The compact shape is counted when the tracks change, never on a scroll. */
    const shapeRef = useRef<{ tracks: TrackStoreState['tracks']; steps: BusyTrackStep[] } | null>(null);
    const [canvasMetrics, setCanvasMetrics] = useState<CanvasMetrics>({ width: 0, dpr: 1 });
    const themeRevision = useThemeRevision();
    const fontRevision = useFontRevision();
    const [isPointerOver, setIsPointerOver] = useState(false);
    const { isDragging, stripHandlers } = useTimelineOverviewControls(containerRef);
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
    const { maxScrollX } = getTrackOverviewScale(tracks, {
        stripWidth: 0,
        viewportWidth: timelineViewportWidth,
        pixelsPerBeat: readoutPixelsPerBeat,
    });
    // The furthest beat the start of the view can reach; 0 while the whole song is in view.
    const sliderMaxBeats = Math.round(maxScrollX / readoutPixelsPerBeat);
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
        const scale = getTrackOverviewScale(tracks, {
            stripWidth: canvasWidth,
            viewportWidth: timelineViewportWidth,
            pixelsPerBeat: safePixelsPerBeat,
        });
        const frameSpan = getViewFrameSpan(scale, scrollX);

        ctx.fillStyle = resolveToken(TIMELINE_OVERVIEW_PAINT.ground, UNSTYLED_TOKEN_COLOR);
        ctx.fillRect(0, 0, canvasWidth, activeHeight);
        drawViewGround(ctx, frameSpan, activeHeight);

        if (isCompact) {
            let shape = shapeRef.current;
            if (!shape || shape.tracks !== tracks) {
                shape = { tracks, steps: getBusyTrackSteps(tracks) };
                shapeRef.current = shape;
            }
            drawShape(ctx, scale, shape.steps, activeHeight);
            drawViewLine(ctx, frameSpan, activeHeight, isFrameBright);
            return;
        }

        let signalColors = signalColorsRef.current;
        if (!signalColors || signalColors.tracks !== tracks || signalColors.sections !== sections) {
            signalColors = { tracks, sections, lift: createSignalColorLifter() };
            signalColorsRef.current = signalColors;
        }

        // A VCA holds no clips and has no row, so it takes no lane. The master keeps its own.
        const laneTracks = tracks.filter((track) => track.kind === 'master' || hasTimelineRow(track.kind));
        const trackCount = laneTracks.length;

        const beatsToPixels = getTimelineOverviewX(scale, 1);
        // Two pixels more than the 11px names, so accents on capitals are not cut.
        const sectionLabelHeight = sections.length > 0 ? 13 : 0;
        const contentTop = 1 + sectionLabelHeight;
        const drawableHeight = Math.max(1, activeHeight - contentTop - 1);
        const laneStep = trackCount > 0 ? drawableHeight / trackCount : drawableHeight;

        if (trackCount > 0) {
            ctx.globalAlpha = Number.parseFloat(resolveToken(TIMELINE_OVERVIEW_PAINT.clip.alpha, '0.8'));
            const clipInk = createClipInk();
            for (let index = 0; index < laneTracks.length; index++) {
                const track = laneTracks[index]!;
                const y = contentTop + index * laneStep;
                const availableHeight = Math.max(1, activeHeight - 1 - y);
                const clipHeight = Math.min(Math.max(1, laneStep - 1), availableHeight);

                for (const clip of track.clips) {
                    const x = clip.startBeat * beatsToPixels;
                    const w = Math.max(1, (clip.endBeat - clip.startBeat) * beatsToPixels);
                    ctx.fillStyle = clipInk(signalColors.lift(clip.color || track.color || 'oklch(0.40 0.08 250)'));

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
        ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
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

        drawViewLine(ctx, frameSpan, activeHeight, isFrameBright);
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
        fontRevision,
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

    return (
        <>
            <TimelineChromeSurface
                tone="subtle"
                ref={containerRef}
                // No bottom border: it would cut the view frame's lower edge.
                // No touch panning: a finger or pen drags the view as a mouse does.
                className="group cursor-pointer touch-none border-b-0 outline-none"
                style={{ height: activeHeight }}
                {...stripHandlers}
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
                    className="pointer-events-none absolute inset-0 hidden ring-1 ring-inset ring-ring group-focus-visible:block daw-forced-focus"
                />
            </TimelineChromeSurface>
            <span id={sectionDescriptionId} className="sr-only">
                {sectionDescriptions ? `Sections: ${sectionDescriptions}` : 'No sections.'}
            </span>
        </>
    );
};

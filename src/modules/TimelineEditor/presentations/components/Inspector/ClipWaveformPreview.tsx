import { type CSSProperties, type PointerEvent, type ReactElement, useId, useRef } from 'react';

const PREVIEW_WIDTH = 228;
const PREVIEW_HEIGHT = 84;
const MID_Y = PREVIEW_HEIGHT / 2;
const WAVE_AMPLITUDE = 30;
const FADE_TOP_Y = 8;
const FADE_GRIP_SIZE = 6;
const TRIM_GRIP_WIDTH = 3;
const TRIM_GRIP_HEIGHT = 18;
const STEP_BEATS = 0.25;
const DRAG_THRESHOLD_PX = 3;

type HandleKind = 'fadeIn' | 'fadeOut' | 'trimStart' | 'trimEnd';

type ClipWaveformPreviewProps = {
    peaks: readonly number[] | null;
    clipColor: string;
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
    trimStartOffsetBeats?: number;
    sourceTotalBeats?: number;
    trimStartMin: number;
    trimStartMax: number;
    trimEndMin: number;
    trimEndMax: number;
    ariaLabel: string;
    onFadeInPreview?: (fadeInBeats: number) => void;
    onFadeInCommit?: (fadeInBeats: number) => void;
    onFadeOutPreview?: (fadeOutBeats: number) => void;
    onFadeOutCommit?: (fadeOutBeats: number) => void;
    onTrimStartPreview?: (startBeat: number) => void;
    onTrimStartCommit?: (startBeat: number) => void;
    onTrimEndPreview?: (endBeat: number) => void;
    onTrimEndCommit?: (endBeat: number) => void;
    onPreviewCancel?: () => void;
};

type WaveformGeometry = {
    duration: number;
    trimStartX: number;
    trimEndX: number;
    activeWidth: number;
    pxPerBeat: number;
    fadeInPx: number;
    fadeOutPx: number;
};

function clipWaveStyle(clipColor: string): CSSProperties & { '--clip-wave-color': string } {
    return { '--clip-wave-color': clipColor || 'var(--color-accent-lavender)' };
}

function snapAndClamp(raw: number, min: number, max: number): number {
    const steps = Math.round((raw - min) / STEP_BEATS);
    const snapped = Number((min + steps * STEP_BEATS).toPrecision(12));
    return Math.max(min, Math.min(max, snapped));
}

function computeGeometry({
    startBeat,
    endBeat,
    fadeInBeats,
    fadeOutBeats,
    trimStartOffsetBeats,
    sourceTotalBeats,
}: {
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
    trimStartOffsetBeats: number;
    sourceTotalBeats?: number;
}): WaveformGeometry {
    const duration = Math.max(0, endBeat - startBeat);
    const totalBeats = Math.max(duration, trimStartOffsetBeats + duration, sourceTotalBeats ?? 0);
    let trimStartX = 0;
    let trimEndX = PREVIEW_WIDTH;
    if (totalBeats > 0) {
        trimStartX = (trimStartOffsetBeats / totalBeats) * PREVIEW_WIDTH;
        trimEndX = ((trimStartOffsetBeats + duration) / totalBeats) * PREVIEW_WIDTH;
    }
    const activeWidth = Math.max(1, trimEndX - trimStartX);
    const pxPerBeat = duration > 0 ? activeWidth / duration : 1;
    const fadeInPx = Math.min(activeWidth / 2, Math.max(0, fadeInBeats) * pxPerBeat);
    const fadeOutPx = Math.min(activeWidth / 2, Math.max(0, fadeOutBeats) * pxPerBeat);
    return { duration, trimStartX, trimEndX, activeWidth, pxPerBeat, fadeInPx, fadeOutPx };
}

function fadeGainAt({
    x,
    trimStartX,
    trimEndX,
    fadeInPx,
    fadeOutPx,
}: {
    x: number;
    trimStartX: number;
    trimEndX: number;
    fadeInPx: number;
    fadeOutPx: number;
}): number {
    if (x < trimStartX || x > trimEndX) {
        return 1;
    }
    const inGain = fadeInPx > 0 ? Math.min(1, (x - trimStartX) / fadeInPx) : 1;
    const outGain = fadeOutPx > 0 ? Math.min(1, (trimEndX - x) / fadeOutPx) : 1;
    return Math.min(inGain, outGain);
}

function buildWaveformPath({
    peaks,
    geometry,
    attenuate,
}: {
    peaks: readonly number[];
    geometry: WaveformGeometry;
    attenuate: boolean;
}): string {
    if (peaks.length === 0) {
        return '';
    }
    const upper: string[] = [];
    const lower: string[] = [];
    for (let x = 0; x <= PREVIEW_WIDTH; x += 2) {
        const index = Math.min(peaks.length - 1, Math.floor((x / PREVIEW_WIDTH) * peaks.length));
        const rawPeak = Math.max(0, Math.min(1, peaks[index] ?? 0));
        const gain = attenuate ? fadeGainAt({ x, ...geometry }) : 1;
        const amp = Math.max(0.35, rawPeak * gain * WAVE_AMPLITUDE);
        upper.push(`${x} ${(MID_Y - amp).toFixed(1)}`);
        lower.push(`${x} ${(MID_Y + amp).toFixed(1)}`);
    }
    return `M${upper.join('L')}L${lower.reverse().join('L')}Z`;
}

type HandleDragState = {
    kind: HandleKind;
    pointerId: number;
    startX: number;
    startValue: number;
    pxPerBeat: number;
    svgScale: number;
    hasDragged: boolean;
    lastValue: number;
};

function releaseSvgCapture(svg: SVGSVGElement | null, pointerId: number): void {
    try {
        svg?.releasePointerCapture?.(pointerId);
    } catch (error) {
        void error;
    }
}

function computeHandleTarget({
    kind,
    startValue,
    deltaBeats,
    props,
    duration,
}: {
    kind: HandleKind;
    startValue: number;
    deltaBeats: number;
    props: ClipWaveformPreviewProps;
    duration: number;
}): number {
    if (kind === 'fadeIn') {
        return snapAndClamp(startValue + deltaBeats, 0, duration / 2);
    }
    if (kind === 'fadeOut') {
        return snapAndClamp(startValue - deltaBeats, 0, duration / 2);
    }
    if (kind === 'trimStart') {
        return snapAndClamp(startValue + deltaBeats, props.trimStartMin, props.trimStartMax);
    }
    return snapAndClamp(startValue + deltaBeats, props.trimEndMin, props.trimEndMax);
}

function emitHandlePreview(kind: HandleKind, value: number, props: ClipWaveformPreviewProps): void {
    if (kind === 'fadeIn') {
        props.onFadeInPreview?.(value);
        return;
    }
    if (kind === 'fadeOut') {
        props.onFadeOutPreview?.(value);
        return;
    }
    if (kind === 'trimStart') {
        props.onTrimStartPreview?.(value);
        return;
    }
    props.onTrimEndPreview?.(value);
}

function emitHandleCommit(kind: HandleKind, value: number, props: ClipWaveformPreviewProps): void {
    if (kind === 'fadeIn') {
        props.onFadeInCommit?.(value);
        return;
    }
    if (kind === 'fadeOut') {
        props.onFadeOutCommit?.(value);
        return;
    }
    if (kind === 'trimStart') {
        props.onTrimStartCommit?.(value);
        return;
    }
    props.onTrimEndCommit?.(value);
}

function useWaveformHandleDrag(props: ClipWaveformPreviewProps, geometry: WaveformGeometry) {
    const svgRef = useRef<SVGSVGElement>(null);
    const dragRef = useRef<HandleDragState | null>(null);

    const startValueFor = (kind: HandleKind): number => {
        if (kind === 'fadeIn') {
            return props.fadeInBeats;
        }
        if (kind === 'fadeOut') {
            return props.fadeOutBeats;
        }
        if (kind === 'trimStart') {
            return props.startBeat;
        }
        return props.endBeat;
    };

    const beginDrag = (kind: HandleKind, event: PointerEvent<SVGGElement>): void => {
        if (event.button !== 0 || dragRef.current !== null) {
            return;
        }
        event.stopPropagation();
        const rectWidth = svgRef.current?.getBoundingClientRect().width ?? 0;
        const svgScale = rectWidth > 0 ? PREVIEW_WIDTH / rectWidth : 1;
        const startValue = startValueFor(kind);
        dragRef.current = {
            kind,
            pointerId: event.pointerId,
            startX: event.clientX,
            startValue,
            pxPerBeat: geometry.pxPerBeat,
            svgScale,
            hasDragged: false,
            lastValue: startValue,
        };
        svgRef.current?.setPointerCapture?.(event.pointerId);
    };

    const onPointerMove = (event: PointerEvent<SVGSVGElement>): void => {
        const drag = dragRef.current;
        if (drag === null || event.pointerId !== drag.pointerId) {
            return;
        }
        const deltaScreenX = event.clientX - drag.startX;
        if (!drag.hasDragged && Math.abs(deltaScreenX) < DRAG_THRESHOLD_PX) {
            return;
        }
        drag.hasDragged = true;
        const deltaBeats = (deltaScreenX * drag.svgScale) / drag.pxPerBeat;
        const next = computeHandleTarget({
            kind: drag.kind,
            startValue: drag.startValue,
            deltaBeats,
            props,
            duration: geometry.duration,
        });
        if (next !== drag.lastValue) {
            drag.lastValue = next;
            emitHandlePreview(drag.kind, next, props);
        }
    };

    const finishDrag = (event: PointerEvent<SVGSVGElement>, outcome: 'commit' | 'cancel'): void => {
        const drag = dragRef.current;
        if (drag === null || event.pointerId !== drag.pointerId) {
            return;
        }
        dragRef.current = null;
        releaseSvgCapture(svgRef.current, event.pointerId);
        if (!drag.hasDragged) {
            return;
        }
        if (outcome === 'cancel' || drag.lastValue === drag.startValue) {
            props.onPreviewCancel?.();
            return;
        }
        emitHandleCommit(drag.kind, drag.lastValue, props);
    };

    return {
        svgRef,
        beginDrag,
        svgHandlers: {
            onPointerMove,
            onPointerUp: (event: PointerEvent<SVGSVGElement>) => finishDrag(event, 'commit'),
            onPointerCancel: (event: PointerEvent<SVGSVGElement>) => finishDrag(event, 'cancel'),
            onLostPointerCapture: (event: PointerEvent<SVGSVGElement>) => finishDrag(event, 'cancel'),
        },
    };
}

function WaveformHandles({
    geometry,
    beginDrag,
}: {
    geometry: WaveformGeometry;
    beginDrag: (kind: HandleKind, event: PointerEvent<SVGGElement>) => void;
}): ReactElement {
    const { trimStartX, trimEndX, fadeInPx, fadeOutPx } = geometry;
    const fadeInX = trimStartX + fadeInPx;
    const fadeOutX = trimEndX - fadeOutPx;
    const startGripX = Math.max(0, Math.min(PREVIEW_WIDTH - TRIM_GRIP_WIDTH, trimStartX - TRIM_GRIP_WIDTH / 2));
    const endGripX = Math.max(0, Math.min(PREVIEW_WIDTH - TRIM_GRIP_WIDTH, trimEndX - TRIM_GRIP_WIDTH / 2));

    return (
        <>
            <path
                d={`M${trimStartX} ${MID_Y}L${fadeInX} ${FADE_TOP_Y}M${fadeOutX} ${FADE_TOP_Y}L${trimEndX} ${MID_Y}`}
                stroke="var(--color-text-primary)"
                strokeWidth="1"
                fill="none"
            />
            <g data-handle="fadeIn" className="cursor-ew-resize" onPointerDown={(event) => beginDrag('fadeIn', event)}>
                <rect x={fadeInX - 8} y={0} width={16} height={16} fill="transparent" />
                <rect
                    x={fadeInX - FADE_GRIP_SIZE / 2}
                    y={FADE_TOP_Y - FADE_GRIP_SIZE / 2}
                    width={FADE_GRIP_SIZE}
                    height={FADE_GRIP_SIZE}
                    fill="var(--color-text-primary)"
                />
            </g>
            <g
                data-handle="fadeOut"
                className="cursor-ew-resize"
                onPointerDown={(event) => beginDrag('fadeOut', event)}
            >
                <rect x={fadeOutX - 8} y={0} width={16} height={16} fill="transparent" />
                <rect
                    x={fadeOutX - FADE_GRIP_SIZE / 2}
                    y={FADE_TOP_Y - FADE_GRIP_SIZE / 2}
                    width={FADE_GRIP_SIZE}
                    height={FADE_GRIP_SIZE}
                    fill="var(--color-text-primary)"
                />
            </g>
            <g
                data-handle="trimStart"
                className="cursor-ew-resize"
                onPointerDown={(event) => beginDrag('trimStart', event)}
            >
                <rect x={Math.max(0, trimStartX - 6)} y={0} width={12} height={PREVIEW_HEIGHT} fill="transparent" />
                <line x1={trimStartX} y1={0} x2={trimStartX} y2={PREVIEW_HEIGHT} stroke="var(--color-text-secondary)" />
                <rect
                    x={startGripX}
                    y={MID_Y - TRIM_GRIP_HEIGHT / 2}
                    width={TRIM_GRIP_WIDTH}
                    height={TRIM_GRIP_HEIGHT}
                    fill="var(--color-text-secondary)"
                />
            </g>
            <g
                data-handle="trimEnd"
                className="cursor-ew-resize"
                onPointerDown={(event) => beginDrag('trimEnd', event)}
            >
                <rect
                    x={Math.min(PREVIEW_WIDTH - 12, Math.max(0, trimEndX - 6))}
                    y={0}
                    width={12}
                    height={PREVIEW_HEIGHT}
                    fill="transparent"
                />
                <line x1={trimEndX} y1={0} x2={trimEndX} y2={PREVIEW_HEIGHT} stroke="var(--color-text-secondary)" />
                <rect
                    x={endGripX}
                    y={MID_Y - TRIM_GRIP_HEIGHT / 2}
                    width={TRIM_GRIP_WIDTH}
                    height={TRIM_GRIP_HEIGHT}
                    fill="var(--color-text-secondary)"
                />
            </g>
        </>
    );
}

function buildWaveformPaths(
    peaks: readonly number[] | null,
    geometry: WaveformGeometry
): { allPath: string; activePath: string } | null {
    if (peaks === null || peaks.length === 0) {
        return null;
    }
    return {
        allPath: buildWaveformPath({ peaks, geometry, attenuate: false }),
        activePath: buildWaveformPath({ peaks, geometry, attenuate: true }),
    };
}

export const ClipWaveformPreview = (props: ClipWaveformPreviewProps): ReactElement => {
    const clipPathId = useId();
    const geometry = computeGeometry({
        startBeat: props.startBeat,
        endBeat: props.endBeat,
        fadeInBeats: props.fadeInBeats,
        fadeOutBeats: props.fadeOutBeats,
        trimStartOffsetBeats: props.trimStartOffsetBeats ?? 0,
        sourceTotalBeats: props.sourceTotalBeats,
    });
    const drag = useWaveformHandleDrag(props, geometry);
    const paths = buildWaveformPaths(props.peaks, geometry);

    return (
        <div
            className="relative h-[84px] w-full overflow-hidden rounded-sm daw-recess bg-screen select-none"
            style={clipWaveStyle(props.clipColor)}
        >
            <svg
                ref={drag.svgRef}
                viewBox={`0 0 ${PREVIEW_WIDTH} ${PREVIEW_HEIGHT}`}
                className="block h-full w-full"
                role="img"
                aria-label={props.ariaLabel}
                {...drag.svgHandlers}
            >
                <defs>
                    <clipPath id={clipPathId}>
                        <rect
                            x={geometry.trimStartX}
                            y={0}
                            width={Math.max(0, geometry.trimEndX - geometry.trimStartX)}
                            height={PREVIEW_HEIGHT}
                        />
                    </clipPath>
                </defs>
                {paths ? <path d={paths.allPath} fill="var(--color-screen-label)" opacity="0.35" /> : null}
                <rect
                    x={geometry.trimStartX}
                    y={0}
                    width={Math.max(0, geometry.trimEndX - geometry.trimStartX)}
                    height={PREVIEW_HEIGHT}
                    fill="color-mix(in oklab, var(--clip-wave-color) 20%, var(--color-screen))"
                />
                {paths ? (
                    <path
                        d={paths.activePath}
                        clipPath={`url(#${clipPathId})`}
                        fill="color-mix(in oklab, var(--clip-wave-color) 62%, var(--color-text-primary))"
                    />
                ) : null}
                <WaveformHandles geometry={geometry} beginDrag={drag.beginDrag} />
            </svg>
        </div>
    );
};

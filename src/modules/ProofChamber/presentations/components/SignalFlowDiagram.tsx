import { type ReactElement, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type ProofChamberEngineState } from '../../models/ProofChamberState';

import { simulateSignalFlowResponse } from './signalFlowDsp';
import {
    SIGNAL_FLOW_FULL_WIDTH,
    SIGNAL_FLOW_HEIGHT,
    type SignalFlowDot,
    type SignalFlowGradient,
    type SignalFlowLabel,
    type SignalFlowPath,
    type SignalFlowScene,
    computeSignalFlowScene,
    paintSignalFlowCanvas,
} from './signalFlowGeometry';

type SignalFlowDiagramProps = {
    params: ProofChamberEngineState;
    isActive?: boolean;
};

function useScreenWidth(): [RefObject<HTMLDivElement | null>, number] {
    const ref = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(SIGNAL_FLOW_FULL_WIDTH);
    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        const screen = element;
        function measure(): void {
            setWidth(screen.clientWidth || SIGNAL_FLOW_FULL_WIDTH);
        }
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return [ref, width];
}

function useSignalFlowCanvas({
    canvasRef,
    params,
    scene,
    isActive,
}: {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    params: ProofChamberEngineState;
    scene: SignalFlowScene;
    isActive: boolean;
}): void {
    const simCacheRef = useRef<{ key: string; response: [Float32Array, Float32Array] } | null>(null);

    useEffect(() => {
        if (!isActive || !canvasRef.current) {
            return undefined;
        }
        const canvas = canvasRef.current;
        const simKey = JSON.stringify([params, scene.windowMs]);
        let cached = simCacheRef.current;
        if (!cached || cached.key !== simKey) {
            cached = { key: simKey, response: simulateSignalFlowResponse(params, scene.windowMs) };
            simCacheRef.current = cached;
        }
        const activeResponse = cached.response;
        function paint(): void {
            const ctx = canvas.getContext('2d');
            if (ctx) {
                paintSignalFlowCanvas(ctx, params, scene, activeResponse);
            }
        }
        paint();
        const observer = new MutationObserver(() => {
            queueMicrotask(paint);
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
        return () => observer.disconnect();
    }, [canvasRef, isActive, params, scene]);
}

function renderGradient(grad: SignalFlowGradient, idPrefix: string): ReactElement {
    return (
        <linearGradient
            key={grad.id}
            id={`${idPrefix}-${grad.id}`}
            gradientUnits={grad.gradientUnits}
            x1={grad.x1}
            y1={grad.y1}
            x2={grad.x2}
            y2={grad.y2}
        >
            {grad.stops.map((stop) => (
                <stop key={`${grad.id}-${stop.offset}`} offset={stop.offset} stopColor={stop.color} />
            ))}
        </linearGradient>
    );
}

function renderPath(path: SignalFlowPath, idPrefix: string): ReactElement {
    let fill = path.fill;
    if (path.fill.startsWith('url(#')) {
        fill = path.fill.replaceAll('url(#', `url(#${idPrefix}-`);
    }
    return (
        <path
            key={`${path.d}-${path.fill}-${path.stroke}-${path.strokeWidth ?? 0}`}
            d={path.d}
            fill={fill}
            stroke={path.stroke}
            strokeWidth={path.strokeWidth}
            strokeDasharray={path.strokeDasharray}
            opacity={path.opacity}
        >
            {path.title ? <title>{path.title}</title> : null}
        </path>
    );
}

function renderDot(dot: SignalFlowDot): ReactElement {
    return (
        <circle
            key={`${dot.cx}-${dot.cy}-${dot.title ?? ''}`}
            cx={dot.cx}
            cy={dot.cy}
            r={dot.r}
            fill={dot.fill}
            opacity={dot.opacity}
        >
            {dot.title ? <title>{dot.title}</title> : null}
        </circle>
    );
}

function renderLabel(label: SignalFlowLabel): ReactElement {
    let className: string | undefined;
    if (label.halo) {
        className = 'stroke-card-floor forced-colors:stroke-[Canvas]';
    }
    return (
        <text
            key={`${label.x}-${label.y}-${label.text}`}
            x={label.x}
            y={label.y}
            textAnchor={label.anchor}
            opacity={label.opacity}
            className={className}
            strokeWidth={label.halo ? 6 : undefined}
            paintOrder={label.halo ? 'stroke' : undefined}
        >
            {label.text}
            {label.title ? <title>{label.title}</title> : null}
        </text>
    );
}

function SignalFlowBody({ scene, idPrefix }: { scene: SignalFlowScene; idPrefix: string }): ReactElement {
    const elements = (
        <>
            {scene.underPaths.map((path) => renderPath(path, idPrefix))}
            {scene.bandPaths.map((path) => renderPath(path, idPrefix))}
            {scene.overPaths.map((path) => renderPath(path, idPrefix))}
            {scene.dots.map(renderDot)}
        </>
    );
    if (scene.clipRect) {
        return <g clipPath={`url(#${idPrefix}-plot)`}>{elements}</g>;
    }
    return elements;
}

export const SignalFlowDiagram = ({ params, isActive = true }: SignalFlowDiagramProps): ReactElement => {
    const [screenRef, width] = useScreenWidth();
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const idPrefix = useId().replaceAll(':', '');
    const scene = computeSignalFlowScene(params, width);

    useSignalFlowCanvas({ canvasRef, params, scene, isActive });

    return (
        <div
            ref={screenRef}
            className={cn(
                'daw-screen relative mt-3 h-[407px] min-w-0 overflow-hidden rounded-[4px] [--color-screen:var(--color-card-floor)]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <canvas
                ref={canvasRef}
                width={width * 2}
                height={SIGNAL_FLOW_HEIGHT * 2}
                className="pointer-events-none absolute top-0 left-0 block h-full w-full"
            />
            <svg
                role="img"
                aria-label={scene.ariaLabel}
                width={scene.width}
                height={scene.height}
                viewBox={`0 0 ${scene.width} ${scene.height}`}
                className="absolute top-0 left-0 block fill-text-tertiary forced-colors:fill-[CanvasText] text-[11px] font-medium tabular-nums"
            >
                <defs>
                    {scene.clipRect ? (
                        <clipPath id={`${idPrefix}-plot`}>
                            <rect
                                x={scene.clipRect.x}
                                y={scene.clipRect.y}
                                width={scene.clipRect.width}
                                height={scene.clipRect.height}
                            />
                        </clipPath>
                    ) : null}
                    {scene.gradients.map((grad) => renderGradient(grad, idPrefix))}
                </defs>
                {scene.gridPaths.map((d) => (
                    <path key={d} d={d} className="stroke-text-primary/6 forced-colors:stroke-[CanvasText]" />
                ))}
                {scene.ticks.map((tick) => (
                    <text key={`${tick.x}-${tick.text}`} x={tick.x} y={395} textAnchor="middle">
                        {tick.text}
                    </text>
                ))}
                <path d={scene.railPath} className="stroke-text-primary/17 forced-colors:stroke-[CanvasText]" />
                {scene.sideLabels.map(renderLabel)}
                <SignalFlowBody scene={scene} idPrefix={idPrefix} />
                {scene.labels.map(renderLabel)}
            </svg>
        </div>
    );
};

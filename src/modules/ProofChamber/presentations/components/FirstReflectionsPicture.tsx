import { type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    FIRST_REFLECTIONS_FULL_WIDTH,
    computeFirstReflectionsScene,
    type FirstReflectionsInput,
} from './firstReflectionsGeometry';

const TAIL_FILL = 'color-mix(in oklab, var(--color-part-orange) 26%, var(--color-card-floor))';

type FirstReflectionsPictureProps = Omit<FirstReflectionsInput, 'width'>;

function useScreenWidth(): [RefObject<HTMLDivElement | null>, number] {
    const ref = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(FIRST_REFLECTIONS_FULL_WIDTH);
    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        const screen = element;
        function measure(): void {
            setWidth(screen.clientWidth || FIRST_REFLECTIONS_FULL_WIDTH);
        }
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return [ref, width];
}

export const FirstReflectionsPicture = (props: FirstReflectionsPictureProps): ReactElement => {
    const [screenRef, width] = useScreenWidth();
    const scene = computeFirstReflectionsScene({ ...props, width });

    return (
        <div
            ref={screenRef}
            className={cn(
                'daw-screen relative mt-2.5 h-[113px] min-w-0 overflow-hidden rounded-[4px] [--color-screen:var(--color-card-floor)]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <svg
                role="img"
                aria-label={scene.ariaLabel}
                width={scene.width}
                height={scene.height}
                viewBox={`0 0 ${scene.width} ${scene.height}`}
                className="pointer-events-none absolute top-0 left-0 block fill-text-tertiary forced-colors:fill-[CanvasText] text-[11px] font-medium tabular-nums"
            >
                <path
                    d={`M${scene.left} ${scene.baselineY + 0.5}H${scene.right}`}
                    className="stroke-text-primary/6 forced-colors:stroke-[CanvasText]"
                />
                <path d={scene.tailAreaPath} style={{ fill: TAIL_FILL }} className="forced-colors:hidden" />
                <path
                    d={scene.tailTopPath}
                    fill="none"
                    className="stroke-part-orange forced-colors:stroke-[CanvasText]"
                />
                {scene.reflections.map((stem) => (
                    <path
                        key={stem.id}
                        d={`M${stem.x.toFixed(1)} ${scene.baselineY}V${stem.topY.toFixed(1)}`}
                        strokeWidth={1.6}
                        className="stroke-part-steel forced-colors:stroke-[CanvasText]"
                    />
                ))}
                <path
                    d={`M${scene.dryX.toFixed(1)} ${scene.baselineY}V${scene.dryTopY.toFixed(1)}`}
                    strokeWidth={1.6}
                    className="stroke-text-primary forced-colors:stroke-[CanvasText]"
                />
                {scene.showDryLabel ? (
                    <text x={scene.dryLabelX} y={scene.dryLabelY}>
                        Dry
                    </text>
                ) : null}
                {scene.ticks.map((tick) => (
                    <text key={tick.ms} x={tick.x} y={105} textAnchor={tick.anchor}>
                        {tick.label}
                    </text>
                ))}
            </svg>
        </div>
    );
};

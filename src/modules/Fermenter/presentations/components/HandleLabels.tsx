/**
 * The names beside a picture's handles. The layer covers the plot and measures itself, because where a name has
 * room depends on how far apart the dots are in pixels.
 */
import { type ReactElement, useEffect, useRef, useState } from 'react';

import { handlePlace, PLOT_FOOT, PLOT_TOP, type PictureHandle } from '../renderers/drawEffectPicture';

import { placeHandleLabels } from './placeHandleLabels';

export const HandleLabels = ({ handles }: { handles: readonly PictureHandle[] }): ReactElement => {
    const layerRef = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });

    useEffect(() => {
        const layer = layerRef.current;
        if (!layer) {
            return undefined;
        }
        const measure = (): void => setSize({ width: layer.clientWidth, height: layer.clientHeight });
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(layer);
        return () => observer.disconnect();
    }, []);

    const measured = size.width > 0 && size.height > 0;
    const plot = { top: 0, bottom: size.height };
    let places: ReturnType<typeof placeHandleLabels> = [];
    if (measured) {
        places = placeHandleLabels(
            handles.map((handle) => handlePlace(handle, size.width, plot)),
            size
        );
    }

    return (
        <div
            ref={layerRef}
            className="pointer-events-none absolute inset-x-0"
            style={{ top: PLOT_TOP, bottom: PLOT_FOOT }}
        >
            {places.map(({ left, top, width }, index) => (
                <span
                    key={handles[index]?.name}
                    className="absolute text-center text-[11px] leading-[14px] whitespace-nowrap text-screen-label"
                    style={{ left, top, width }}
                >
                    {handles[index]?.name}
                </span>
            ))}
        </div>
    );
};

/**
 * The names by a picture's handles. The layer covers the plot and measures itself, because where a name has
 * room depends on how far apart the dots are, and where the lines run, in pixels.
 */
import { type ReactElement, useEffect, useRef, useState } from 'react';

import {
    handlePlace,
    PLOT_FOOT,
    PLOT_TOP,
    type EffectPictureShapes,
    type PictureHandle,
} from '../renderers/drawEffectPicture';

import { placeHandleLabels } from './placeHandleLabels';

/**
 * The display's own ground, 2px round the text, hiding the line behind a name that found no clear place. The
 * negative margin leaves the text where it stands without it.
 */
const PATCH_CLASS_NAME = 'inline-block -my-0.5 bg-screen p-0.5 align-top forced-colors:bg-[Canvas]';

type HandleLabelsProps = {
    handles: readonly PictureHandle[];
    /** The picture's lines, which the names stand clear of. */
    lines: EffectPictureShapes['lines'];
};

export const HandleLabels = ({ handles, lines }: HandleLabelsProps): ReactElement => {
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
            size,
            // The layer covers the plot, so a share of the picture is a share of the layer, counted from its foot.
            lines.map(({ points }) => points.map(({ x, y }) => ({ x: x * size.width, y: (1 - y) * size.height })))
        );
    }

    return (
        <div
            ref={layerRef}
            className="pointer-events-none absolute inset-x-0"
            style={{ top: PLOT_TOP, bottom: PLOT_FOOT }}
        >
            {places.map(({ left, top, width, onLine }, index) => (
                <span
                    key={handles[index]?.name}
                    className="absolute text-center text-[11px] leading-[14px] whitespace-nowrap text-screen-label"
                    style={{ left, top, width }}
                >
                    {onLine ? <span className={PATCH_CLASS_NAME}>{handles[index]?.name}</span> : handles[index]?.name}
                </span>
            ))}
        </div>
    );
};

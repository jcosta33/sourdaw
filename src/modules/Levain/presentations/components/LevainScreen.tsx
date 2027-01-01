import { type ReactElement, type ReactNode, useState, useSyncExternalStore } from 'react';

/** The width a screen is drawn to until it has been measured. */
const UNMEASURED_WIDTH = 732;
export const LEVAIN_SCREEN_HEIGHT = 174;

/**
 * A wide, low screen of the Playing tab: one labelled picture, drawn one unit to a pixel at the width it has, so
 * its text never shrinks.
 */
export function LevainScreen({
    label,
    children,
}: {
    label: string;
    children: (width: number) => ReactNode;
}): ReactElement {
    const [element, setElement] = useState<HTMLElement | null>(null);
    const measured = useSyncExternalStore(
        (notify) => {
            if (!element) {
                return () => {};
            }
            const observer = new ResizeObserver(notify);
            observer.observe(element);
            return () => observer.disconnect();
        },
        () => element?.clientWidth ?? 0
    );
    const width = measured || UNMEASURED_WIDTH;

    return (
        <div
            ref={setElement}
            className="daw-screen h-[174px] w-full min-w-0 overflow-hidden rounded-[3px] forced-colors:border forced-colors:border-[CanvasText]"
        >
            <svg
                aria-label={label}
                className="block"
                height={LEVAIN_SCREEN_HEIGHT}
                role="img"
                viewBox={`0 0 ${width} ${LEVAIN_SCREEN_HEIGHT}`}
                width={width}
            >
                {children(width)}
            </svg>
        </div>
    );
}

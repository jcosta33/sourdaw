/**
 * The output waveform at the width of its container.
 */
import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Oscilloscope } from './Oscilloscope';

export const ResponsiveOutputTrace = ({ deviceId }: { deviceId: string }): ReactElement => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(360);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) {
            return undefined;
        }
        const observer = new ResizeObserver(([entry]) => {
            const measuredWidth = Math.floor(entry?.contentRect.width ?? 0);
            if (measuredWidth > 0) {
                setWidth(Math.min(measuredWidth, 1200));
            }
        });
        observer.observe(container);
        return () => observer.disconnect();
    }, []);

    return (
        <div ref={containerRef} className="min-w-0 [&>canvas]:max-w-full">
            <Oscilloscope deviceId={deviceId} width={width} height={96} />
        </div>
    );
};

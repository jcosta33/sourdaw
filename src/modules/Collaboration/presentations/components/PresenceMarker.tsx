import { type CSSProperties, type ReactElement } from 'react';

import { PresenceLabel } from './PresenceLabel';

type PresenceMarkerProps = {
    name: string;
    color: string;
    left: number;
    variant: 'playhead' | 'cursor';
    trackDotY?: number | null;
};

export const PresenceMarker = ({ name, color, left, variant, trackDotY = null }: PresenceMarkerProps): ReactElement => {
    const isPlayhead = variant === 'playhead';
    let labelName = name;
    let lineStyle: CSSProperties = { left: `${left}px`, backgroundColor: color };
    if (isPlayhead) {
        labelName = `${name} plays here`;
        lineStyle = {
            left: `${left}px`,
            backgroundImage: `repeating-linear-gradient(180deg, ${color} 0 4px, transparent 4px 8px)`,
        };
    }

    let trackDot: ReactElement | null = null;
    if (!isPlayhead && trackDotY !== null) {
        trackDot = (
            <div
                className="absolute size-2 rounded-full"
                style={{
                    left: `${left - 3.5}px`,
                    top: `${trackDotY - 4}px`,
                    backgroundColor: color,
                }}
            />
        );
    }

    return (
        <>
            <div className="absolute top-0 bottom-0 w-px" style={lineStyle} />
            <PresenceLabel name={labelName} color={color} edge={isPlayhead ? 'bottom' : 'top'} left={left} />
            {trackDot}
        </>
    );
};

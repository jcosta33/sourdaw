import { type ReactElement } from 'react';

import { type RowCurve } from './rowGeometry';

type LaneCurveProps = {
    curve: RowCurve;
    lineColor: string;
    isDisabled: boolean;
};

export const LaneCurve = ({ curve, lineColor, isDisabled }: LaneCurveProps): ReactElement => {
    let fillOpacity = 'var(--automation-fill-alpha)';
    let strokeOpacity = 1;
    let strokeDasharray: string | undefined;
    if (isDisabled) {
        fillOpacity = 'calc(var(--automation-fill-alpha) / 2)';
        strokeOpacity = 0.5;
        strokeDasharray = '4 4';
    }

    return (
        <g pointerEvents="none">
            {/* One fill for the run: neighbouring fills would show a seam where they meet. */}
            {curve.fillD === '' ? null : (
                <path data-curve-fill="true" d={curve.fillD} fill={lineColor} style={{ fillOpacity }} />
            )}
            {curve.segments.map((segment) => (
                <path
                    key={segment.key}
                    data-curve-segment={segment.key}
                    d={segment.pathD}
                    fill="none"
                    stroke={lineColor}
                    strokeOpacity={strokeOpacity}
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={strokeDasharray}
                />
            ))}
        </g>
    );
};

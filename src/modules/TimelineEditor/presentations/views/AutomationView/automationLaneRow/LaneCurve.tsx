import { type ReactElement } from 'react';

import { type RowCurve } from './rowGeometry';

type LaneCurveProps = {
    curve: RowCurve;
    lineColor: string;
    isDisabled: boolean;
};

export const LaneCurve = ({ curve, lineColor, isDisabled }: LaneCurveProps): ReactElement => {
    const stroke = {
        fill: 'none',
        stroke: lineColor,
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
    } as const;
    let strokes = curve.segments.map((segment) => (
        <path key={segment.key} data-curve-segment={segment.key} d={segment.pathD} {...stroke} />
    ));
    // One path when disabled: on a path per stretch the dashes restart at each, and short ones look solid.
    if (isDisabled && curve.outlineD !== '') {
        strokes = [
            <path key="outline" data-curve-outline="true" d={curve.outlineD} strokeDasharray="4 4" {...stroke} />,
        ];
    }

    return (
        <g pointerEvents="none">
            {/* One fill for the run: neighbouring fills would show a seam where they meet. */}
            {curve.fillD === '' ? null : (
                <path
                    data-curve-fill="true"
                    d={curve.fillD}
                    fill={lineColor}
                    style={{ fillOpacity: 'var(--automation-fill-alpha)' }}
                />
            )}
            {strokes}
        </g>
    );
};

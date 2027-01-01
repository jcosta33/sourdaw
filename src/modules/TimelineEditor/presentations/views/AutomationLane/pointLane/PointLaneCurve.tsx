import { type ReactElement, type RefObject } from 'react';

type PointLaneCurveProps = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** The points in lane coordinates, in time order. */
    points: readonly { x: number; y: number }[];
    /** Where the area under the line closes. */
    baselineY: number;
    color: string;
};

/** A lane's ground with its curve over it: the line and the area between it and the baseline. */
export const PointLaneCurve = ({ canvasRef, points, baselineY, color }: PointLaneCurveProps): ReactElement => {
    const line = points.map(({ x, y }) => `${x},${y}`).join(' ');
    const first = points[0];
    const last = points[points.length - 1];

    return (
        <>
            <canvas ref={canvasRef} className="pointer-events-none sticky left-0 block" />
            {points.length > 1 && first !== undefined && last !== undefined ? (
                <svg className="absolute inset-0 pointer-events-none" width="100%" height="100%">
                    <polygon
                        fill={color}
                        fillOpacity="0.14"
                        points={`${line} ${last.x},${baselineY} ${first.x},${baselineY}`}
                    />
                    <polyline fill="none" stroke={color} strokeWidth="1.5" points={line} />
                </svg>
            ) : null}
        </>
    );
};

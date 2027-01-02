import { type ReactElement } from 'react';

import { type GrandBouleMidiCalibration } from '../../models/GrandBouleMidiCalibration';
import {
    CONTROLLER_SVG_HEIGHT,
    CONTROLLER_SVG_WIDTH,
    buildVelocityCurveGeometry,
} from '../helpers/grandBouleControllerModel';

type GrandBouleVelocityScreenProps = {
    calibration: GrandBouleMidiCalibration;
    bins: readonly number[];
    sampleCount: number;
    lastVelocity: number | null;
};

function velocitySvgAriaLabel(sampleCount: number): string {
    if (sampleCount <= 0) {
        return 'Velocity played against velocity sent to the piano, no notes recorded yet';
    }
    const noun = sampleCount === 1 ? 'note' : 'notes';
    return `Velocity played against velocity sent to the piano, with the last ${sampleCount} ${noun}`;
}

export const GrandBouleVelocityScreen = ({
    calibration,
    bins,
    sampleCount,
    lastVelocity,
}: GrandBouleVelocityScreenProps): ReactElement => {
    let activeVelocity = lastVelocity;
    if (sampleCount === 0) {
        activeVelocity = null;
    }
    const geometry = buildVelocityCurveGeometry({ calibration, bins, lastVelocity: activeVelocity });

    let histogramContent: ReactElement | ReactElement[];
    if (sampleCount === 0) {
        histogramContent = (
            <text x={486} y={210} textAnchor="middle">
                Play notes to calibrate
            </text>
        );
    } else {
        histogramContent = geometry.bars.map((bar) => (
            <path key={bar.binIndex} d={bar.path} fill={bar.active ? 'var(--gb-c)' : 'var(--gb-restc)'} />
        ));
    }

    return (
        <section className="grand-boule-ctl-screen grand-boule-ctl-velocity" aria-label="Velocity">
            <svg
                viewBox={`0 0 ${CONTROLLER_SVG_WIDTH} ${CONTROLLER_SVG_HEIGHT}`}
                width={CONTROLLER_SVG_WIDTH}
                height={CONTROLLER_SVG_HEIGHT}
                role="img"
                aria-label={velocitySvgAriaLabel(sampleCount)}
            >
                <path d={geometry.gridPath} stroke="var(--gb-grid)" />
                <path d={geometry.axisPath} stroke="var(--gb-axis)" />
                <path d={geometry.linearRefPath} stroke="var(--gb-quiet)" strokeDasharray="2 4" />
                <path d={geometry.areaPath} fill="var(--gb-c)" fillOpacity="0.16" />
                <path d={geometry.curvePath} fill="none" stroke="var(--gb-c)" strokeWidth={1.8} />
                {histogramContent}
                {geometry.crosshair !== null ? (
                    <>
                        <path d={geometry.crosshair.guidePath} fill="none" stroke="var(--gb-ink3)" strokeWidth={1} />
                        <circle
                            cx={geometry.crosshair.cx}
                            cy={geometry.crosshair.cy}
                            r={4.5}
                            fill="var(--gb-play)"
                            stroke="var(--color-screen)"
                            strokeWidth={2}
                        />
                    </>
                ) : null}
                <text x={12} y={22}>
                    Sent to the piano
                </text>
                <text x={424} y={22}>
                    Last 128 notes
                </text>
                {geometry.yTicks.map((tick) => (
                    <text key={tick.label} x={36} y={tick.y} textAnchor="end">
                        {tick.label}
                    </text>
                ))}
                {geometry.xTicks.map((tick) => (
                    <text key={tick.label} x={tick.x} y={387} textAnchor={tick.anchor}>
                        {tick.label}
                    </text>
                ))}
            </svg>
        </section>
    );
};

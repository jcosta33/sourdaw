import { type ReactElement } from 'react';

import {
    CONTROLLER_SVG_HEIGHT,
    CONTROLLER_SVG_WIDTH,
    buildPedalCurveGeometry,
} from '../helpers/grandBouleControllerModel';

type GrandBoulePedalScreenProps = {
    sustain: number;
    sustainThreshold: number;
};

export const GrandBoulePedalScreen = ({ sustain, sustainThreshold }: GrandBoulePedalScreenProps): ReactElement => {
    const geometry = buildPedalCurveGeometry({ sustain, sustainThreshold });

    return (
        <section className="grand-boule-ctl-screen grand-boule-ctl-pedal" aria-label="Sustain pedal">
            <svg
                viewBox={`0 0 ${CONTROLLER_SVG_WIDTH} ${CONTROLLER_SVG_HEIGHT}`}
                width={CONTROLLER_SVG_WIDTH}
                height={CONTROLLER_SVG_HEIGHT}
                role="img"
                aria-label="Pedal position against how far the dampers are lifted"
            >
                <path d={geometry.gridPath} stroke="var(--gb-grid)" />
                <path d={geometry.axisPath} stroke="var(--gb-axis)" />
                <path d={geometry.holdLinePath} stroke="var(--gb-quiet)" strokeDasharray="2 4" />
                <path d={geometry.areaPath} fill="var(--gb-c)" fillOpacity="0.16" />
                <path d={geometry.curvePath} fill="none" stroke="var(--gb-c)" strokeWidth={1.8} />
                <path d={geometry.guidePath} stroke="var(--gb-ink3)" />
                <circle
                    cx={geometry.dotX}
                    cy={geometry.dotY}
                    r={4.5}
                    fill="var(--gb-play)"
                    stroke="var(--color-screen)"
                    strokeWidth={2}
                />
                <path d={geometry.thresholdTickPath} stroke="var(--gb-play)" strokeWidth={1.5} />
                <text x={12} y={22}>
                    Dampers lifted
                </text>
                <text x={geometry.holdTextX} y={geometry.holdTextY} textAnchor="end">
                    From here the pedal
                </text>
                <text x={geometry.holdTextX} y={geometry.holdTextY + 15} textAnchor="end">
                    holds notes you let go
                </text>
                <text
                    className="gb-on"
                    x={geometry.pedalLabel.x}
                    y={geometry.pedalLabel.y}
                    textAnchor={geometry.pedalLabel.anchor}
                >
                    {`Pedal now ${geometry.pedalPercent}%`}
                </text>
                <text x={geometry.thresholdX} y={geometry.liftStartsY} textAnchor="middle">
                    Lift starts
                </text>
                {geometry.yTicks.map((tick) => (
                    <text key={tick.label} x={44} y={tick.y} textAnchor="end">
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

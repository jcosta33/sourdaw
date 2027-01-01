import { type ReactElement } from 'react';

import { type TunerPolyStringState } from '../../models/TunerState';

import { buildPolyStringRows, hasActivePolyString } from './polyDisplayModel';
import {
    arcPath,
    HubReadoutSvg,
    rayPath,
    RimZonesAndRuler,
    type ScoringDialProps,
    ZONE_FILL_VARS,
} from './scoringDialParts';

export type PolyDisplayProps = Omit<ScoringDialProps, 'confidence'> & {
    strings: readonly TunerPolyStringState[];
    isDesktop: boolean;
};

/**
 * Six concentric half-circle rings for the guitar string set (E2 outside to E4
 * inside). Each active string renders a radial needle piece clamped to ±50 ct
 * while its numeric readout shows the true unclamped cents offset.
 */
export const PolyDisplay = ({
    strings,
    isDesktop,
    cents,
    active,
    noteName,
    octave,
    frequency,
    confidenceText,
}: PolyDisplayProps): ReactElement => {
    const rows = buildPolyStringRows(strings);
    const desktopUnavailable = isDesktop && !hasActivePolyString(strings);
    let hubActive = active;
    let waitingMessage = 'Strum all open strings';
    if (desktopUnavailable) {
        hubActive = false;
        waitingMessage = 'No string readings from this engine';
    }

    return (
        <div className="relative h-full w-full" data-testid="tuner-poly-display">
            <svg
                viewBox="0 0 1168 584"
                className="block h-full w-full"
                fill="none"
                role="img"
                aria-label="Poly tuner display"
            >
                <RimZonesAndRuler />
                {rows.map((ring) => {
                    let centsFill = 'var(--color-text-tertiary)';
                    if (ring.active) {
                        centsFill = ZONE_FILL_VARS[ring.zone];
                    }
                    return (
                        <g key={ring.name}>
                            <path d={arcPath(ring.r1)} stroke="var(--color-screen-grid)" fill="none" />
                            {ring.active ? (
                                <path
                                    d={rayPath(ring.clampedCents, ring.r0 + 4, ring.r1 - 4)}
                                    stroke={ZONE_FILL_VARS[ring.zone]}
                                    strokeWidth={ring.strokeWidth.toFixed(1)}
                                />
                            ) : null}
                            <text
                                x={ring.labelX.toFixed(1)}
                                y={ring.labelY}
                                textAnchor="middle"
                                fill="var(--color-text-primary)"
                                fontSize={12}
                                fontWeight={500}
                                className="tabular-nums"
                            >
                                {ring.name}
                            </text>
                            <text
                                x={ring.centsX.toFixed(1)}
                                y={ring.labelY}
                                textAnchor="middle"
                                fill={centsFill}
                                fontSize={12}
                                fontWeight={500}
                                className="tabular-nums"
                            >
                                {ring.centsText}
                            </text>
                        </g>
                    );
                })}
            </svg>
            <HubReadoutSvg
                cents={cents}
                active={hubActive}
                noteName={noteName}
                octave={octave}
                frequency={frequency}
                confidenceText={confidenceText}
                waitingMessage={waitingMessage}
            />
        </div>
    );
};

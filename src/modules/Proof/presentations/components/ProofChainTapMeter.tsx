import { type CSSProperties, type ReactElement } from 'react';

import { formatSignedDb, tapPeakFill } from '../helpers/proofChainStageMath';

type MeterFillStyle = CSSProperties & { '--m': number };

const meterFillStyle = (fill: number): MeterFillStyle => ({ '--m': fill });

function clampMeterAriaValue(db: number): number {
    if (!Number.isFinite(db)) {
        return -60;
    }
    return Math.round(Math.max(-60, Math.min(0, db)));
}

export type ProofChainTapMeterProps = {
    name: string;
    peakL: number;
    peakR: number;
};

/** Vertical stereo peak meter standing between Proof chain modules. */
export const ProofChainTapMeter = ({ name, peakL, peakR }: ProofChainTapMeterProps): ReactElement => {
    const leftVal = clampMeterAriaValue(peakL);
    const rightVal = clampMeterAriaValue(peakR);

    return (
        <div className="proof-tap" role="group" aria-label={`${name} peak`}>
            <div
                className="proof-tap-bar"
                role="meter"
                aria-label={`${name} peak left`}
                aria-valuemin={-60}
                aria-valuemax={0}
                aria-valuenow={leftVal}
                aria-valuetext={`${formatSignedDb(peakL)} dB`}
                style={meterFillStyle(tapPeakFill(peakL))}
            />
            <div
                className="proof-tap-bar"
                role="meter"
                aria-label={`${name} peak right`}
                aria-valuemin={-60}
                aria-valuemax={0}
                aria-valuenow={rightVal}
                aria-valuetext={`${formatSignedDb(peakR)} dB`}
                style={meterFillStyle(tapPeakFill(peakR))}
            />
        </div>
    );
};

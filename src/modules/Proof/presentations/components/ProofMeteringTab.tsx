import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type ProofPatch } from '../../models/ProofPatch';
import { formatCorrelation } from '../helpers/proofChainStageMath';
import {
    METERING_GAIN_HEIGHT,
    METERING_GAIN_HEIGHT_ALERT,
    METERING_LOUDNESS_HEIGHT,
    METERING_LOUDNESS_HEIGHT_ALERT,
    METERING_TONAL_HEIGHT,
    formatGainApplied,
} from '../helpers/proofMeteringMath';
import { type ProofAnalyserStatus } from '../hooks/useProofAnalyser';

import {
    ProofMeteringCorrelationScreen,
    ProofMeteringGainScreen,
    ProofMeteringLoudnessScreen,
    ProofMeteringTonalScreen,
} from './ProofMeteringScreens';

export type ProofMeteringTabProps = {
    patch: ProofPatch;
    samples: readonly number[];
    inputLufs: number;
    outputLufs: number;
    integratedLufs: number;
    correlation: number;
    analyserStatus: ProofAnalyserStatus;
    fftData: Float32Array | null;
    fftVersion: number;
    sampleRate: number;
    fftSize: number;
    hasAlert: boolean;
    onResetLoudness: () => void;
};

const MeteringGainSection = ({
    inputLufs,
    outputLufs,
    gainHeight,
    onResetLoudness,
}: {
    inputLufs: number;
    outputLufs: number;
    gainHeight: number;
    onResetLoudness: () => void;
}): ReactElement => {
    const gainApplied = formatGainApplied(inputLufs, outputLufs);

    return (
        <section className="proof-met-side" aria-label="Gain applied">
            <h2>Gain applied</h2>
            <div className="proof-big56 proof-met-big">
                {gainApplied}
                <small>dB</small>
            </div>
            <div className="flex-1" />
            <ProofMeteringGainScreen inputLufs={inputLufs} outputLufs={outputLufs} height={gainHeight} />
            <button
                type="button"
                className="proof-key proof-met-reset"
                title="Resets Integrated, Peak and LRA"
                onClick={onResetLoudness}
            >
                Reset loudness
            </button>
        </section>
    );
};

const MeteringCorrelationSection = ({ correlation }: { correlation: number }): ReactElement => {
    const corrText = formatCorrelation(correlation);
    const isCorrDanger = Number.isFinite(correlation) && correlation < 0.3;

    let corrRole: 'alert' | undefined;
    let corrLive: 'polite' | undefined;
    let corrAriaLabel: string | undefined;
    if (isCorrDanger) {
        corrRole = 'alert';
        corrLive = 'polite';
        corrAriaLabel = `Correlation out of range: ${corrText}`;
    }

    return (
        <section className="proof-met-side" aria-label="Correlation">
            <h2>Correlation</h2>
            <div
                className={cn('proof-big56 proof-met-corr-val', isCorrDanger && 'proof-met-danger')}
                role={corrRole}
                aria-live={corrLive}
                aria-label={corrAriaLabel}
            >
                {corrText}
            </div>
            <div className="flex-1" />
            <ProofMeteringCorrelationScreen correlation={correlation} />
        </section>
    );
};

/** Proof's redesigned Metering tab: 30 s Loudness + histogram, Gain applied, Tonal balance, and Correlation gauge. */
export const ProofMeteringTab = ({
    patch,
    samples,
    inputLufs,
    outputLufs,
    integratedLufs,
    correlation,
    analyserStatus,
    fftData,
    fftVersion,
    sampleRate,
    fftSize,
    hasAlert,
    onResetLoudness,
}: ProofMeteringTabProps): ReactElement => {
    const loudHeight = hasAlert ? METERING_LOUDNESS_HEIGHT_ALERT : METERING_LOUDNESS_HEIGHT;
    const gainHeight = hasAlert ? METERING_GAIN_HEIGHT_ALERT : METERING_GAIN_HEIGHT;

    return (
        <div className="proof-tab-main">
            <div className="proof-met-top" style={{ height: loudHeight }}>
                <ProofMeteringLoudnessScreen
                    samples={samples}
                    target={patch.target}
                    targetLufs={patch.targetLufs}
                    integratedLufs={integratedLufs}
                    hasAlert={hasAlert}
                />
                <div className="proof-vr proof-met-vr" aria-hidden="true" />
                <MeteringGainSection
                    inputLufs={inputLufs}
                    outputLufs={outputLufs}
                    gainHeight={gainHeight}
                    onResetLoudness={onResetLoudness}
                />
            </div>
            <div className="proof-hr" aria-hidden="true" />
            <div className="proof-met-bottom" style={{ height: METERING_TONAL_HEIGHT }}>
                <ProofMeteringTonalScreen
                    status={analyserStatus}
                    fftData={fftData}
                    fftVersion={fftVersion}
                    sampleRate={sampleRate}
                    fftSize={fftSize}
                    target={patch.target}
                />
                <div className="proof-vr proof-met-vr" aria-hidden="true" />
                <MeteringCorrelationSection correlation={correlation} />
            </div>
        </div>
    );
};

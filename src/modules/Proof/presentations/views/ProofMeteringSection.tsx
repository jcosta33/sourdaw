import { type ReactElement } from 'react';

import { Grid, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type ProofPatch } from '../../models/ProofPatch';
import { PROOF_LOUDNESS_HISTORY_LENGTH } from '../../stores/proofLoudnessHistory';
import { resetIntegratedMeters } from '../../useCases/proofParamBridge/resetIntegratedMeters';
import { LoudnessHistory } from '../components/LoudnessHistory';
import { TonalBalance } from '../components/TonalBalance';
import { useProofAnalyser } from '../hooks/useProofAnalyser';
import { useProofLoudnessHistory } from '../hooks/useProofLoudnessHistory';
import { useProofMeter } from '../hooks/useProofMeter';

import { formatDb, formatLufs } from './ProofComparisonMeters';

// ── Metering ─────────────────────────────────────────────────────────────

export const ProofMetering = ({ patch, deviceId }: { patch: ProofPatch; deviceId: string }): ReactElement => {
    const targetLufs = patch.targetLufs;
    const { status, fftData, fftVersion, sampleRate, fftSize } = useProofAnalyser(deviceId);

    return (
        <div className="grid min-w-0 grid-cols-1 @3xl:grid-cols-[minmax(0,1fr)_10rem]">
            {/* Advanced metering dashboard */}
            <Stack gap={3} className="min-w-0 py-2">
                {/* Loudness history */}
                <div>
                    <span className="text-[8px] font-bold text-muted-foreground uppercase tracking-wider mb-1 block">
                        Loudness History
                    </span>
                    <ProofLoudnessHistory deviceId={deviceId} targetLufs={targetLufs} />
                </div>

                {/* Tonal balance vs Harman target */}
                <div>
                    <span className="text-[8px] font-bold text-muted-foreground uppercase tracking-wider mb-1 block">
                        Tonal Balance
                    </span>
                    <TonalBalance
                        status={status}
                        fftData={fftData}
                        fftVersion={fftVersion}
                        sampleRate={sampleRate}
                        fftSize={fftSize}
                        genre={patch.target === 'club' ? 'edm' : undefined}
                        width={400}
                        height={120}
                    />
                </div>

                {/* Full metering grid */}
                <ProofMeterGrid deviceId={deviceId} />

                {/* Platform normalization info */}

                {/* Reset integrated button */}
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="text-[8px] text-muted-foreground hover:text-foreground border border-border/30 px-2 py-1 rounded cursor-pointer"
                    onClick={() => resetIntegratedMeters(deviceId)}
                >
                    Reset Integrated, Peak &amp; LRA
                </Button>
            </Stack>
            {/* Input vs Output comparison */}
            <ProofGainComparison deviceId={deviceId} />
        </div>
    );
};

const ProofLoudnessHistory = ({ deviceId, targetLufs }: { deviceId: string; targetLufs: number }): ReactElement => {
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const samples = useProofLoudnessHistory(deviceId);

    return (
        <LoudnessHistory
            samples={samples}
            capacity={PROOF_LOUDNESS_HISTORY_LENGTH}
            targetLufs={targetLufs}
            integratedLufs={integratedLufs}
            width={400}
            height={140}
        />
    );
};

const ProofMeterGrid = ({ deviceId }: { deviceId: string }): ReactElement => {
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const outputStLufs = useProofMeter(deviceId, (state) => state.outputStLufs);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const lra = useProofMeter(deviceId, (state) => state.lra);
    const correlation = useProofMeter(deviceId, (state) => state.correlation);

    return (
        <Grid cols={3} gap={3}>
            <MeterCard label="Momentary LUFS" value={formatLufs(outputLufs)} unit="LUFS" />
            <MeterCard label="Short-term LUFS" value={formatLufs(outputStLufs)} unit="LUFS" />
            <MeterCard label="Integrated LUFS" value={formatLufs(integratedLufs)} unit="LUFS" />
            <MeterCard label="True Peak" value={formatDb(truePeakDb)} unit="dBTP" alert={truePeakDb > -1} />
            <MeterCard label="LRA" value={lra.toFixed(1)} unit="LU" />
            <MeterCard label="Correlation" value={correlation.toFixed(2)} unit="" alert={correlation < 0.3} />
        </Grid>
    );
};

const ProofGainComparison = ({ deviceId }: { deviceId: string }): ReactElement => {
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);

    return (
        <Stack justify="center" gap={2} className="min-w-0 border-t border-border/20 p-2 @3xl:border-t-0 @3xl:border-l">
            <div className="text-center">
                <span className="text-[7px] text-muted-foreground uppercase tracking-wider block mb-1">Input</span>
                <span className="text-lg font-mono text-foreground">{formatLufs(inputLufs)}</span>
                <span className="text-[7px] text-muted-foreground block">LUFS</span>
            </div>
            <div className="w-full h-px bg-border/20" />
            <div className="text-center">
                <span className="text-[7px] text-muted-foreground uppercase tracking-wider block mb-1">Output</span>
                <span className="text-lg font-mono text-foreground">{formatLufs(outputLufs)}</span>
                <span className="text-[7px] text-muted-foreground block">LUFS</span>
            </div>
            <div className="w-full h-px bg-border/20" />
            <div className="text-center">
                <span className="text-[7px] text-muted-foreground uppercase tracking-wider block mb-1">
                    Gain Applied
                </span>
                <span className="text-sm font-mono text-foreground">
                    {outputLufs > -100 && inputLufs > -100
                        ? `${outputLufs - inputLufs > 0 ? '+' : ''}${(outputLufs - inputLufs).toFixed(1)}`
                        : '—'}
                </span>
                <span className="text-[7px] text-muted-foreground block">dB</span>
            </div>
        </Stack>
    );
};

const MeterCard = ({
    label,
    value,
    unit,
    alert,
}: {
    label: string;
    value: string;
    unit: string;
    alert?: boolean;
}): ReactElement => (
    <div
        className="daw-readout-well rounded px-2 py-1.5"
        style={{
            border: alert ? '1px solid rgba(239,68,68,0.3)' : '1px solid rgba(0,0,0,0.4)',
            borderBottom: alert ? '1px solid rgba(239,68,68,0.2)' : '1px solid rgba(40,40,40,0.3)',
        }}
        role={alert ? 'alert' : undefined}
        aria-live={alert ? 'polite' : undefined}
        aria-label={alert ? `${label} out of range: ${value} ${unit}`.trim() : undefined}
    >
        <span className="text-[7px] text-muted-foreground block">{label}</span>
        <span className={`text-sm font-mono ${alert ? 'text-[var(--color-state-danger)]' : 'text-foreground'}`}>
            {value}
        </span>
        {unit ? <span className="text-[7px] text-muted-foreground ml-1">{unit}</span> : null}
    </div>
);

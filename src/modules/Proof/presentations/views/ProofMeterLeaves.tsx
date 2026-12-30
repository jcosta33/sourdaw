import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Row, Stack } from '#/components/layout';

import { type ProofPatch } from '../../models/ProofPatch';
import { getProofLoudnessAlert } from '../../stores/proofLoudnessAlert';
import { setProofAbBypass } from '../../stores/proofStore';
import { setProofAbCompare } from '../../useCases/proofParamBridge/setProofAbCompare';
import { useProofMeter } from '../hooks/useProofMeter';

// ── Meter leaves ─────────────────────────────────────────────────────────────
//
// Everything fed by the ~16 ms meter poll is read here rather than at the panel
// root, so a meter frame re-renders the readout that shows it and leaves the
// desk — knobs, sections, gesture ownership — untouched.

const areTapPeaksEqual = (a: { peakL: number; peakR: number }, b: { peakL: number; peakR: number }): boolean =>
    a.peakL === b.peakL && a.peakR === b.peakR;

export const areDynGrEqual = (a: readonly number[], b: readonly number[]): boolean =>
    a.every((value, index) => value === b[index]);

export const ProofTapMeter = ({
    deviceId,
    tapIndex,
    label,
    meterName,
}: {
    deviceId: string;
    tapIndex: number;
    label?: string;
    meterName?: string;
}): ReactElement => {
    const peaks = useProofMeter(
        deviceId,
        (state) => state.tapPeaks[tapIndex] ?? { peakL: -100, peakR: -100 },
        areTapPeaksEqual
    );

    return <MiniMeter peakL={peaks.peakL} peakR={peaks.peakR} label={label} meterName={meterName} />;
};

export const ProofAbCompareChip = ({ deviceId }: { deviceId: string }): ReactElement => {
    const abBypass = useProofMeter(deviceId, (state) => state.abBypass);

    return (
        <DawPluginChip
            active={abBypass}
            aria-label="A/B compare"
            aria-pressed={abBypass}
            tone="mint"
            size="sm"
            onClick={() => {
                const next = !abBypass;
                setProofAbCompare(deviceId, next);
                setProofAbBypass({ deviceId, abBypass: next });
            }}
        >
            {abBypass ? 'A / dry' : 'B / wet'}
        </DawPluginChip>
    );
};

export const ProofNormalizationAlert = ({
    deviceId,
    patch,
}: {
    deviceId: string;
    patch: ProofPatch;
}): ReactElement | null => {
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);
    const alert = getProofLoudnessAlert({
        target: patch.target,
        targetLufs: patch.targetLufs,
        integratedLufs,
    });

    if (!alert) {
        return null;
    }

    return (
        <div
            role="alert"
            aria-live="polite"
            className="px-3 py-2 rounded bg-[var(--color-accent-peach)]/10 border border-[var(--color-accent-peach)]/20 text-[9px] text-[var(--color-accent-peach)]"
        >
            {`${alert.message} ${alert.advice}`}
        </div>
    );
};

const MiniMeter = ({
    peakL,
    peakR,
    label,
    meterName,
}: {
    peakL: number;
    peakR: number;
    label?: string;
    meterName?: string;
}): ReactElement => {
    const accessibleName = `${meterName ?? label ?? 'Tap'} peak`;
    const clampDb = (db: number) => Math.round(Math.max(-60, Math.min(0, db)));

    return (
        <Stack gap={0.5} className="min-w-0 flex-1">
            {label ? <span className="text-xs text-foreground">{label}</span> : null}
            {(
                [
                    ['L', 'left', peakL],
                    ['R', 'right', peakR],
                ] as const
            ).map(([channel, side, peak]) => {
                const finitePeak = Number.isFinite(peak) ? peak : -100;
                const value = clampDb(finitePeak);
                const level = finitePeak <= -100 ? '−∞' : String(Math.round(finitePeak));
                const fill = ((Math.max(-60, Math.min(0, finitePeak)) + 60) / 60) * 100;
                return (
                    <Row key={side} align="center" className="gap-1 text-xs">
                        <span className="text-muted-foreground">{channel}</span>
                        <div
                            className="h-2 min-w-0 flex-1 overflow-hidden rounded-sm bg-surface-inset"
                            role="meter"
                            aria-label={`${accessibleName} ${side}`}
                            aria-valuemin={-60}
                            aria-valuemax={0}
                            aria-valuenow={value}
                            aria-valuetext={`${level} dB`}
                        >
                            <div
                                className="h-full rounded-sm bg-[var(--color-accent-mint)] transition-all duration-75"
                                style={{ width: `${fill}%` }}
                            />
                        </div>
                        <span className="w-12 shrink-0 text-right font-mono tabular-nums text-foreground">
                            {level} dB
                        </span>
                    </Row>
                );
            })}
            <Row className="justify-between pl-3 pr-13 text-xs text-muted-foreground">
                <span>−60</span>
                <span>−30</span>
                <span>0</span>
            </Row>
        </Stack>
    );
};

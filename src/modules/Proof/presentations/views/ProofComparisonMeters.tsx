import { type ReactElement } from 'react';

import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';

import { useProofMeter } from '../hooks/useProofMeter';

export function formatLufs(v: number): string {
    if (v <= -100) {
        return '-∞';
    }
    return `${v.toFixed(1)}`;
}

export function formatDb(v: number): string {
    if (v <= -100) {
        return '-∞';
    }
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
}

export const ProofDeskMetrics = ({ deviceId }: { deviceId: string }): ReactElement => {
    const inputLufs = useProofMeter(deviceId, (state) => state.inputLufs);
    const outputLufs = useProofMeter(deviceId, (state) => state.outputLufs);
    const truePeakDb = useProofMeter(deviceId, (state) => state.truePeakDb);
    const integratedLufs = useProofMeter(deviceId, (state) => state.integratedLufs);

    return (
        <div className="grid min-w-0 grid-cols-2 gap-2 @md:grid-cols-4">
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-base tabular-nums @3xl:text-xl"
                label="In"
                value={`${formatLufs(inputLufs)} LUFS`}
                detail="400 ms · before input gain"
            />
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-base tabular-nums @3xl:text-xl"
                label="Out"
                value={`${formatLufs(outputLufs)} LUFS`}
                detail="400 ms output"
            />
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-base tabular-nums @3xl:text-xl"
                label="Integrated"
                value={`${formatLufs(integratedLufs)} LUFS`}
                detail="Since reset · held in A"
            />
            <DawPluginMetricTile
                compact
                className="min-w-0"
                labelClassName="text-xs tracking-normal"
                detailClassName="text-xs leading-tight"
                valueClassName="text-base tabular-nums @3xl:text-xl"
                label="Peak"
                value={`${formatDb(truePeakDb)} dBTP`}
                detail="Maximum true peak since reset"
            />
        </div>
    );
};

export const ProofQuickReadMeters = ({ deviceId }: { deviceId: string }): ReactElement => {
    const lra = useProofMeter(deviceId, (state) => state.lra);
    const correlation = useProofMeter(deviceId, (state) => state.correlation);
    const shortTerm = useProofMeter(deviceId, (state) => state.outputStLufs);
    const limiterGrDb = useProofMeter(deviceId, (state) => state.limiterGrDb);

    const readoutClass =
        'flex-col items-start gap-1 rounded border border-border/50 bg-surface-inset px-2 py-1 @4xl:flex-row @4xl:items-center @4xl:justify-between';

    return (
        <>
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                label="LRA · since reset"
                value={`${lra.toFixed(1)} LU`}
                valueClassName="whitespace-nowrap text-xs text-foreground"
            />
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                valueClassName="whitespace-nowrap text-xs text-foreground"
                label="Short-term · 3 s"
                value={`${formatLufs(shortTerm)} LUFS`}
            />
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                label="Correlation"
                value={correlation.toFixed(2)}
                valueClassName="whitespace-nowrap text-xs text-foreground"
            />
            <DawReadoutRow
                className={readoutClass}
                labelClassName="text-xs"
                label="Limiter GR"
                value={`${Math.abs(limiterGrDb).toFixed(1)} dB`}
                valueClassName="whitespace-nowrap text-xs text-foreground"
            />
        </>
    );
};

/**
 * CrustMeteringStrip — processed output peak, gain reduction, loudness and held true peak.
 */
import { type HTMLAttributes, type ReactElement } from 'react';

import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginReadoutList } from '#/components/daw/DawPluginReadoutList';
import { DawPluginSectionHeader } from '#/components/daw/DawPluginSectionHeader';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { grColor, grTextColor } from './crustMeterColors';

type Props = {
    grDb: number;
    outputDb: number;
    lufsIntegrated: number;
    lufsShortTerm: number;
    lufsMomentary: number;
    lra: number;
    truepeakMax: number;
    truepeakExceeded: boolean;
    lufsTarget: number | null;
    onResetTp: () => void;
};

function lufsColor(lufs: number, target: number | null): string {
    if (target === null || lufs <= -99) {
        return 'var(--color-text-primary)';
    }
    const diff = lufs - target;
    if (Math.abs(diff) <= 0.5) {
        return 'var(--color-state-play)';
    }
    if (lufs > target) {
        return 'var(--color-state-danger)';
    }
    return 'var(--color-text-primary)';
}

const MeterBar = ({
    label,
    shortLabel,
    value,
    min,
    max,
    unit,
    color,
    textColor,
    downward = false,
    unavailable = false,
}: {
    label: string;
    shortLabel: string;
    value: number;
    min: number;
    max: number;
    unit: string;
    color: string;
    textColor: string;
    downward?: boolean;
    unavailable?: boolean;
}): ReactElement => {
    const valid = Number.isFinite(value);
    const displayed = valid ? Math.max(min, Math.min(max, value)) : undefined;
    const height = displayed === undefined ? 0 : ((displayed - min) / (max - min)) * 100;
    let valueText = 'No data';
    if (valid) {
        valueText = unavailable ? 'Below meter floor' : `${value.toFixed(1)} ${unit}`;
    }
    const aria: Pick<
        HTMLAttributes<HTMLDivElement>,
        'role' | 'aria-label' | 'aria-valuemin' | 'aria-valuemax' | 'aria-valuenow' | 'aria-valuetext'
    > = valid
        ? {
              role: 'meter',
              'aria-label': label,
              'aria-valuemin': min,
              'aria-valuemax': max,
              'aria-valuenow': displayed,
              'aria-valuetext': valueText,
          }
        : { role: 'img', 'aria-label': `${label}: No data` };
    return (
        <Stack gap={0.5} className="min-w-0 grow text-center">
            <div
                {...aria}
                className="relative min-h-[60px] grow overflow-hidden rounded-sm border border-control-rail-edge/40 bg-surface-inset"
            >
                <div
                    className={`absolute left-0 right-0 transition-none ${downward ? 'top-0' : 'bottom-0'}`}
                    style={{ height: `${height}%`, backgroundColor: color }}
                />
            </div>
            <span className="text-nano font-mono text-muted-foreground">{shortLabel}</span>
            <span className="text-nano font-mono" style={{ color: textColor }}>
                {!valid || unavailable ? '—' : valueText}
            </span>
        </Stack>
    );
};

const MeterSection = ({
    title,
    children,
    actions,
    className = '',
}: {
    title: string;
    children: ReactElement | ReactElement[];
    actions?: ReactElement;
    className?: string;
}): ReactElement => (
    <section className={`rounded-[14px] border border-white/8 bg-surface-raised px-3 py-2 ${className}`}>
        <DawPluginSectionHeader
            title={title}
            actions={actions}
            size="xs"
            titleClassName="text-muted-foreground/80"
            className="mb-2"
        />
        {children}
    </section>
);

export const CrustMeteringStrip = ({
    grDb,
    outputDb,
    lufsIntegrated,
    lufsShortTerm,
    lufsMomentary,
    lra,
    truepeakMax,
    truepeakExceeded,
    lufsTarget,
    onResetTp,
}: Props): ReactElement => {
    const intColor = lufsColor(lufsIntegrated, lufsTarget);
    const grc = grColor(grDb);
    let outputColor = 'var(--color-state-play)';
    if (outputDb > -0.6) {
        outputColor = 'var(--color-state-danger)';
    } else if (outputDb > -13.8) {
        outputColor = 'var(--color-state-warning)';
    }

    const targetDiff = lufsTarget !== null && lufsIntegrated > -99 ? lufsIntegrated - lufsTarget : null;

    let targetDiffColor = 'var(--color-state-warning)';
    if (targetDiff !== null) {
        if (Math.abs(targetDiff) <= 0.5) {
            targetDiffColor = 'var(--color-state-play)';
        } else if (targetDiff > 0) {
            targetDiffColor = 'var(--color-state-danger)';
        }
    }

    return (
        <Grid gap={1.5} className="crust-window min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] p-2">
            <MeterSection title="Processed output" className="row-span-2 flex min-w-0 flex-col">
                <Grid gap={1} className="grow grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <MeterBar
                        label="Gain reduction"
                        shortLabel="GR"
                        value={Math.abs(grDb)}
                        min={0}
                        max={18}
                        unit="dB"
                        color={grc}
                        textColor={grTextColor(grDb)}
                        downward
                    />
                    <MeterBar
                        label="Processed peak"
                        shortLabel="Peak"
                        value={outputDb}
                        min={-60}
                        max={6}
                        unit="dBFS"
                        color={outputColor}
                        textColor="var(--color-text-primary)"
                        unavailable={outputDb <= -100}
                    />
                </Grid>
            </MeterSection>

            <MeterSection title="Loudness">
                <Grid gap={1} className="@5xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="mb-1 flex min-h-10 flex-wrap content-start items-baseline gap-x-1">
                        <span
                            className="font-mono font-bold tabular-nums"
                            style={{ fontSize: 20, color: intColor, letterSpacing: '-0.02em' }}
                            aria-label={
                                lufsIntegrated > -99
                                    ? `Integrated LUFS: ${lufsIntegrated.toFixed(1)}`
                                    : 'Integrated LUFS: no data'
                            }
                        >
                            {lufsIntegrated > -99 ? lufsIntegrated.toFixed(1) : '—'}
                        </span>
                        <span className="text-micro text-muted-foreground">LUFS</span>
                        {targetDiff !== null ? (
                            <span
                                className="w-full text-micro font-mono tabular-nums"
                                style={{
                                    color: targetDiffColor,
                                }}
                            >
                                ({targetDiff > 0 ? '+' : ''}
                                {targetDiff.toFixed(1)})
                            </span>
                        ) : null}
                    </div>

                    <Stack gap={0.5} className="min-w-0">
                        <DawPluginReadoutList density="tight">
                            <DawReadoutRow
                                label="ST"
                                value={lufsShortTerm > -99 ? lufsShortTerm.toFixed(1) : '—'}
                                aria-label={
                                    lufsShortTerm > -99
                                        ? `Short-term LUFS: ${lufsShortTerm.toFixed(1)}`
                                        : 'Short-term LUFS: no data'
                                }
                                labelClassName="text-nano text-muted-foreground/80"
                                valueClassName="text-[12px] tabular-nums text-foreground/80"
                            />
                            <DawReadoutRow
                                label="MOM"
                                value={lufsMomentary > -99 ? lufsMomentary.toFixed(1) : '—'}
                                aria-label={
                                    lufsMomentary > -99
                                        ? `Momentary LUFS: ${lufsMomentary.toFixed(1)}`
                                        : 'Momentary LUFS: no data'
                                }
                                labelClassName="text-nano text-muted-foreground/80"
                                valueClassName="text-[12px] tabular-nums text-foreground/80"
                            />
                        </DawPluginReadoutList>

                        <div className="mt-1 pt-1 border-t border-border/10">
                            <DawReadoutRow
                                label="LRA"
                                value={`${lra.toFixed(1)} LU`}
                                aria-label={`Loudness range: ${lra.toFixed(1)} LU`}
                                labelClassName="text-nano text-muted-foreground/80"
                                valueClassName="text-dense text-foreground/80"
                            />
                        </div>
                    </Stack>
                </Grid>
            </MeterSection>

            <MeterSection
                title="TP max"
                actions={
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        onClick={onResetTp}
                        aria-label="Reset peak"
                        title="Reset peak"
                        className="min-h-6 px-1 text-nano"
                    >
                        Reset peak
                    </Button>
                }
            >
                <Row gap={1} className="flex-wrap">
                    <span
                        aria-label={
                            truepeakMax > -99
                                ? `Held true peak: ${truepeakMax.toFixed(1)} dBTP`
                                : 'Held true peak: no data'
                        }
                        className="text-caption font-mono tabular-nums"
                        style={{
                            color: truepeakExceeded ? 'var(--color-state-clip)' : 'var(--color-text-primary)',
                        }}
                    >
                        {truepeakMax > -99 ? `${truepeakMax.toFixed(1)} dBTP` : '—'}
                    </span>
                    <DawPluginLed tone={truepeakExceeded ? 'danger' : 'neutral'} className="justify-center">
                        {truepeakExceeded ? 'Ceiling exceeded' : 'Clear'}
                    </DawPluginLed>
                </Row>
            </MeterSection>
        </Grid>
    );
};

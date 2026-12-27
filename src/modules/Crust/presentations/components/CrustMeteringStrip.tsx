import { type HTMLAttributes, type ReactElement } from 'react';

import { DawHitArea } from '#/components/daw/DawHitArea';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginReadoutList } from '#/components/daw/DawPluginReadoutList';
import { DawPluginSectionHeader } from '#/components/daw/DawPluginSectionHeader';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Grid, Row, Stack } from '#/components/layout';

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

const OUTPUT_MIN_DB = -60;
const OUTPUT_MAX_DB = 6;

function lufsColor(lufs: number, target: number | null): string {
    if (target === null) {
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

const MeterBar = ({ value }: { value: number }): ReactElement => {
    const valid = Number.isFinite(value);
    const clamped = valid ? Math.max(OUTPUT_MIN_DB, Math.min(OUTPUT_MAX_DB, value)) : OUTPUT_MIN_DB;
    const normalized = (clamped - OUTPUT_MIN_DB) / (OUTPUT_MAX_DB - OUTPUT_MIN_DB);
    let valueText = '—';
    let aria: Pick<
        HTMLAttributes<HTMLDivElement>,
        'role' | 'aria-label' | 'aria-valuemin' | 'aria-valuemax' | 'aria-valuenow' | 'aria-valuetext'
    > = { role: 'img', 'aria-label': 'Processed peak: No data' };

    if (valid) {
        let ariaText = 'Below meter floor';
        if (value !== -100) {
            valueText = `${value.toFixed(1)} dBFS`;
            ariaText = valueText;
        }
        aria = {
            role: 'meter',
            'aria-label': 'Processed peak',
            'aria-valuemin': OUTPUT_MIN_DB,
            'aria-valuemax': OUTPUT_MAX_DB,
            'aria-valuenow': clamped,
            'aria-valuetext': ariaText,
        };
    }

    let color: string;

    if (normalized > 0.9) {
        color = '#C44030';
    } else if (normalized > 0.7) {
        color = '#D4A847';
    } else {
        color = '#4A9ECC';
    }

    return (
        <Stack gap={0.5} className="row-span-2 min-w-0 text-center">
            <div
                className="relative min-h-[60px] grow overflow-hidden rounded-sm border border-control-rail-edge/40 bg-surface-inset"
                {...aria}
            >
                <div
                    className="absolute bottom-0 left-0 right-0 transition-none"
                    style={{ height: `${normalized * 100}%`, background: color, borderRadius: 2 }}
                />
            </div>
            <span className="text-nano font-mono text-muted-foreground">Peak</span>
            <span className="text-nano font-mono text-muted-foreground">{valueText}</span>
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
    <section className={`rounded-[14px] border border-edge-sheet bg-surface-raised px-3 py-2 ${className}`}>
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
    const grNorm = Math.min(1, Math.max(0, Math.abs(grDb) / 18));
    const intColor = lufsColor(lufsIntegrated, lufsTarget);
    const grc = grColor(grDb);
    const grTextColorValue = grTextColor(grDb);

    const targetDiff = lufsTarget !== null ? lufsIntegrated - lufsTarget : null;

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
            <MeterSection title="Output" className="row-span-2 flex min-w-0 flex-col">
                <Grid
                    gapX={1}
                    gapY={0.5}
                    className="grow grid-cols-[minmax(0,1fr)_0.75rem] grid-rows-[minmax(0,1fr)_auto] text-center"
                >
                    <MeterBar value={outputDb} />
                    <div
                        className="relative overflow-hidden rounded-sm border border-control-rail-edge/40 bg-surface-inset"
                        title={`GR: ${grDb.toFixed(1)} dB`}
                    >
                        <div
                            className="absolute top-0 left-0 right-0 transition-none"
                            style={{ height: `${grNorm * 100}%`, background: grc, borderRadius: 2 }}
                        />
                    </div>
                    <span
                        className="text-nano font-mono"
                        style={{ color: grTextColorValue }}
                        aria-label={`Gain reduction: ${Math.abs(grDb).toFixed(1)} dB`}
                    >
                        GR
                    </span>
                </Grid>
            </MeterSection>

            <MeterSection title="Loudness">
                <Grid gap={1} className="@5xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="mb-1 flex min-h-10 flex-wrap content-start items-baseline gap-x-1">
                        <span
                            className="font-mono tabular-nums"
                            style={{
                                fontSize: 20,
                                fontWeight: 'var(--weight-large)',
                                color: intColor,
                                letterSpacing: '-0.02em',
                            }}
                            aria-label={`Integrated LUFS: ${lufsIntegrated.toFixed(1)}`}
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
                                aria-label={`Short-term LUFS: ${lufsShortTerm.toFixed(1)}`}
                                labelClassName="text-nano text-muted-foreground/80"
                                valueClassName="text-[12px] tabular-nums text-foreground/80"
                            />
                            <DawReadoutRow
                                label="MOM"
                                value={lufsMomentary > -99 ? lufsMomentary.toFixed(1) : '—'}
                                aria-label={`Momentary LUFS: ${lufsMomentary.toFixed(1)}`}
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
                    <div className="size-6 shrink-0 rounded-full">
                        <DawHitArea
                            onClick={onResetTp}
                            aria-label="Reset true peak indicator"
                            title="Reset true peak indicator"
                        >
                            <span className="flex size-6 items-center justify-center">
                                <span
                                    data-testid="true-peak-status-light"
                                    aria-hidden="true"
                                    className="size-2 rounded-full"
                                    style={{
                                        background: truepeakExceeded
                                            ? 'var(--color-state-clip)'
                                            : 'var(--color-state-success)',
                                    }}
                                />
                            </span>
                        </DawHitArea>
                    </div>
                }
            >
                <Row justify="between">
                    <Row gap={1}>
                        <span
                            className="w-10 text-caption font-mono tabular-nums"
                            style={{
                                color: truepeakExceeded ? 'var(--color-state-clip)' : 'var(--color-text-primary)',
                            }}
                        >
                            {truepeakMax > -99 ? truepeakMax.toFixed(1) : '—'}
                        </span>
                        <DawPluginLed tone={truepeakExceeded ? 'danger' : 'neutral'} className="w-14 justify-center">
                            {truepeakExceeded ? 'Clip' : 'Clear'}
                        </DawPluginLed>
                    </Row>
                </Row>
            </MeterSection>
        </Grid>
    );
};

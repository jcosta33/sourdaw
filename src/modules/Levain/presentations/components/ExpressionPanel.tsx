import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';

import { type CcCurve, type ExpressionConfig, type LegatoConfig } from '../../models/LevainPatch';

type ExpressionPanelProps = {
    expression: ExpressionConfig;
    legato: LegatoConfig;
    onChangeExp: (partial: Partial<ExpressionConfig>) => void;
    onChangeLeg: (partial: Partial<LegatoConfig>) => void;
};

const CURVE_LABELS: Record<CcCurve, string> = {
    linear: 'Linear',
    's-curve': 'S-Curve',
    logarithmic: 'Logarithmic',
};

const DynamicsCurve = ({ curve }: { curve: CcCurve }): ReactElement => {
    const points = Array.from({ length: 101 }, (_, i) => {
        const x = i / 100;
        let y = x;
        if (curve === 's-curve') {
            y = x * x * (3 - 2 * x);
        } else if (curve === 'logarithmic') {
            y = Math.max(0, (Math.log(Math.max(0.01, x)) + 4.6) / 4.6);
        }
        return `${2 + x * 96},${98 - y * 96}`;
    }).join(' ');
    return (
        <div className="w-full rounded-md border border-border bg-surface-well p-2 text-text-secondary">
            <div role="img" aria-label={`CC1 dynamics response: ${CURVE_LABELS[curve]}, levels from pp to ff`}>
                <svg
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                    className="h-24 w-full @[40rem]/levain:h-40"
                >
                    <polyline
                        points={points}
                        fill="none"
                        stroke="var(--color-accent-amber)"
                        strokeWidth="2"
                        vectorEffect="non-scaling-stroke"
                    />
                </svg>
                <div aria-hidden="true" className="grid grid-cols-6 text-center text-caption">
                    {['pp', 'p', 'mp', 'mf', 'f', 'ff'].map((label) => (
                        <span key={label}>{label}</span>
                    ))}
                </div>
            </div>
        </div>
    );
};

export const ExpressionPanel = ({
    expression,
    legato,
    onChangeExp,
    onChangeLeg,
}: ExpressionPanelProps): ReactElement => {
    return (
        <Stack gap={3} className="w-full min-w-0">
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-label font-medium text-text-primary">Expression</span>
                <div className="flex flex-wrap gap-1">
                    {(['linear', 's-curve', 'logarithmic'] as const).map((c) => (
                        <DawPluginChip
                            key={c}
                            choice
                            active={expression.cc1Curve === c}
                            tone="amber"
                            size="xs"
                            caps={false}
                            className="whitespace-nowrap"
                            onClick={() => onChangeExp({ cc1Curve: c })}
                        >
                            {CURVE_LABELS[c]}
                        </DawPluginChip>
                    ))}
                </div>
                <DawPluginToggle
                    pressed={legato.enabled}
                    tone="mint"
                    size="xs"
                    caps={false}
                    className="whitespace-nowrap"
                    onClick={() => onChangeLeg({ enabled: !legato.enabled })}
                >
                    Legato {legato.enabled ? 'On' : 'Off'}
                </DawPluginToggle>
            </div>
            <div className="grid min-w-0 gap-3 @[48rem]/levain:grid-cols-2">
                <section aria-label="Dynamics" className="min-w-0">
                    <h3 className="text-label text-text-primary">CC1 → Dynamics</h3>
                    <DynamicsCurve curve={expression.cc1Curve} />
                    <Stack align="center" className="mt-2 w-fit">
                        <RotaryKnob
                            aria-label="Dynamic crossfade"
                            value={expression.dynamicCrossfadeTime}
                            onChange={(v) => onChangeExp({ dynamicCrossfadeTime: v })}
                            min={0.02}
                            max={0.3}
                            step={0.005}
                            defaultValue={0.1}
                            size="lg"
                            tone="amber"
                        />
                        <span className="text-caption text-text-secondary uppercase tracking-wider">Xfade</span>
                        <span className="text-caption text-text-primary tabular-nums">
                            {Math.round(expression.dynamicCrossfadeTime * 1000)}ms
                        </span>
                    </Stack>
                </section>
                <section aria-label="Vibrato" className="min-w-0">
                    <h3 className="text-label text-text-primary">Vibrato</h3>
                    <Row align="end" gap={2} className="flex-wrap">
                        <Stack align="center">
                            <RotaryKnob
                                aria-label="Vibrato depth"
                                value={expression.vibratoDepthMax}
                                onChange={(v) => onChangeExp({ vibratoDepthMax: v })}
                                min={0}
                                max={50}
                                step={1}
                                defaultValue={20}
                                size="lg"
                                tone="amber"
                            />
                            <span className="text-caption text-text-secondary uppercase tracking-wider">Vib Depth</span>
                            <span className="text-caption text-text-primary tabular-nums">
                                {expression.vibratoDepthMax.toFixed(0)}ct
                            </span>
                        </Stack>

                        {/* Rate Min/Max form an ordered pair (engine sweeps CC2 across
                        [rate_min, rate_max]); clamp each knob against the other at
                        the gesture receiver so an inverted range can never be
                        written — same normalize-on-receipt pattern as Transport's
                        setLoopRegion for loopStart/loopEnd. */}
                        <Stack align="center">
                            <RotaryKnob
                                aria-label="Vibrato rate minimum"
                                value={expression.vibratoRateMin}
                                onChange={(v) =>
                                    onChangeExp({ vibratoRateMin: Math.min(v, expression.vibratoRateMax) })
                                }
                                min={2}
                                max={7}
                                step={0.1}
                                defaultValue={4}
                                size="md"
                                tone="amber"
                            />
                            <span className="text-caption text-text-secondary uppercase tracking-wider">Rate Min</span>
                            <span className="text-caption text-text-primary tabular-nums">
                                {expression.vibratoRateMin.toFixed(1)}Hz
                            </span>
                        </Stack>
                        <Stack align="center">
                            <RotaryKnob
                                aria-label="Vibrato rate maximum"
                                value={expression.vibratoRateMax}
                                onChange={(v) =>
                                    onChangeExp({ vibratoRateMax: Math.max(v, expression.vibratoRateMin) })
                                }
                                min={2}
                                max={9}
                                step={0.1}
                                defaultValue={7}
                                size="md"
                                tone="amber"
                            />
                            <span className="text-caption text-text-secondary uppercase tracking-wider">Rate Max</span>
                            <span className="text-caption text-text-primary tabular-nums">
                                {expression.vibratoRateMax.toFixed(1)}Hz
                            </span>
                        </Stack>

                        <Stack align="center">
                            <RotaryKnob
                                aria-label="Vibrato onset delay"
                                value={expression.vibratoOnsetDelay}
                                onChange={(v) => onChangeExp({ vibratoOnsetDelay: v })}
                                min={0}
                                max={0.5}
                                step={0.01}
                                defaultValue={0.2}
                                size="md"
                                tone="amber"
                            />
                            <span className="text-caption text-text-secondary uppercase tracking-wider">Onset</span>
                            <span className="text-caption text-text-primary tabular-nums">
                                {Math.round(expression.vibratoOnsetDelay * 1000)}ms
                            </span>
                        </Stack>
                    </Row>
                </section>
            </div>
        </Stack>
    );
};

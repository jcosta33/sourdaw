import { type ReactElement, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { Slider } from '#/components/ui/slider';
import { cn } from '#/utils/Styles/cn';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { CRUST_OVERSAMPLE_FACTORS, type CrustPatch } from '../../models/CrustPatch';
import { getCrustPatchEffectiveAttackMs } from '../../models/getCrustEffectiveAttackMs';

import { CrustSatCurve } from './CrustSatCurve';

type Setter = <TKey extends keyof CrustPatch>(
    key: TKey,
    value: CrustPatch[TKey],
    transient?: boolean,
    recordingSample?: boolean
) => void;
type NumericControls = {
    gestureAuthority?: (key: keyof CrustPatch) => GestureAuthority;
    onCancel?: (key: keyof CrustPatch) => void;
};
type SectionProps = { patch: CrustPatch; setParam: Setter; sampleRate?: number } & NumericControls;

type Props = NumericControls & {
    patch: CrustPatch;
    setParam: Setter;
    sampleRate?: number;
    lufsIntegrated: number;
    lufsShortTerm: number;
    lufsMomentary: number;
    lra: number;
    truepeakMax: number;
    grDb: number;
};

// ── Shared primitives ─────────────────────────────────────────────────────────

const SectionLabel = ({ children }: { children: string }): ReactElement => (
    <div className="text-nano font-semibold text-muted-foreground uppercase tracking-widest mb-1.5">{children}</div>
);

function fmtKnob(v: number, unit?: string): string {
    if (unit === 'ms') {
        return `${Number(v.toFixed(1))} ms`;
    }
    if (unit === 'dB') {
        return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
    }
    if (unit === 'Hz') {
        return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${v.toFixed(0)}`;
    }
    if (unit === '%') {
        return `${Math.round(v)}%`;
    }
    return v.toFixed(1);
}

const Knob = ({
    value,
    onChange,
    label,
    min,
    max,
    step,
    unit,
    def,
    disabled = false,
    gestureAuthority,
    onGestureCancel,
}: {
    value: number;
    onChange: (v: number, transient?: boolean) => void;
    gestureAuthority?: GestureAuthority;
    onGestureCancel?: () => void;
    label: string;
    min: number;
    max: number;
    step: number;
    unit?: string;
    def: number;
    disabled?: boolean;
}): ReactElement => (
    <Stack align="center" gap={0.5}>
        <RotaryKnob
            aria-label={label}
            value={value}
            onChange={onChange}
            disabled={disabled}
            gestureAuthority={gestureAuthority}
            onGestureCancel={onGestureCancel}
            min={min}
            max={max}
            step={step}
            defaultValue={def}
            size="sm"
            tone="copper"
        />
        <span className={cn(unit === 'ms' ? 'text-micro' : 'text-nano', 'text-muted-foreground leading-none')}>
            {label}
        </span>
        {unit !== undefined ? (
            <span className={cn(unit === 'ms' ? 'text-micro' : 'text-[6px]', 'font-mono text-muted-foreground')}>
                {fmtKnob(value, unit)}
            </span>
        ) : null}
    </Stack>
);

const AutoKnob = ({
    auto,
    effectiveValue,
    onAutoChange,
    value,
    onChange,
    label,
    min,
    max,
    step,
    def,
    toggleId,
    zeroMeansAuto = false,
    gestureAuthority,
    onGestureCancel,
}: {
    auto: boolean;
    effectiveValue?: number;
    onAutoChange: (auto: boolean) => void;
    value: number;
    onChange: (v: number, transient?: boolean) => void;
    gestureAuthority?: GestureAuthority;
    onGestureCancel?: () => void;
    label: string;
    min: number;
    max: number;
    step: number;
    def: number;
    toggleId: string;
    zeroMeansAuto?: boolean;
}): ReactElement => {
    let readout = fmtKnob(value, 'ms');
    if (zeroMeansAuto && value === 0) {
        readout = 'Auto (0 ms)';
    }
    if (auto) {
        readout = 'Auto';
    }

    return (
        <Stack align="center" gap={0.5}>
            <RotaryKnob
                aria-label={label}
                value={value}
                onChange={onChange}
                gestureAuthority={gestureAuthority}
                onGestureCancel={onGestureCancel}
                min={min}
                max={max}
                step={step}
                defaultValue={def}
                size="sm"
                tone="copper"
            />
            <span className="text-micro text-muted-foreground leading-none">{label}</span>
            <span className="text-micro font-mono text-muted-foreground">{readout}</span>
            {!auto && effectiveValue !== undefined && fmtKnob(effectiveValue, 'ms') !== fmtKnob(value, 'ms') ? (
                <span className="text-micro font-mono text-muted-foreground">
                    Effective {fmtKnob(effectiveValue, 'ms')}
                </span>
            ) : null}
            <DawPluginToggle
                id={toggleId}
                pressed={auto}
                tone="steel"
                size="xs"
                onLabel="AUTO"
                offLabel="AUTO"
                role="switch"
                aria-checked={auto}
                aria-label={`${label} auto`}
                onClick={() => onAutoChange(!auto)}
            />
        </Stack>
    );
};

const SliderRow = ({
    label,
    value,
    min,
    max,
    onChange,
    gestureAuthority,
    onCancel,
}: {
    label: string;
    value: number;
    min: number;
    max: number;
    onChange: (value: number, transient?: boolean, recordingSample?: boolean) => void;
    gestureAuthority?: GestureAuthority;
    onCancel?: () => void;
}): ReactElement => {
    const acceptingEditsRef = useRef(false);
    const hasUnfinishedPreviewRef = useRef(false);
    const cancelPreview = useEffectEvent(() => onCancel?.());

    useLayoutEffect(() => {
        acceptingEditsRef.current = true;
        return () => {
            // The shared slider settles in passive cleanup. Retire this preview
            // first so switching sections cannot commit it as a real edit.
            acceptingEditsRef.current = false;
            if (hasUnfinishedPreviewRef.current) {
                hasUnfinishedPreviewRef.current = false;
                cancelPreview();
            }
        };
    }, []);

    return (
        <Row gap={2}>
            <span className="w-14 shrink-0 text-nano text-muted-foreground">{label}</span>
            <Slider
                value={[value]}
                min={min}
                max={max}
                step={1}
                className="flex-1"
                aria-label={label}
                onPointerDown={() => gestureAuthority?.acquire(() => undefined)}
                onKeyDownCapture={(event) => {
                    if (
                        [
                            'ArrowUp',
                            'ArrowDown',
                            'ArrowLeft',
                            'ArrowRight',
                            'Home',
                            'End',
                            'PageUp',
                            'PageDown',
                        ].includes(event.key)
                    ) {
                        gestureAuthority?.acquire(() => undefined);
                    }
                }}
                onPointerCancel={onCancel}
                onValueCommit={(values) => {
                    const next = values[0];
                    if (next !== undefined && (acceptingEditsRef.current || !onCancel)) {
                        hasUnfinishedPreviewRef.current = false;
                        onChange(next, false, false);
                    }
                }}
                onValueChange={(values) => {
                    const nextValue = values[0];
                    if (nextValue !== undefined) {
                        hasUnfinishedPreviewRef.current = true;
                        onChange(nextValue, true);
                    }
                }}
            />
            <span className="w-8 shrink-0 text-right text-nano font-mono text-muted-foreground">{value}%</span>
        </Row>
    );
};

// ── Algorithm data ────────────────────────────────────────────────────────────

const SAT_ALGORITHMS = ['soft', 'hard', 'tape', 'tube', 'fold'] as const;
const SAT_ALGORITHM_LABELS: Record<(typeof SAT_ALGORITHMS)[number], string> = {
    soft: 'Soft',
    hard: 'Hard',
    tape: 'Tape',
    tube: 'Tube',
    fold: 'Fold',
};

const ChannelLinkControls = ({ patch, setParam, gestureAuthority, onCancel }: SectionProps): ReactElement => (
    <Stack gap={1}>
        <SliderRow
            label="Link Trans"
            value={patch.channelLinkTransient}
            min={0}
            max={100}
            gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.channelLinkTransient)}
            onCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.channelLinkTransient) : undefined}
            onChange={(value, transient, recordingSample) =>
                setParam(CRUST_PARAM_IDS.channelLinkTransient, value, transient, recordingSample)
            }
        />
        <SliderRow
            label="Link Rel"
            value={patch.channelLinkRelease}
            min={0}
            max={100}
            gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.channelLinkRelease)}
            onCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.channelLinkRelease) : undefined}
            onChange={(value, transient, recordingSample) =>
                setParam(CRUST_PARAM_IDS.channelLinkRelease, value, transient, recordingSample)
            }
        />
    </Stack>
);

const SidechainHighPass = ({ patch, setParam, gestureAuthority, onCancel }: SectionProps): ReactElement => (
    <div>
        <SectionLabel>SC HPF</SectionLabel>
        <Row gap={1}>
            <DawPluginToggle
                id="crust-sc-hpf"
                pressed={patch.scHpfEnabled}
                tone="steel"
                size="xs"
                role="switch"
                aria-checked={patch.scHpfEnabled}
                aria-label="Sidechain HPF"
                onClick={() => setParam(CRUST_PARAM_IDS.scHpfEnabled, !patch.scHpfEnabled)}
            />
            {patch.scHpfEnabled ? (
                <Knob
                    value={patch.scHpfFreq}
                    gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.scHpfFreq)}
                    onGestureCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.scHpfFreq) : undefined}
                    onChange={(v, transient) => setParam(CRUST_PARAM_IDS.scHpfFreq, v, transient)}
                    label="HPF"
                    min={20}
                    max={200}
                    step={1}
                    unit="Hz"
                    def={60}
                />
            ) : null}
        </Row>
    </div>
);

const LimiterControls = ({ patch, setParam, sampleRate, gestureAuthority, onCancel }: SectionProps): ReactElement => (
    <Grid gap={2} className="items-start @3xl:grid-cols-2">
        {/* Timing knobs */}
        <Row align="end" wrap gap={2}>
            <Knob
                value={patch.lookahead}
                gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.lookahead)}
                onGestureCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.lookahead) : undefined}
                onChange={(v, transient) => setParam(CRUST_PARAM_IDS.lookahead, v, transient)}
                label="Lookahead"
                min={0}
                max={10}
                step={0.1}
                unit="ms"
                def={2}
            />
            <AutoKnob
                auto={patch.attackAuto}
                effectiveValue={getCrustPatchEffectiveAttackMs(patch, sampleRate)}
                onAutoChange={(auto) => setParam(CRUST_PARAM_IDS.attackAuto, auto)}
                value={patch.attack}
                gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.attack)}
                onGestureCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.attack) : undefined}
                onChange={(v, transient) => setParam(CRUST_PARAM_IDS.attack, v, transient)}
                label="Attack"
                min={0}
                max={100}
                step={0.5}
                def={0}
                toggleId="crust-attack-auto"
            />
            <AutoKnob
                auto={patch.releaseAuto}
                onAutoChange={(auto) => setParam(CRUST_PARAM_IDS.releaseAuto, auto)}
                value={patch.release}
                gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.release)}
                onGestureCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.release) : undefined}
                onChange={(v, transient) => setParam(CRUST_PARAM_IDS.release, v, transient)}
                label="Release"
                min={0}
                max={1000}
                step={5}
                def={0}
                toggleId="crust-release-auto"
                zeroMeansAuto
            />
        </Row>

        <Stack gap={2}>
            <ChannelLinkControls
                patch={patch}
                setParam={setParam}
                gestureAuthority={gestureAuthority}
                onCancel={onCancel}
            />

            <div>
                <SectionLabel>Oversampling</SectionLabel>
                <Row align="stretch" wrap gap={1}>
                    {CRUST_OVERSAMPLE_FACTORS.map((option) => (
                        <DawPluginChip
                            key={option}
                            choice
                            active={patch.oversampling === option}
                            tone="copper"
                            size="xs"
                            onClick={() => setParam(CRUST_PARAM_IDS.oversampling, option)}
                        >
                            {option === 1 ? 'OS off' : `${option}×`}
                        </DawPluginChip>
                    ))}
                </Row>
            </div>

            <SidechainHighPass
                patch={patch}
                setParam={setParam}
                gestureAuthority={gestureAuthority}
                onCancel={onCancel}
            />
        </Stack>
    </Grid>
);

const SaturationControls = ({ patch, setParam, gestureAuthority, onCancel }: SectionProps): ReactElement => (
    <DawPluginSectionCard
        title="Saturation"
        detailMode="badge"
        detail={
            <DawPluginToggle
                id="crust-sat-enabled"
                pressed={patch.satEnabled}
                tone="amber"
                size="xs"
                role="switch"
                aria-checked={patch.satEnabled}
                aria-label="Saturation"
                onClick={() => setParam(CRUST_PARAM_IDS.satEnabled, !patch.satEnabled)}
            />
        }
        className="shrink-0 rounded-[14px] border border-white/8 bg-[linear-gradient(180deg,rgba(212,136,58,0.12),rgba(0,0,0,0.18))] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] @3xl:grid @3xl:grid-cols-[auto_minmax(0,1fr)] @3xl:items-center @3xl:gap-2 @3xl:p-2"
        titleClassName="text-[var(--color-accent-copper)]"
    >
        <Row wrap gap={2}>
            <Row align="stretch" wrap gap={0.5}>
                {SAT_ALGORITHMS.map((a) => (
                    <DawPluginChip
                        key={a}
                        choice
                        active={patch.satAlgorithm === a}
                        tone="amber"
                        size="xs"
                        onClick={() => setParam(CRUST_PARAM_IDS.satAlgorithm, a)}
                        disabled={!patch.satEnabled}
                        aria-pressed={patch.satAlgorithm === a}
                    >
                        {SAT_ALGORITHM_LABELS[a]}
                    </DawPluginChip>
                ))}
            </Row>

            <div
                className={cn(patch.satEnabled ? null : 'pointer-events-none opacity-40')}
                aria-hidden={!patch.satEnabled}
            >
                <CrustSatCurve algorithm={patch.satAlgorithm} drive={patch.satDrive} />
            </div>

            <Row align="stretch" gap={2}>
                <Stack align="center" gap={0.5}>
                    <Knob
                        value={patch.satDrive}
                        gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.satDrive)}
                        onGestureCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.satDrive) : undefined}
                        onChange={(v, transient) => setParam(CRUST_PARAM_IDS.satDrive, v, transient)}
                        label="Drive"
                        min={0}
                        max={18}
                        step={0.1}
                        unit="dB"
                        def={0}
                        disabled={!patch.satEnabled}
                    />
                    {patch.satEnabled && patch.satDrive > 6 ? (
                        <span className="text-[6px] font-bold text-[var(--color-state-danger)]">HOT</span>
                    ) : null}
                </Stack>
                <Knob
                    value={patch.satMix}
                    gestureAuthority={gestureAuthority?.(CRUST_PARAM_IDS.satMix)}
                    onGestureCancel={onCancel ? () => onCancel(CRUST_PARAM_IDS.satMix) : undefined}
                    onChange={(v, transient) => setParam(CRUST_PARAM_IDS.satMix, v, transient)}
                    label="Mix"
                    min={0}
                    max={100}
                    step={1}
                    unit="%"
                    def={0}
                    disabled={!patch.satEnabled}
                />
            </Row>
        </Row>
    </DawPluginSectionCard>
);

const LoudnessStatistics = ({
    lufsIntegrated,
    lufsShortTerm,
    lufsMomentary,
    lra,
    truepeakMax,
    grDb,
}: {
    lufsIntegrated: number;
    lufsShortTerm: number;
    lufsMomentary: number;
    lra: number;
    truepeakMax: number;
    grDb: number;
}): ReactElement => {
    const rows: [string, string][] = [
        ['Integrated', `${lufsIntegrated.toFixed(1)} LUFS`],
        ['ST Live', `${lufsShortTerm.toFixed(1)} LUFS`],
        ['MOM Live', `${lufsMomentary.toFixed(1)} LUFS`],
        ['LRA', `${lra.toFixed(1)} LU`],
        ['TP Max', `${truepeakMax.toFixed(1)} dBTP`],
        ['GR Live', `${grDb.toFixed(1)} dB`],
    ];
    return (
        <Grid cols={2} gapX={3} gapY={0.5} className="shrink-0" aria-label="Loudness statistics" role="group">
            {rows.map(([label, value]) => (
                <DawReadoutRow
                    key={label}
                    label={label}
                    value={value}
                    className="min-w-0 flex-wrap gap-x-2 gap-y-0"
                    labelClassName="text-nano text-muted-foreground"
                    valueClassName="text-micro text-foreground tabular-nums"
                />
            ))}
        </Grid>
    );
};

const SECTIONS = ['Limiter', 'Saturation', 'Loudness'] as const;
type CrustSection = (typeof SECTIONS)[number];

const SECTION_CONTROLS = {
    Limiter: LimiterControls,
    Saturation: SaturationControls,
    Loudness: LoudnessStatistics,
} satisfies Record<CrustSection, (props: Props) => ReactElement>;

export const CrustControlZone = (props: Props): ReactElement => {
    const [section, setSection] = useState<CrustSection>('Limiter');
    const selectorId = useId();
    const sectionId = useId();
    const SectionControls = SECTION_CONTROLS[section];

    return (
        <Stack gap={2} className="crust-window min-w-0 p-2">
            <Row gap={2} wrap>
                <label htmlFor={selectorId} className="text-caption text-muted-foreground">
                    Crust section
                </label>
                <DawCompactSelect
                    id={selectorId}
                    className="min-w-32"
                    aria-controls={sectionId}
                    value={section}
                    onChange={(event) => {
                        const selected = SECTIONS.find((name) => name === event.currentTarget.value);
                        if (selected) {
                            setSection(selected);
                        }
                    }}
                >
                    {SECTIONS.map((name) => (
                        <option key={name} value={name}>
                            {name}
                        </option>
                    ))}
                </DawCompactSelect>
            </Row>
            <section id={sectionId} aria-label={section}>
                <SectionControls {...props} />
            </section>
        </Stack>
    );
};

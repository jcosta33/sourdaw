import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';

import { type BacteriaConvolutionIr, type BacteriaPatch } from '../../models/BacteriaPatch';
import { type BacteriaState } from '../../stores/bacteriaStore';
import { BACTERIA_PRESETS } from '../../useCases/bacteriaPresets';
import { BandStrip } from '../components/BandStrip';

export const TASKS = ['Morph', 'Bands', 'Split', 'Route', 'Mod'] as const;
export type Task = (typeof TASKS)[number];

export const EFFECT_MODULES = [
    { id: 'distortion', label: 'Drive', hint: 'Clip, fold, or scrape the active band.' },
    { id: 'filter', label: 'Filter', hint: 'Tilt the broth with resonant cuts.' },
    { id: 'chorus', label: 'Chorus', hint: 'Spread and sway the band.' },
    { id: 'phaser', label: 'Phaser', hint: 'Sweep notches through the smear.' },
    { id: 'granular', label: 'Granular', hint: 'Shred the input into grains.' },
    { id: 'spectral', label: 'Spectral', hint: 'Blur the spectrum into fog.' },
    { id: 'freqShift', label: 'Shift', hint: 'Offset partials off the center line.' },
    { id: 'lofi', label: 'Lo-Fi', hint: 'Crunch codec edges and clock scars.' },
    { id: 'convolution', label: 'Body', hint: 'Inject resonance and strange space.' },
] as const;

export const DISTORTION_MODES = [
    'soft-clip',
    'hard-clip',
    'foldback',
    'wavefold',
    'bitcrush',
    'tube',
    'breakdown',
    'smudge',
    'custom',
] as const;
export const DISTORTION_MODE_LABELS: Record<(typeof DISTORTION_MODES)[number], string> = {
    'soft-clip': 'Soft clip',
    'hard-clip': 'Hard clip',
    foldback: 'Foldback',
    wavefold: 'Wavefold',
    bitcrush: 'Bitcrush',
    tube: 'Tube',
    breakdown: 'Breakdown',
    smudge: 'Smudge',
    custom: 'Custom',
};
export const FILTER_MODES = ['lowpass', 'highpass', 'bandpass', 'notch', 'formant', 'comb'] as const;
export const FILTER_MODE_LABELS: Record<(typeof FILTER_MODES)[number], string> = {
    lowpass: 'Lowpass',
    highpass: 'Highpass',
    bandpass: 'Bandpass',
    notch: 'Notch',
    formant: 'Formant',
    comb: 'Comb',
};
export const BODY_CHOICES = [
    { id: '', label: 'None' },
    { id: 'ceramic', label: 'Ceramic' },
    { id: 'wood', label: 'Wood' },
    { id: 'metal', label: 'Metal' },
    { id: 'spring', label: 'Spring' },
] as const satisfies ReadonlyArray<{ id: BacteriaConvolutionIr; label: string }>;
export const ROUTING_MODES = ['serial', 'parallel', 'mid-side'] as const;
export const ROUTING_MODE_LABELS: Record<(typeof ROUTING_MODES)[number], string> = {
    serial: 'Serial',
    parallel: 'Parallel',
    'mid-side': 'Mid/side',
};

export function formatValue(v: number, unit: string): string {
    if (unit === 'dB') {
        return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
    }
    if (unit === 'ms') {
        if (v < 1) {
            return `${(v * 1000).toFixed(0)}µs`;
        }

        if (v >= 1000) {
            return `${(v / 1000).toFixed(1)}s`;
        }

        return `${v.toFixed(0)}ms`;
    }
    if (unit === 'Hz') {
        if (v >= 1000) {
            return `${(v / 1000).toFixed(1)}k`;
        }

        return `${v.toFixed(0)}`;
    }
    if (unit === '%') {
        return `${v.toFixed(0)}%`;
    }
    if (unit === 'st') {
        return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
    }

    return `${v.toFixed(2)}`;
}

export function getPresetCategories(): string[] {
    const categories = ['All', ...new Set(BACTERIA_PRESETS.map((preset) => preset.category))];
    return categories;
}

export function getModuleMeta(moduleId: string) {
    const moduleMeta = EFFECT_MODULES.find((module) => module.id === moduleId);
    if (moduleMeta) {
        return moduleMeta;
    }

    return EFFECT_MODULES[0];
}

export type BacteriaBand = BacteriaPatch['bands'][number];

/**
 * Keys of `T` whose value is a `number`. Every K knob writes a numeric scalar,
 * so the writable key set is exactly the numeric keys — this both removes the
 * old unsound value cast (the value is provably assignable to `T[K]`) and
 * keeps boolean/string/enum fields out of a knob's reach at compile time.
 */
type NumericKeys<TObj> = { [TProp in keyof TObj]: TObj[TProp] extends number ? TProp : never }[keyof TObj];

export type NumericGlobalKey = NumericKeys<BacteriaPatch>;
export type NumericBandKey = NumericKeys<BacteriaBand>;

/** Boolean-typed band fields BandStrip toggles via a numeric 0/1 payload. */
const BAND_BOOLEAN_KEYS = ['solo', 'mute'] as const;
type BandBooleanKey = (typeof BAND_BOOLEAN_KEYS)[number];

export function isBandBooleanKey(key: keyof BacteriaBand): key is BandBooleanKey {
    return (BAND_BOOLEAN_KEYS as readonly string[]).includes(key);
}

type KnobChromeProps = {
    v: number;
    label: string;
    min: number;
    max: number;
    step: number;
    def: number;
    unit?: string;
};

/**
 * Knob props as a discriminated union over the write path.
 *
 *  - Global variant (no `onBandChange`): `k` must be a numeric *global* key and
 *    the change is routed to the supplied global action.
 *  - Band variant (`onBandChange` present): `k` must be a numeric *band* key and
 *    the only write path is the supplied band action.
 *
 * Because each variant pins `k` to the matching numeric key set, a band key
 * cannot be supplied to the global variant — so a band param can never reach
 * the global action, and the change value needs no cast (it is provably a
 * `number` assignable to the field). This removes the previous unsound-cast
 * escapes and the unguarded band→global fallback at the same time.
 */
type KGlobalProps = KnobChromeProps & {
    k: NumericGlobalKey;
    onGlobalChange: (key: NumericGlobalKey, value: number) => void;
    onBandChange?: undefined;
};

type KBandProps = KnobChromeProps & {
    k: NumericBandKey;
    onBandChange: (key: NumericBandKey, value: number) => void;
    onGlobalChange?: undefined;
};

type KProps = KGlobalProps | KBandProps;

export const K = (props: KProps): ReactElement => {
    const { v, label, min, max, step, def, unit } = props;
    let onChange: (value: number) => void;
    if (props.onBandChange === undefined) {
        const { k, onGlobalChange } = props;
        onChange = (value: number) => onGlobalChange(k, value);
    } else {
        const { k, onBandChange } = props;
        onChange = (value: number) => onBandChange(k, value);
    }

    return (
        <Stack align="center" gap={1} className="min-w-[58px]">
            <RotaryKnob
                value={v}
                onChange={onChange}
                min={min}
                max={max}
                step={step}
                defaultValue={def}
                size="sm"
                tone="mint"
                aria-label={label}
            />
            <span className="text-micro leading-none text-muted-foreground">{label}</span>
            {unit ? <span className="font-mono text-nano text-muted-foreground">{formatValue(v, unit)}</span> : null}
        </Stack>
    );
};

export const SectionHeader = ({
    eyebrow,
    title,
    description,
    detail,
}: {
    eyebrow: string;
    title: string;
    description: string;
    detail?: string;
}): ReactElement => (
    <Row align="start" justify="between" gap={3}>
        <Stack gap={1}>
            <div className="text-micro font-semibold uppercase tracking-[0.28em] text-[var(--color-accent-mint)]">
                {eyebrow}
            </div>
            <div className="text-[13px] font-semibold tracking-[0.02em] text-foreground">{title}</div>
            <span className="sr-only">{description}</span>
        </Stack>
        {detail ? (
            <DawPluginLed tone="mint" className="shrink-0">
                {detail}
            </DawPluginLed>
        ) : null}
    </Row>
);

export const BChip = ({
    active,
    size = 'sm',
    className,
    children,
    ...props
}: React.ComponentProps<typeof DawPluginChip>): ReactElement => (
    <DawPluginChip active={active} tone="mint" size={size} className={className} {...props}>
        {children}
    </DawPluginChip>
);

export const MetricCell = ({ label, value }: { label: string; value: string }): ReactElement => (
    <Stack gap={1} className="bacteria-window min-w-0 px-2 py-2">
        <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">{label}</span>
        <span className="font-mono text-[12px] wrap-anywhere text-foreground">{value}</span>
    </Stack>
);

export const BandMeters = ({ state }: { state: BacteriaState }): ReactElement => (
    <Stack gap={2} className="bacteria-window px-3 py-2">
        <Row justify="between" gap={2}>
            <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Band energy</span>
            <span className="text-micro text-muted-foreground">{state.patch.bandCount} active lanes</span>
        </Row>
        <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,5rem),1fr))]">
            {Array.from({ length: state.patch.bandCount }, (_, index) => {
                const level = Math.max(0, Math.min(1, ((state.bandLevels[index] ?? -60) + 60) / 60));
                return (
                    <Stack key={index} gap={1} grow className="min-w-0">
                        <div className="h-2 overflow-hidden rounded-full bg-black/40">
                            <div
                                className="h-full rounded-full bg-[linear-gradient(90deg,var(--color-accent-mint),var(--color-accent-cyan),var(--color-accent-lavender))]"
                                style={{ width: `${Math.max(6, level * 100)}%` }}
                            />
                        </div>
                        <Row justify="between" gap={2} className="text-micro text-muted-foreground">
                            <span>B{index + 1}</span>
                            <span className="font-mono">{formatValue(state.bandLevels[index] ?? -100, 'dB')}</span>
                        </Row>
                    </Stack>
                );
            })}
        </Grid>
    </Stack>
);

type BandStripsProps = {
    state: BacteriaState;
    onSelectBand: (index: number) => void;
    onParamChange: (bandIndex: number, key: string, value: number) => void;
};

/**
 * The band strips for the lanes the patch actually carries. A bandCount that
 * names a lane with no stored band skips that strip rather than rendering the
 * previous panel's non-null assertion.
 */
export const BandStrips = ({ state, onSelectBand, onParamChange }: BandStripsProps): ReactElement => (
    <Row role="grid" aria-label="Bands" wrap gap={2}>
        {getVisibleBands(state).map(({ index, band }) => (
            <BandStrip
                key={index}
                index={index}
                band={band}
                isActive={state.activeBand === index}
                onSelect={() => onSelectBand(index)}
                onParamChange={(key, value) => onParamChange(index, key, value)}
            />
        ))}
    </Row>
);

type IndexedBand = { index: number; band: BacteriaBand };

function getVisibleBands(state: BacteriaState): IndexedBand[] {
    const bands: IndexedBand[] = [];
    for (let index = 0; index < state.patch.bandCount; index += 1) {
        const band = state.patch.bands[index];
        if (band !== undefined) {
            bands.push({ index, band });
        }
    }

    return bands;
}

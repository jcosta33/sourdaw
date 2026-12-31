import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';

import {
    type BacteriaConvolutionIr,
    type BacteriaDistortionMode,
    type BacteriaFilterMode,
    type BacteriaPatch,
} from '../../models/BacteriaPatch';
import { type BacteriaState } from '../../stores/bacteriaStore';
import { BandStrip } from '../components/BandStrip';

export const EFFECT_MODULES = [
    { id: 'distortion', label: 'Drive' },
    { id: 'filter', label: 'Filter' },
    { id: 'chorus', label: 'Chorus' },
    { id: 'phaser', label: 'Phaser' },
    { id: 'granular', label: 'Granular' },
    { id: 'spectral', label: 'Spectral' },
    { id: 'freqShift', label: 'Shift' },
    { id: 'lofi', label: 'Lo-Fi' },
    { id: 'convolution', label: 'Body' },
] as const;

const SOFT_CLIP_NOTE = 'Sounds like Soft clip for now.';
const CUSTOM_NOTE = 'Plays the Drive curve from Shapes. Sounds like Soft clip until you draw one.';

export const DISTORTION_CHOICES = [
    { id: 'soft-clip', label: 'Soft clip' },
    { id: 'hard-clip', label: 'Hard clip' },
    { id: 'foldback', label: 'Foldback' },
    { id: 'wavefold', label: 'Wavefold' },
    { id: 'bitcrush', label: 'Bitcrush' },
    { id: 'tube', label: 'Tube' },
    { id: 'breakdown', label: 'Breakdown', note: SOFT_CLIP_NOTE },
    { id: 'smudge', label: 'Smudge' },
    { id: 'custom', label: 'Custom', note: CUSTOM_NOTE },
] as const satisfies ReadonlyArray<{ id: BacteriaDistortionMode; label: string; note?: string }>;
export const FILTER_CHOICES = [
    { id: 'lowpass', label: 'Lowpass' },
    { id: 'highpass', label: 'Highpass' },
    { id: 'bandpass', label: 'Bandpass' },
    { id: 'notch', label: 'Notch' },
    { id: 'formant', label: 'Formant' },
    { id: 'comb', label: 'Comb' },
] as const satisfies ReadonlyArray<{ id: BacteriaFilterMode; label: string }>;
export const BODY_CHOICES = [
    { id: '', label: 'None' },
    { id: 'ceramic', label: 'Ceramic' },
    { id: 'wood', label: 'Wood' },
    { id: 'metal', label: 'Metal' },
    { id: 'spring', label: 'Spring' },
] as const satisfies ReadonlyArray<{ id: BacteriaConvolutionIr; label: string }>;
export const ROUTING_MODES = ['serial', 'parallel', 'mid-side'] as const;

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

    return `${v.toFixed(2)}`;
}

export function getModuleMeta(moduleId: string) {
    const moduleMeta = EFFECT_MODULES.find((module) => module.id === moduleId);
    if (moduleMeta) {
        return moduleMeta;
    }

    return EFFECT_MODULES[0];
}

export type BacteriaBand = BacteriaPatch['bands'][number];

/** Keys of `T` whose value is a `number`, which keeps every other field out of a knob's reach. */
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

/** `k` is a numeric key of the whole patch, so no band value can reach the device-wide write. */
type KProps = KnobChromeProps & {
    k: NumericGlobalKey;
    onGlobalChange: (key: NumericGlobalKey, value: number) => void;
};

export const K = ({ v, k, label, min, max, step, def, unit, onGlobalChange }: KProps): ReactElement => {
    return (
        <Stack align="center" gap={1} className="min-w-[58px]">
            <RotaryKnob
                value={v}
                onChange={(value) => onGlobalChange(k, value)}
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

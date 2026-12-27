import { type ReactElement, useEffect, useId, useRef, useState, useTransition } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type BacteriaConvolutionIr, type BacteriaPatch } from '../../models/BacteriaPatch';
import {
    bacteriaStore,
    type BacteriaState,
    getBacteriaState,
    setBacteriaActiveBand,
    setBacteriaActiveModule,
} from '../../stores/bacteriaStore';
import { applyBacteriaMorphWithAudio } from '../../useCases/bacteriaParamBridge/applyBacteriaMorph';
import { captureBacteriaSnapshot } from '../../useCases/bacteriaParamBridge/captureBacteriaSnapshot';
import { chooseBacteriaBodyWithAudio } from '../../useCases/bacteriaParamBridge/chooseBacteriaBodyWithAudio';
import { selectBacteriaFactoryPreset } from '../../useCases/bacteriaParamBridge/selectBacteriaFactoryPreset';
import { setBacteriaBandParamWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio';
import { setBacteriaModAssignmentsWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaModAssignmentsWithAudio';
import { setBacteriaParamWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaParamWithAudio';
import { BACTERIA_PRESETS } from '../../useCases/bacteriaPresets';
import { hydrateBacteriaPatchFromProject } from '../../useCases/hydrateBacteriaPatchFromProject';
import { BandStrip } from '../components/BandStrip';
import { BezierLfoEditor } from '../components/BezierLfoEditor';
import { CrossoverDisplay } from '../components/CrossoverDisplay';
import { FitRendererWidth } from '../components/FitRendererWidth';
import { ModulationDock } from '../components/ModulationDock';
import { NodeGraphEditor } from '../components/NodeGraphEditor';
import { SpectralBinEditor } from '../components/SpectralBinEditor';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { StepSequencerEditor } from '../components/StepSequencerEditor';
import { WaveshaperEditor } from '../components/WaveshaperEditor';
import { XYMorphPad } from '../components/XYMorphPad';

import { BacteriaInputGainKnob } from './BacteriaInputGainKnob';
import { BacteriaMixKnob } from './BacteriaMixKnob';

const TASKS = ['Morph', 'Bands', 'Split', 'Route', 'Mod'] as const;
type Task = (typeof TASKS)[number];

const EFFECT_MODULES = [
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

const DISTORTION_MODES = [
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
const FILTER_MODES = ['lowpass', 'highpass', 'bandpass', 'notch', 'formant', 'comb'] as const;
const BODY_CHOICES = [
    { id: '', label: 'None' },
    { id: 'ceramic', label: 'Ceramic' },
    { id: 'wood', label: 'Wood' },
    { id: 'metal', label: 'Metal' },
    { id: 'spring', label: 'Spring' },
] as const satisfies ReadonlyArray<{ id: BacteriaConvolutionIr; label: string }>;
const ROUTING_MODES = ['serial', 'parallel', 'mid-side'] as const;

function formatValue(v: number, unit: string): string {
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

function getPresetCategories(): string[] {
    const categories = ['All', ...new Set(BACTERIA_PRESETS.map((preset) => preset.category))];
    return categories;
}

function getModuleMeta(moduleId: string) {
    const moduleMeta = EFFECT_MODULES.find((module) => module.id === moduleId);
    if (moduleMeta) {
        return moduleMeta;
    }

    return EFFECT_MODULES[0];
}

type BacteriaBand = BacteriaPatch['bands'][number];

/**
 * Keys of `T` whose value is a `number`. Every K knob writes a numeric scalar,
 * so the writable key set is exactly the numeric keys — this both removes the
 * old unsound value cast (the value is provably assignable to `T[K]`) and
 * keeps boolean/string/enum fields out of a knob's reach at compile time.
 */
type NumericKeys<TObj> = { [TProp in keyof TObj]: TObj[TProp] extends number ? TProp : never }[keyof TObj];

type NumericGlobalKey = NumericKeys<BacteriaPatch>;
type NumericBandKey = NumericKeys<BacteriaBand>;

/**
 * Write a numeric global param. The key is constrained to the global patch's
 * numeric keys, so a band key cannot be passed here and the value needs no cast.
 */
function setGlobalParam(deviceId: string, key: NumericGlobalKey, value: number): void {
    setBacteriaParamWithAudio(deviceId, key, value);
}

/** Boolean-typed band fields BandStrip toggles via a numeric 0/1 payload. */
const BAND_BOOLEAN_KEYS = ['solo', 'mute'] as const;
type BandBooleanKey = (typeof BAND_BOOLEAN_KEYS)[number];

function isBandBooleanKey(key: keyof BacteriaBand): key is BandBooleanKey {
    return (BAND_BOOLEAN_KEYS as readonly string[]).includes(key);
}

/**
 * Route a BandStrip param change to the typed band write. BandStrip's contract
 * is `(key: string, value: number)` — it encodes the boolean solo/mute fields
 * as 0/1 — so this boundary decodes those back to `boolean` and forwards the
 * rest as numeric. Each branch hands a value whose type matches the field, so
 * no unsound value cast is needed.
 */
function setBandParamFromStrip(deviceId: string, bandIndex: number, key: string, value: number): void {
    const bandKey = key as keyof BacteriaBand;
    if (isBandBooleanKey(bandKey)) {
        setBacteriaBandParamWithAudio(deviceId, bandIndex, bandKey, value !== 0);
        return;
    }
    setBacteriaBandParamWithAudio(deviceId, bandIndex, bandKey as NumericBandKey, value);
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
 *    the change is routed to `setGlobalParam`.
 *  - Band variant (`onBandChange` present): `k` must be a numeric *band* key and
 *    the only write path is the supplied `onBandChange`.
 *
 * Because each variant pins `k` to the matching numeric key set, a band key
 * cannot be supplied to the global variant — so a band param can never reach
 * `setGlobalParam`, and the change value needs no cast (it is provably a
 * `number` assignable to the field). This removes the previous unsound-cast
 * escapes and the unguarded band→global fallback at the same time.
 */
type KGlobalProps = KnobChromeProps & {
    deviceId: string;
    k: NumericGlobalKey;
    onBandChange?: undefined;
};

type KBandProps = KnobChromeProps & {
    k: NumericBandKey;
    onBandChange: (key: NumericBandKey, value: number) => void;
};

type KProps = KGlobalProps | KBandProps;

const K = (props: KProps): ReactElement => {
    const { v, label, min, max, step, def, unit } = props;
    const onChange =
        props.onBandChange === undefined
            ? (value: number) => setGlobalParam(props.deviceId, props.k, value)
            : (value: number) => props.onBandChange(props.k, value);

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

const SectionHeader = ({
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

const BChip = ({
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

const MetricCell = ({ label, value }: { label: string; value: string }): ReactElement => (
    <Stack gap={1} className="bacteria-window min-w-0 px-2 py-2">
        <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">{label}</span>
        <span className="font-mono text-[12px] wrap-anywhere text-foreground">{value}</span>
    </Stack>
);

const BandMeters = ({ state }: { state: BacteriaState }): ReactElement => (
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

const PresetRail = ({
    deviceId,
    state,
    query,
    category,
    onCategoryChange,
    onSelect,
    pickerId,
    onDismiss,
}: {
    deviceId: string;
    state: BacteriaState;
    query: string;
    category: string;
    onCategoryChange: (value: string) => void;
    onSelect: () => void;
    pickerId: string;
    onDismiss: () => void;
}): ReactElement => {
    const categories = getPresetCategories();
    const filteredPresets = BACTERIA_PRESETS.filter((preset) => {
        const matchesCategory = category === 'All' ? true : preset.category === category;
        const normalizedQuery = query.trim().toLowerCase();
        const matchesQuery =
            normalizedQuery.length === 0
                ? true
                : preset.name.toLowerCase().includes(normalizedQuery) ||
                  preset.category.toLowerCase().includes(normalizedQuery);

        return matchesCategory && matchesQuery;
    });
    return (
        <Stack
            as="aside"
            id={pickerId}
            gap={2}
            aria-label="Bacteria presets"
            className="bacteria-window min-w-0 p-2.5"
            onKeyDown={(event) => {
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    onDismiss();
                }
            }}
        >
            <SectionHeader
                eyebrow="Presets"
                title="Cultures"
                description="Search the jars, filter the mess, and load a starting organism."
                detail={`${filteredPresets.length} shown`}
            />

            <Row wrap gap={1}>
                {categories.map((entry) => {
                    const isActive = category === entry;

                    return (
                        <BChip key={entry} choice active={isActive} onClick={() => onCategoryChange(entry)}>
                            {entry}
                        </BChip>
                    );
                })}
            </Row>

            <Stack className="bacteria-window min-w-0">
                <Row justify="between" wrap gap={2} className="border-b border-white/6 px-3 py-2">
                    <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Preset drawer</span>
                    <span className="text-micro wrap-anywhere text-muted-foreground">{state.patch.name}</span>
                </Row>
                <Stack gap={1} className="max-h-48 overflow-y-auto overscroll-contain px-2 py-2">
                    {filteredPresets.length > 0 ? (
                        filteredPresets.map((preset) => {
                            const active = preset.patch.name === state.patch.name;

                            return (
                                <Stack
                                    key={preset.id}
                                    as="button"
                                    align="start"
                                    gap={1}
                                    className={`bacteria-window w-full px-3 py-2 text-left wrap-anywhere ${
                                        active ? 'border-[var(--color-accent-mint-bright)]/35' : ''
                                    }`}
                                    onClick={() => {
                                        void selectBacteriaFactoryPreset(deviceId, preset.id);
                                        onSelect();
                                    }}
                                >
                                    <span className="text-compact font-medium text-foreground">{preset.name}</span>
                                    <span className="text-micro uppercase tracking-[0.22em] text-muted-foreground">
                                        {preset.category}
                                    </span>
                                </Stack>
                            );
                        })
                    ) : (
                        <Stack
                            align="center"
                            justify="center"
                            className="h-full px-4 text-center text-compact text-muted-foreground"
                        >
                            Nothing matches that jar label yet.
                        </Stack>
                    )}
                </Stack>
            </Stack>
        </Stack>
    );
};

const PlayHero = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => (
    <Grid gap={2} className="p-2 @[36rem]/morph:grid-cols-2">
        <Stack gap={2} className="bacteria-window min-w-0 p-2 @[36rem]/morph:col-start-1 @[36rem]/morph:row-start-1">
            <SectionHeader
                eyebrow="Petri pad"
                title="Morph field"
                description="Drag the crosshair and smear the patch between the four snapshot corners."
                detail="A/B/C/D"
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={264}>
                    {(width) => (
                        <XYMorphPad
                            x={state.patch.morphX}
                            y={state.patch.morphY}
                            onChange={(x, y) => applyBacteriaMorphWithAudio(deviceId, x, y)}
                            snapshots={state.patch.snapshots}
                            width={width}
                            height={212}
                        />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
        <div
            role="group"
            aria-label="Morph snapshots"
            className="@container/snapshots @[36rem]/morph:col-span-2 @[36rem]/morph:row-start-2"
        >
            <Grid gap={2} className="grid-cols-2 @[24rem]/snapshots:grid-cols-4">
                {state.patch.snapshots.slice(0, 4).map((snapshot, index) => {
                    const populated = Object.keys(snapshot.paramValues).length > 0;
                    return (
                        <Stack key={snapshot.id} align="start" gap={1} className="bacteria-window px-2 py-2">
                            <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">
                                Snap {snapshot.id}
                            </span>
                            <span className="max-w-full text-compact wrap-anywhere text-foreground">
                                {snapshot.name}
                            </span>
                            <BChip
                                className={`focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-border-focus ${
                                    populated
                                        ? 'border-[var(--color-accent-mint)]/60 bg-[var(--color-accent-mint)]/12 text-[var(--color-accent-mint)]'
                                        : ''
                                }`}
                                caps={false}
                                aria-label={`Capture snapshot ${snapshot.id}`}
                                aria-description={
                                    populated ? 'Populated; capturing overwrites the stored snapshot' : undefined
                                }
                                onClick={() => captureBacteriaSnapshot(deviceId, index)}
                            >
                                Capture
                            </BChip>
                        </Stack>
                    );
                })}
            </Grid>
        </div>

        <Stack gap={2.5} className="min-w-0 @[36rem]/morph:col-start-2 @[36rem]/morph:row-start-1">
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Quick read"
                    title="Current broth"
                    description="The analyzer and split map stay visible so the patch never feels like a blind box."
                    detail={state.patch.globalRouting.replace('-', ' ')}
                />
                <FitRendererWidth maxWidth={560}>
                    {(width) => (
                        <SpectrumAnalyzer
                            width={width}
                            height={86}
                            crossoverFreqs={[
                                state.patch.crossoverFreq1,
                                state.patch.crossoverFreq2,
                                state.patch.crossoverFreq3,
                                state.patch.crossoverFreq4,
                                state.patch.crossoverFreq5,
                            ]}
                            bandCount={state.patch.bandCount}
                            showHeatmap
                        />
                    )}
                </FitRendererWidth>
                <CrossoverDisplay
                    bandCount={state.patch.bandCount}
                    crossoverFreqs={[
                        state.patch.crossoverFreq1,
                        state.patch.crossoverFreq2,
                        state.patch.crossoverFreq3,
                        state.patch.crossoverFreq4,
                        state.patch.crossoverFreq5,
                    ]}
                    crossoverMode={state.patch.crossoverMode}
                    activeBand={state.activeBand}
                    onBandSelect={(index) => setBacteriaActiveBand(deviceId, index)}
                    onCrossoverChange={(index, freq) =>
                        setGlobalParam(deviceId, `crossoverFreq${index + 1}` as NumericGlobalKey, freq)
                    }
                />
            </Stack>
        </Stack>
    </Grid>
);

const PlayDeck = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => (
    <Stack gap={2} className="gap-2.5 p-2.5">
        <Stack gap={3} className="@container/macros bacteria-window min-w-0 p-3">
            <SectionHeader
                eyebrow="Macros"
                title="Performance cluster"
                description="Eight knobs for pushing the patch around without diving into the microscope."
                detail="8 slots"
            />
            <Grid gapX={2} gapY={4} className="grid-cols-2 @[18rem]/macros:grid-cols-4 @[36rem]/macros:grid-cols-8">
                {([1, 2, 3, 4, 5, 6, 7, 8] as const).map((index) => (
                    <K
                        key={index}
                        deviceId={deviceId}
                        v={state.patch[`macro${index}` as keyof BacteriaPatch] as number}
                        k={`macro${index}`}
                        label={`Macro ${index}`}
                        min={0}
                        max={1}
                        step={0.01}
                        def={0.5}
                    />
                ))}
            </Grid>
        </Stack>

        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Morph"
                title="Crosshair offsets"
                description="Fine-tune the resting position without dragging the pad."
            />
            <Row wrap gap={4}>
                <Stack align="center" gap={1} className="min-w-[58px]">
                    <RotaryKnob
                        value={state.patch.morphX}
                        onChange={(value) => applyBacteriaMorphWithAudio(deviceId, value, state.patch.morphY)}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={0.5}
                        size="sm"
                        tone="mint"
                        aria-label="Morph X"
                    />
                    <span className="text-micro leading-none text-muted-foreground">X</span>
                </Stack>
                <Stack align="center" gap={1} className="min-w-[58px]">
                    <RotaryKnob
                        value={state.patch.morphY}
                        onChange={(value) => applyBacteriaMorphWithAudio(deviceId, state.patch.morphX, value)}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={0.5}
                        size="sm"
                        tone="mint"
                        aria-label="Morph Y"
                    />
                    <span className="text-micro leading-none text-muted-foreground">Y</span>
                </Stack>
            </Row>
        </Stack>
    </Stack>
);

const ShapeHero = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => {
    const moduleMeta = getModuleMeta(state.activeModule);

    return (
        <Stack gap={2} className="gap-2.5 p-2.5">
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Mutation deck"
                    title={moduleMeta.label}
                    description={moduleMeta.hint}
                    detail={`Band ${state.activeBand + 1}`}
                />
                <FitRendererWidth maxWidth={560}>
                    {(width) => (
                        <SpectrumAnalyzer
                            width={width}
                            height={88}
                            crossoverFreqs={[
                                state.patch.crossoverFreq1,
                                state.patch.crossoverFreq2,
                                state.patch.crossoverFreq3,
                                state.patch.crossoverFreq4,
                                state.patch.crossoverFreq5,
                            ]}
                            bandCount={state.patch.bandCount}
                            showHeatmap
                        />
                    )}
                </FitRendererWidth>
                <CrossoverDisplay
                    bandCount={state.patch.bandCount}
                    crossoverFreqs={[
                        state.patch.crossoverFreq1,
                        state.patch.crossoverFreq2,
                        state.patch.crossoverFreq3,
                        state.patch.crossoverFreq4,
                        state.patch.crossoverFreq5,
                    ]}
                    crossoverMode={state.patch.crossoverMode}
                    activeBand={state.activeBand}
                    onBandSelect={(index) => setBacteriaActiveBand(deviceId, index)}
                    onCrossoverChange={(index, freq) =>
                        setGlobalParam(deviceId, `crossoverFreq${index + 1}` as NumericGlobalKey, freq)
                    }
                />
            </Stack>

            <Stack grow gap={3} className="bacteria-window min-h-0 p-3">
                <Row justify="between" gap={3}>
                    <Stack gap={1}>
                        <div className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Band broth</div>
                        <div className="text-[12px] font-medium text-foreground">Zoomed strips</div>
                    </Stack>
                    <DawPluginLed tone="mint">{state.patch.globalRouting.replace('-', ' ')}</DawPluginLed>
                </Row>
                <Row role="grid" aria-label="Bands" wrap gap={2}>
                    {Array.from({ length: state.patch.bandCount }, (_, index) => (
                        <BandStrip
                            key={index}
                            index={index}
                            band={state.patch.bands[index]!}
                            isActive={state.activeBand === index}
                            onSelect={() => setBacteriaActiveBand(deviceId, index)}
                            onParamChange={(key, value) => setBandParamFromStrip(deviceId, index, key, value)}
                        />
                    ))}
                </Row>
            </Stack>
        </Stack>
    );
};

const BuildHero = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => (
    <Stack gap={2} className="gap-2.5 p-2.5">
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Band broth"
                title="Crossover tray"
                description="Split the signal, retune the boundaries, and keep the lanes readable."
                detail={`${state.patch.bandCount} bands`}
            />
            <FitRendererWidth maxWidth={560}>
                {(width) => (
                    <SpectrumAnalyzer
                        width={width}
                        height={94}
                        crossoverFreqs={[
                            state.patch.crossoverFreq1,
                            state.patch.crossoverFreq2,
                            state.patch.crossoverFreq3,
                            state.patch.crossoverFreq4,
                            state.patch.crossoverFreq5,
                        ]}
                        bandCount={state.patch.bandCount}
                        showHeatmap
                    />
                )}
            </FitRendererWidth>
            <CrossoverDisplay
                bandCount={state.patch.bandCount}
                crossoverFreqs={[
                    state.patch.crossoverFreq1,
                    state.patch.crossoverFreq2,
                    state.patch.crossoverFreq3,
                    state.patch.crossoverFreq4,
                    state.patch.crossoverFreq5,
                ]}
                crossoverMode={state.patch.crossoverMode}
                activeBand={state.activeBand}
                onBandSelect={(index) => setBacteriaActiveBand(deviceId, index)}
                onCrossoverChange={(index, freq) =>
                    setGlobalParam(deviceId, `crossoverFreq${index + 1}` as NumericGlobalKey, freq)
                }
            />
        </Stack>

        <Stack grow gap={3} className="bacteria-window min-h-0 p-3">
            <Row justify="between" gap={2}>
                <Stack gap={1}>
                    <div className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Band cards</div>
                    <div className="text-[12px] font-medium text-foreground">The organism split open</div>
                </Stack>
                <DawPluginLed tone="mint">{state.patch.crossoverMode}</DawPluginLed>
            </Row>
            <Row role="grid" aria-label="Bands" wrap gap={2}>
                {Array.from({ length: state.patch.bandCount }, (_, index) => (
                    <BandStrip
                        key={index}
                        index={index}
                        band={state.patch.bands[index]!}
                        isActive={state.activeBand === index}
                        onSelect={() => setBacteriaActiveBand(deviceId, index)}
                        onParamChange={(key, value) => setBandParamFromStrip(deviceId, index, key, value)}
                    />
                ))}
            </Row>
        </Stack>
    </Stack>
);

const RouteHero = ({ state }: { state: BacteriaState }): ReactElement => (
    <Stack gap={2} className="gap-2.5 p-2.5">
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Dish map"
                title="Signal petri"
                description="A compact routing map that stays legible in the shallow drawer."
                detail={state.patch.globalRouting.replace('-', ' ')}
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={620}>
                    {(width) => (
                        <NodeGraphEditor
                            width={width}
                            height={248}
                            bandCount={state.patch.bandCount}
                            bands={state.patch.bands}
                            globalRouting={state.patch.globalRouting}
                            crossoverFreqs={[
                                state.patch.crossoverFreq1,
                                state.patch.crossoverFreq2,
                                state.patch.crossoverFreq3,
                                state.patch.crossoverFreq4,
                                state.patch.crossoverFreq5,
                            ]}
                        />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
    </Stack>
);

const LabHero = ({ state }: { state: BacteriaState }): ReactElement => (
    <Grid gap={2.5} className="grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] p-2.5">
        <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
            <SectionHeader
                eyebrow="Curve"
                title="Shaper bench"
                description="For when the default clipping law is too polite."
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={300}>
                    {(width) => (
                        <WaveshaperEditor width={width} height={176} segments={[]} onSegmentsChange={() => {}} />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
        <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
            <SectionHeader
                eyebrow="Motion"
                title="Bezier drift"
                description="Draw a wobble instead of babysitting a rate knob."
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={300}>
                    {(width) => (
                        <BezierLfoEditor
                            width={width}
                            height={176}
                            points={[]}
                            onPointsChange={() => {}}
                            gridDivisions={8}
                        />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
        <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
            <SectionHeader
                eyebrow="Steps"
                title="Sequencer"
                description="Fast lane for rhythmic stabs and gated mutations."
                detail={`${state.patch.stepSeqSteps} steps`}
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={300}>
                    {(width) => (
                        <StepSequencerEditor
                            width={width}
                            height={96}
                            steps={[]}
                            numSteps={state.patch.stepSeqSteps}
                            onStepsChange={() => {}}
                        />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
        <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
            <SectionHeader
                eyebrow="Bins"
                title="Spectral gate"
                description="Carve holes in the top end without leaving the panel."
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={300}>
                    {(width) => (
                        <SpectralBinEditor
                            width={width}
                            height={96}
                            binValues={[]}
                            onBinValuesChange={() => {}}
                            mode="gate"
                        />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
    </Grid>
);

function renderShapeControls(deviceId: string, state: BacteriaState): ReactElement {
    const patch = state.patch;
    const band = patch.bands[state.activeBand] ?? patch.bands[0]!;
    const activeModule = state.activeModule;

    const setBandParam = <TKey extends keyof BacteriaPatch['bands'][0]>(
        key: TKey,
        value: BacteriaPatch['bands'][0][TKey]
    ) => {
        setBacteriaBandParamWithAudio(deviceId, state.activeBand, key, value);
    };

    return (
        <Stack gap={2} className="gap-2.5 p-2.5">
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Modules"
                    title="Pick the mutation"
                    description="Stay on one band and swap the active organism without losing the overall context."
                    detail={`Band ${state.activeBand + 1}`}
                />
                <Row wrap gap={1} className="gap-1.5">
                    {EFFECT_MODULES.map((module) => {
                        const active = module.id === activeModule;

                        return (
                            <BChip
                                key={module.id}
                                active={active}
                                onClick={() => setBacteriaActiveModule(deviceId, module.id)}
                            >
                                {module.label}
                            </BChip>
                        );
                    })}
                </Row>
            </Stack>
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Controls"
                    title={getModuleMeta(activeModule).label}
                    description={getModuleMeta(activeModule).hint}
                />

                {activeModule === 'distortion' ? (
                    <Stack gap={3}>
                        <Row wrap gap={2}>
                            <BChip
                                active={Boolean(band.distortionEnabled)}
                                onClick={() => setBandParam('distortionEnabled', !band.distortionEnabled)}
                            >
                                Enabled
                            </BChip>
                            <Row wrap gap={1}>
                                {DISTORTION_MODES.map((mode) => (
                                    <BChip
                                        key={mode}
                                        choice
                                        active={band.distortionMode === mode}
                                        onClick={() => setBandParam('distortionMode', mode)}
                                    >
                                        {mode.replace('-', ' ')}
                                    </BChip>
                                ))}
                            </Row>
                        </Row>
                        <Row wrap gap={4}>
                            <K
                                v={band.drive}
                                k="drive"
                                label="Drive"
                                min={0}
                                max={100}
                                step={1}
                                def={25}
                                unit="%"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.asymmetry}
                                k="asymmetry"
                                label="Asym"
                                min={-1}
                                max={1}
                                step={0.01}
                                def={0}
                                onBandChange={setBandParam}
                            />
                            {band.distortionMode === 'foldback' ? (
                                <K
                                    v={band.foldbackThreshold}
                                    k="foldbackThreshold"
                                    label="Fold"
                                    min={0.1}
                                    max={1}
                                    step={0.01}
                                    def={0.7}
                                    onBandChange={setBandParam}
                                />
                            ) : null}
                            {band.distortionMode === 'bitcrush' ? (
                                <>
                                    <K
                                        v={band.bitDepth}
                                        k="bitDepth"
                                        label="Bits"
                                        min={1}
                                        max={24}
                                        step={1}
                                        def={16}
                                        onBandChange={setBandParam}
                                    />
                                    <K
                                        v={band.sampleRateReduce}
                                        k="sampleRateReduce"
                                        label="Rate div"
                                        min={1}
                                        max={64}
                                        step={1}
                                        def={1}
                                        onBandChange={setBandParam}
                                    />
                                </>
                            ) : null}
                            {band.distortionMode === 'tube' ? (
                                <K
                                    v={band.tubeBias}
                                    k="tubeBias"
                                    label="Bias"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    def={0.5}
                                    onBandChange={setBandParam}
                                />
                            ) : null}
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'filter' ? (
                    <Stack gap={3}>
                        <Row wrap gap={2}>
                            <BChip
                                active={Boolean(band.filterEnabled)}
                                onClick={() => setBandParam('filterEnabled', !band.filterEnabled)}
                            >
                                Enabled
                            </BChip>
                            <Row wrap gap={1}>
                                {FILTER_MODES.map((mode) => (
                                    <BChip
                                        key={mode}
                                        choice
                                        active={band.filterMode === mode}
                                        onClick={() => setBandParam('filterMode', mode)}
                                    >
                                        {mode}
                                    </BChip>
                                ))}
                            </Row>
                        </Row>

                        <Row wrap gap={4}>
                            <K
                                v={band.filterCutoff}
                                k="filterCutoff"
                                label="Cutoff"
                                min={MIN_AUDIBLE_FREQ_HZ}
                                max={MAX_AUDIBLE_FREQ_HZ}
                                step={1}
                                def={8000}
                                unit="Hz"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.filterResonance}
                                k="filterResonance"
                                label="Reso"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.3}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.filterEnvAmount}
                                k="filterEnvAmount"
                                label="Env"
                                min={-1}
                                max={1}
                                step={0.01}
                                def={0}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.filterEnvAttack}
                                k="filterEnvAttack"
                                label="Atk"
                                min={0.1}
                                max={500}
                                step={0.1}
                                def={5}
                                unit="ms"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.filterEnvRelease}
                                k="filterEnvRelease"
                                label="Rel"
                                min={1}
                                max={5000}
                                step={1}
                                def={200}
                                unit="ms"
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'chorus' ? (
                    <Stack gap={3}>
                        <BChip
                            active={Boolean(band.chorusEnabled)}
                            onClick={() => setBandParam('chorusEnabled', !band.chorusEnabled)}
                        >
                            Enabled
                        </BChip>
                        <Row wrap gap={4}>
                            <K
                                v={band.chorusRate}
                                k="chorusRate"
                                label="Rate"
                                min={0.01}
                                max={20}
                                step={0.01}
                                def={1.5}
                                unit="Hz"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.chorusDepth}
                                k="chorusDepth"
                                label="Depth"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.4}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.chorusFeedback}
                                k="chorusFeedback"
                                label="Feed"
                                min={-1}
                                max={1}
                                step={0.01}
                                def={0.2}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.chorusMix}
                                k="chorusMix"
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'phaser' ? (
                    <Stack gap={3}>
                        <BChip
                            active={Boolean(band.phaserEnabled)}
                            onClick={() => setBandParam('phaserEnabled', !band.phaserEnabled)}
                        >
                            Enabled
                        </BChip>
                        <Row wrap gap={4}>
                            <K
                                v={band.phaserRate}
                                k="phaserRate"
                                label="Rate"
                                min={0.01}
                                max={10}
                                step={0.01}
                                def={0.5}
                                unit="Hz"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.phaserDepth}
                                k="phaserDepth"
                                label="Depth"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.7}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.phaserFeedback}
                                k="phaserFeedback"
                                label="Feed"
                                min={-1}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.phaserMix}
                                k="phaserMix"
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'granular' ? (
                    <Stack gap={3}>
                        <Row wrap gap={2}>
                            <BChip
                                active={Boolean(band.granularEnabled)}
                                onClick={() => setBandParam('granularEnabled', !band.granularEnabled)}
                            >
                                Enabled
                            </BChip>
                            <BChip
                                active={Boolean(band.grainFreeze)}
                                onClick={() => setBandParam('grainFreeze', !band.grainFreeze)}
                            >
                                Freeze
                            </BChip>
                        </Row>
                        <Row wrap gap={4}>
                            <K
                                v={band.grainSize}
                                k="grainSize"
                                label="Size"
                                min={10}
                                max={500}
                                step={1}
                                def={80}
                                unit="ms"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.grainDensity}
                                k="grainDensity"
                                label="Density"
                                min={1}
                                max={100}
                                step={1}
                                def={15}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.grainPosOffset}
                                k="grainPosOffset"
                                label="Offset"
                                min={0}
                                max={2000}
                                step={1}
                                def={100}
                                unit="ms"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.grainPitch}
                                k="grainPitch"
                                label="Pitch"
                                min={-24}
                                max={24}
                                step={0.1}
                                def={0}
                                unit="st"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.grainMix}
                                k="grainMix"
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'spectral' ? (
                    <Stack gap={3}>
                        <Row wrap gap={2}>
                            <BChip
                                active={Boolean(band.spectralEnabled)}
                                onClick={() => setBandParam('spectralEnabled', !band.spectralEnabled)}
                            >
                                Enabled
                            </BChip>
                            <BChip
                                active={Boolean(band.spectralFreeze)}
                                onClick={() => setBandParam('spectralFreeze', !band.spectralFreeze)}
                            >
                                Freeze
                            </BChip>
                        </Row>
                        <Row wrap gap={4}>
                            <K
                                v={band.spectralBlur}
                                k="spectralBlur"
                                label="Blur"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.spectralMix}
                                k="spectralMix"
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'freqShift' ? (
                    <Stack gap={3}>
                        <BChip
                            active={Boolean(band.freqShiftEnabled)}
                            onClick={() => setBandParam('freqShiftEnabled', !band.freqShiftEnabled)}
                        >
                            Enabled
                        </BChip>
                        <Row wrap gap={4}>
                            <K
                                v={band.freqShiftHz}
                                k="freqShiftHz"
                                label="Shift"
                                min={-1000}
                                max={1000}
                                step={0.1}
                                def={0}
                                unit="Hz"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.freqShiftMix}
                                k="freqShiftMix"
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'lofi' ? (
                    <Stack gap={3}>
                        <BChip
                            active={Boolean(band.lofiEnabled)}
                            onClick={() => setBandParam('lofiEnabled', !band.lofiEnabled)}
                        >
                            Enabled
                        </BChip>
                        <Row wrap gap={4}>
                            <K
                                v={band.lofiAmount}
                                k="lofiAmount"
                                label="Amount"
                                min={0}
                                max={100}
                                step={1}
                                def={0}
                                unit="%"
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.codecArtifact}
                                k="codecArtifact"
                                label="Codec"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}

                {activeModule === 'convolution' ? (
                    <Stack gap={3}>
                        <Row wrap gap={2}>
                            <BChip
                                active={Boolean(band.convolutionEnabled)}
                                onClick={() => setBandParam('convolutionEnabled', !band.convolutionEnabled)}
                            >
                                Enabled
                            </BChip>
                            <Row wrap gap={1} role="group" aria-label="Body">
                                {BODY_CHOICES.map((choice) => (
                                    <BChip
                                        key={choice.id}
                                        active={band.convolutionIr === choice.id}
                                        onClick={() =>
                                            chooseBacteriaBodyWithAudio(deviceId, state.activeBand, choice.id)
                                        }
                                    >
                                        {choice.label}
                                    </BChip>
                                ))}
                            </Row>
                        </Row>
                        <Row wrap gap={4}>
                            <K
                                v={band.convolutionMix}
                                k="convolutionMix"
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.3}
                                onBandChange={setBandParam}
                            />
                            <K
                                v={band.convolutionSeparation}
                                k="convolutionSeparation"
                                label="Spread"
                                min={0}
                                max={1}
                                step={0.01}
                                def={0.5}
                                onBandChange={setBandParam}
                            />
                        </Row>
                    </Stack>
                ) : null}
            </Stack>
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Quick modulation"
                    title="Fast movers"
                    description="Enough motion control to shape the active mutation without going full bench mode."
                />
                <Row align="stretch" wrap gap={4}>
                    <K
                        deviceId={deviceId}
                        v={patch.lfo1Rate}
                        k="lfo1Rate"
                        label="LFO 1"
                        min={0.01}
                        max={40}
                        step={0.01}
                        def={2}
                        unit="Hz"
                    />
                    <K
                        deviceId={deviceId}
                        v={patch.lfo1Amount}
                        k="lfo1Amount"
                        label="LFO Amt"
                        min={0}
                        max={1}
                        step={0.01}
                        def={0.5}
                    />
                    <K
                        deviceId={deviceId}
                        v={patch.envFollowerAttack}
                        k="envFollowerAttack"
                        label="Env Atk"
                        min={0.1}
                        max={100}
                        step={0.1}
                        def={5}
                        unit="ms"
                    />
                    <K
                        deviceId={deviceId}
                        v={patch.envFollowerRelease}
                        k="envFollowerRelease"
                        label="Env Rel"
                        min={1}
                        max={2000}
                        step={1}
                        def={200}
                        unit="ms"
                    />
                </Row>
            </Stack>
        </Stack>
    );
}

const BuildDeck = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => (
    <Stack gap={2.5} className="p-2.5">
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Split"
                title="Crossover controls"
                description="Keep the lane count and slope close at hand."
            />
            <Row wrap gap={2}>
                {[1, 2, 3, 4, 5, 6].map((count) => (
                    <BChip
                        key={count}
                        choice
                        active={state.patch.bandCount === count}
                        onClick={() => {
                            setGlobalParam(deviceId, 'bandCount', count);
                            if (state.activeBand >= count) {
                                setBacteriaActiveBand(deviceId, count - 1);
                            }
                        }}
                    >
                        {count} band{count === 1 ? '' : 's'}
                    </BChip>
                ))}
            </Row>
            <Row wrap gap={2}>
                {['12', '24', '36', '48'].map((slope, index) => (
                    <BChip
                        key={slope}
                        choice
                        active={state.patch.crossoverSlope === index}
                        onClick={() => setGlobalParam(deviceId, 'crossoverSlope', index)}
                    >
                        {slope} dB
                    </BChip>
                ))}
            </Row>
            <Row wrap gap={2}>
                {(['lr4', 'linear-phase'] as const).map((mode) => (
                    <BChip
                        key={mode}
                        choice
                        active={state.patch.crossoverMode === mode}
                        onClick={() => setBacteriaParamWithAudio(deviceId, 'crossoverMode', mode)}
                    >
                        {mode === 'lr4' ? 'LR4' : 'Linear'}
                    </BChip>
                ))}
            </Row>
        </Stack>

        <Stack grow gap={2} className="bacteria-window min-w-0 p-3">
            <SectionHeader
                eyebrow="Modulation"
                title="Source dock"
                description="Still compact, still visible, and less stranded than before."
            />
            <ModulationDock
                patch={state.patch}
                modValues={[]}
                onAssignmentAdd={(assignment) =>
                    setBacteriaModAssignmentsWithAudio(deviceId, [...state.patch.modAssignments, assignment])
                }
                onAssignmentRemove={(index) =>
                    setBacteriaModAssignmentsWithAudio(
                        deviceId,
                        state.patch.modAssignments.filter((_, current) => current !== index)
                    )
                }
            />
        </Stack>
    </Stack>
);

const RouteDeck = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => (
    <Stack gap={2.5} className="p-2.5">
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Global"
                title="Routing mode"
                description="Choose how the bands behave before you dive into the per-band overrides."
            />
            <Row wrap gap={2}>
                {ROUTING_MODES.map((mode) => {
                    let modeLabel = 'Mid/side';
                    if (mode === 'serial') {
                        modeLabel = 'Serial';
                    } else if (mode === 'parallel') {
                        modeLabel = 'Parallel';
                    }

                    return (
                        <BChip
                            key={mode}
                            choice
                            active={state.patch.globalRouting === mode}
                            onClick={() => setBacteriaParamWithAudio(deviceId, 'globalRouting', mode)}
                        >
                            {modeLabel}
                        </BChip>
                    );
                })}
            </Row>
        </Stack>

        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Per band"
                title="Lane overrides"
                description="Useful when one band needs to misbehave on its own."
            />
            <Stack gap={2}>
                {Array.from({ length: state.patch.bandCount }, (_, index) => (
                    <Row key={index} justify="between" wrap gap={3} className="bacteria-window px-3 py-2">
                        <span className="text-compact font-medium text-foreground">Band {index + 1}</span>
                        <Row wrap gap={1}>
                            {ROUTING_MODES.map((mode) => (
                                <BChip
                                    key={mode}
                                    choice
                                    active={state.patch.bands[index]?.routingMode === mode}
                                    onClick={() => setBacteriaBandParamWithAudio(deviceId, index, 'routingMode', mode)}
                                >
                                    {mode === 'mid-side' ? 'M/S' : mode}
                                </BChip>
                            ))}
                        </Row>
                    </Row>
                ))}
            </Stack>
        </Stack>
    </Stack>
);

const LabDeck = ({ deviceId, state }: { deviceId: string; state: BacteriaState }): ReactElement => (
    <Stack gap={2.5} className="p-2.5">
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="LFOs"
                title="Motion core"
                description="Rates and shapes for the built-in wigglers."
            />
            <Row wrap gap={4}>
                <K
                    deviceId={deviceId}
                    v={state.patch.lfo1Rate}
                    k="lfo1Rate"
                    label="LFO 1"
                    min={0.01}
                    max={40}
                    step={0.01}
                    def={2}
                    unit="Hz"
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lfo1Amount}
                    k="lfo1Amount"
                    label="Amt 1"
                    min={0}
                    max={1}
                    step={0.01}
                    def={0.5}
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lfo2Rate}
                    k="lfo2Rate"
                    label="LFO 2"
                    min={0.01}
                    max={40}
                    step={0.01}
                    def={0.5}
                    unit="Hz"
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lfo2Amount}
                    k="lfo2Amount"
                    label="Amt 2"
                    min={0}
                    max={1}
                    step={0.01}
                    def={0.5}
                />
            </Row>
            <Row wrap gap={2}>
                {['Sin', 'Tri', 'Saw', 'Sq', 'S&H'].map((shape, index) => (
                    <BChip
                        key={`lfo1-${shape}`}
                        choice
                        active={state.patch.lfo1Shape === index}
                        onClick={() => setGlobalParam(deviceId, 'lfo1Shape', index)}
                    >
                        LFO1 {shape}
                    </BChip>
                ))}
            </Row>
            <Row wrap gap={2}>
                {['Sin', 'Tri', 'Saw', 'Sq', 'S&H'].map((shape, index) => (
                    <BChip
                        key={`lfo2-${shape}`}
                        choice
                        active={state.patch.lfo2Shape === index}
                        onClick={() => setGlobalParam(deviceId, 'lfo2Shape', index)}
                    >
                        LFO2 {shape}
                    </BChip>
                ))}
            </Row>
        </Stack>

        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Followers"
                title="Bench controls"
                description="Envelope, Lorenz, and steps in one place."
            />
            <Row wrap gap={4}>
                <K
                    deviceId={deviceId}
                    v={state.patch.envFollowerAttack}
                    k="envFollowerAttack"
                    label="Env Atk"
                    min={0.1}
                    max={100}
                    step={0.1}
                    def={5}
                    unit="ms"
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.envFollowerRelease}
                    k="envFollowerRelease"
                    label="Env Rel"
                    min={1}
                    max={2000}
                    step={1}
                    def={200}
                    unit="ms"
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.stepSeqSteps}
                    k="stepSeqSteps"
                    label="Steps"
                    min={1}
                    max={32}
                    step={1}
                    def={16}
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.stepSeqRate}
                    k="stepSeqRate"
                    label="Step Hz"
                    min={0.5}
                    max={32}
                    step={0.5}
                    def={4}
                    unit="Hz"
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lorenzSigma}
                    k="lorenzSigma"
                    label="Sigma"
                    min={1}
                    max={30}
                    step={0.1}
                    def={10}
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lorenzRho}
                    k="lorenzRho"
                    label="Rho"
                    min={1}
                    max={50}
                    step={0.1}
                    def={28}
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lorenzBeta}
                    k="lorenzBeta"
                    label="Beta"
                    min={0.1}
                    max={10}
                    step={0.01}
                    def={2.667}
                />
                <K
                    deviceId={deviceId}
                    v={state.patch.lorenzSpeed}
                    k="lorenzSpeed"
                    label="Speed"
                    min={0.01}
                    max={10}
                    step={0.01}
                    def={1}
                />
            </Row>
        </Stack>
    </Stack>
);

function renderHero(deviceId: string, state: BacteriaState, task: Task): ReactElement {
    if (task === 'Morph') {
        return <PlayHero deviceId={deviceId} state={state} />;
    }
    if (task === 'Bands') {
        return <ShapeHero deviceId={deviceId} state={state} />;
    }
    if (task === 'Split') {
        return <BuildHero deviceId={deviceId} state={state} />;
    }
    if (task === 'Route') {
        return <RouteHero state={state} />;
    }
    return <LabHero state={state} />;
}

function renderDeck(deviceId: string, state: BacteriaState, task: Task): ReactElement {
    if (task === 'Morph') {
        return <PlayDeck deviceId={deviceId} state={state} />;
    }
    if (task === 'Bands') {
        return renderShapeControls(deviceId, state);
    }
    if (task === 'Split') {
        return <BuildDeck deviceId={deviceId} state={state} />;
    }
    if (task === 'Route') {
        return <RouteDeck deviceId={deviceId} state={state} />;
    }
    return <LabDeck deviceId={deviceId} state={state} />;
}

const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

export const BacteriaPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const allInstances = useStore(bacteriaStore, {});
    const state: BacteriaState = allInstances?.[deviceId] ?? getBacteriaState(deviceId);
    // Project hydration follows the Fermenter/Gluten pattern (#3673): the store
    // slice is re-projected from the device's persisted parameterValues on
    // mount and on every relevant project change, so commands, undo, and
    // collaborator writes that bypass this panel's setter still arrive.
    const trackState = useStore(trackStore, defaultTrackState);
    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        hydrateBacteriaPatchFromProject(deviceId);
    }, [deviceId, projectParameterValues, projectDeviceState]);

    const [presetQuery, setPresetQuery] = useState('');
    const [presetCategory, setPresetCategory] = useState('All');
    const [, startFilterTransition] = useTransition();

    const instanceId = useId();
    const pickerId = `${instanceId}-picker`;
    const [task, setTask] = useState<Task>('Morph');
    const [pickerOpen, setPickerOpen] = useState(false);
    const searchRef = useRef<HTMLInputElement>(null);
    const moduleMeta = getModuleMeta(state.activeModule);

    const closePicker = () => {
        searchRef.current?.focus();
        setPresetQuery('');
        setPresetCategory('All');
        setPickerOpen(false);
    };

    const faceplate = (
        <Stack
            as="section"
            aria-label="Bacteria controls"
            tabIndex={0}
            gap={2}
            className="@container/bacteria-controls isolate h-full min-h-0 min-w-0 overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable] [&>*]:shrink-0"
        >
            <header className="bacteria-window min-w-0 space-y-1 p-1.5">
                <Row gap={1} className="min-w-0">
                    <span className="shrink-0 text-compact font-semibold">Bacteria</span>
                    <DawSearchInput
                        ref={searchRef}
                        id={`${instanceId}-search`}
                        value={presetQuery}
                        onChange={(value) => {
                            setPickerOpen(true);
                            setPresetQuery(value);
                        }}
                        onFocus={() => setPickerOpen(true)}
                        onClick={() => setPickerOpen(true)}
                        onKeyDown={(event) => {
                            if (event.key === 'Escape' && pickerOpen) {
                                event.preventDefault();
                                event.stopPropagation();
                                setPresetQuery('');
                                setPresetCategory('All');
                                setPickerOpen(false);
                            }
                        }}
                        placeholder="Search cultures"
                        aria-label="Search Bacteria presets"
                        aria-controls={pickerOpen ? pickerId : undefined}
                        size="micro"
                    />
                    <BChip
                        active={Boolean(state.patch.bypass)}
                        onClick={() => setBacteriaParamWithAudio(deviceId, 'bypass', !state.patch.bypass)}
                    >
                        {state.patch.bypass ? 'Bypassed' : 'Live'}
                    </BChip>
                </Row>
                <div className="truncate text-micro text-muted-foreground">{state.patch.name}</div>
                <div role="group" className="grid grid-cols-5 gap-1" aria-label="Bacteria tasks">
                    {TASKS.map((entry) => (
                        <BChip
                            key={entry}
                            choice
                            size="xs"
                            caps={false}
                            className="min-w-0 px-1"
                            active={task === entry}
                            onClick={() => {
                                setTask(entry);
                                setPresetQuery('');
                                setPresetCategory('All');
                                setPickerOpen(false);
                            }}
                        >
                            {entry}
                        </BChip>
                    ))}
                </div>
            </header>
            <Row wrap gap={1}>
                {Array.from({ length: state.patch.bandCount }, (_, index) => (
                    <BChip
                        key={index}
                        choice
                        active={state.activeBand === index}
                        onClick={() => setBacteriaActiveBand(deviceId, index)}
                    >
                        Band {index + 1}
                    </BChip>
                ))}
                <DawPluginLed tone="mint">{moduleMeta.label}</DawPluginLed>
            </Row>
            <Stack gap={1} className="bacteria-window min-h-0 p-2">
                <Grid gap={3} className="grid-cols-3 justify-items-center">
                    <BacteriaInputGainKnob key={deviceId} deviceId={deviceId} committedValue={state.patch.inputGain} />
                    <K
                        deviceId={deviceId}
                        v={state.patch.outputGain}
                        k="outputGain"
                        label="Output"
                        min={GAIN_TRIM_DB.min}
                        max={GAIN_TRIM_DB.max}
                        step={0.5}
                        def={0}
                        unit="dB"
                    />
                    <BacteriaMixKnob key={`${deviceId}:mix`} deviceId={deviceId} committedValue={state.patch.mix} />
                </Grid>
            </Stack>
            {pickerOpen ? (
                <PresetRail
                    deviceId={deviceId}
                    state={state}
                    query={presetQuery}
                    category={presetCategory}
                    onCategoryChange={(value) => startFilterTransition(() => setPresetCategory(value))}
                    onSelect={closePicker}
                    onDismiss={closePicker}
                    pickerId={pickerId}
                />
            ) : null}
            <Grid gap={2.5} className="@[52rem]/bacteria-controls:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
                <section className="@container/morph bacteria-window min-w-0">
                    {renderHero(deviceId, state, task)}
                </section>
                <section className="bacteria-window min-w-0">{renderDeck(deviceId, state, task)}</section>
            </Grid>
            <Grid gap={2.5} className="grid-cols-[repeat(auto-fit,minmax(min(100%,6rem),1fr))]">
                <MetricCell label="Input" value={formatValue(state.inputDb, 'dB')} />
                <MetricCell label="Output" value={formatValue(state.outputDb, 'dB')} />
                <MetricCell label="Latency" value={state.latency > 0 ? `${state.latency} smp` : '0 smp'} />
                <MetricCell label="Active band" value={`B${state.activeBand + 1}`} />
            </Grid>
            <BandMeters state={state} />
        </Stack>
    );

    return (
        <div className="@container/bacteria bacteria-faceplate relative h-full min-h-0" style={{ overflow: 'hidden' }}>
            {faceplate}
        </div>
    );
};

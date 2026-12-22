import { type ReactElement, type ReactNode, useRef, useState } from 'react';

import { ChevronDown } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawMenuSectionLabel, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginChoiceRow } from '#/components/daw/DawPluginChoiceRow';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawPluginSectionHeader } from '#/components/daw/DawPluginSectionHeader';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch, type CrustStreamingPreset } from '../../models/CrustPatch';
import { crustStore, getCrustState } from '../../stores/crustStore';
import { setCrustParamWithAudio } from '../../useCases/crustParamBridge/setCrustParamWithAudio';
import { CRUST_PRESETS } from '../../useCases/crustPresets';
import { resetCrustPanelMeters } from '../../useCases/resetCrustPanelMeters';
import { resetCrustTruePeakIndicator } from '../../useCases/resetCrustTruePeakIndicator';
import { selectCrustFactoryPreset } from '../../useCases/selectCrustFactoryPreset';
import { setCrustStreamingPreset } from '../../useCases/setCrustStreamingPreset';
import { CrustControlZone } from '../components/CrustControlZone';
import { CrustGainStrip } from '../components/CrustGainStrip';
import { CrustLimiterModeControls } from '../components/CrustLimiterModeControls';
import { CrustMeteringStrip } from '../components/CrustMeteringStrip';
import { CrustWaveformDisplay } from '../components/CrustWaveformDisplay';
import { useCrustMeters } from '../hooks/useCrustMeters';
import { useCrustParameterGesture } from '../hooks/useCrustParameterGesture';

// `satisfies` ties every row's `id` to the model's CrustStreamingPreset union at
// compile time while preserving the literal `as const` types the menu relies on.
// Adding a preset to the union without a row here (or vice versa) is a type error,
// so the two definitions of the streaming-preset set can no longer drift.
const STREAMING_PRESETS = [
    { id: 'spotify', label: 'Spotify / Apple Music', lufsTarget: -14, tpCeiling: -1.0, group: 'Streaming' },
    { id: 'youtube', label: 'YouTube', lufsTarget: -14, tpCeiling: -1.0, group: 'Streaming' },
    { id: 'tidal', label: 'Tidal', lufsTarget: -14, tpCeiling: -1.0, group: 'Streaming' },
    { id: 'amazon', label: 'Amazon Music', lufsTarget: -14, tpCeiling: -2.0, group: 'Streaming' },
    { id: 'ebu_r128', label: 'EBU R128', lufsTarget: -23, tpCeiling: -1.0, group: 'Broadcast' },
    { id: 'atsc_a85', label: 'ATSC A/85 (US TV)', lufsTarget: -24, tpCeiling: -2.0, group: 'Broadcast' },
    { id: 'cd_master', label: 'CD Master', lufsTarget: -9, tpCeiling: -0.1, group: 'Music' },
    { id: 'club_dance', label: 'Club / Dance', lufsTarget: -8, tpCeiling: -0.3, group: 'Music' },
    { id: 'hifi', label: 'Hi-Fi Streaming', lufsTarget: -12, tpCeiling: -1.0, group: 'Music' },
    { id: 'custom', label: 'Custom…', lufsTarget: -14, tpCeiling: -1.0, group: 'Custom' },
] as const satisfies readonly {
    id: CrustStreamingPreset;
    label: string;
    lufsTarget: number;
    tpCeiling: number;
    group: string;
}[];

type StreamingPreset = (typeof STREAMING_PRESETS)[number];

// Exhaustiveness in the other direction: a union member with no row here makes
// `missingPreset` resolve to the missing literal instead of `never`, a type
// error — so the union and the data table stay in lockstep both ways.
type MissingStreamingPreset = Exclude<CrustStreamingPreset, StreamingPreset['id']>;
const _assertAllPresetsPresent: MissingStreamingPreset extends never ? true : never = true;
void _assertAllPresetsPresent;

function getLufsTarget(presetId: string): number | null {
    // 'custom' has no fixed loudness goal: the panel skips its ceiling write and
    // labels it "Custom", so the target tile, penalty math, and waveform target
    // line must also treat it as "no target" (null) rather than the −14 LUFS the
    // menu lists only as a starting suggestion.
    if (presetId === 'custom') {
        return null;
    }

    const preset = STREAMING_PRESETS.find((entry) => entry.id === presetId);
    if (preset) {
        return preset.lufsTarget;
    }

    return null;
}

function groupPresets(presets: readonly StreamingPreset[]): [string, StreamingPreset[]][] {
    const grouped = new Map<string, StreamingPreset[]>();
    for (const preset of presets) {
        const entry = grouped.get(preset.group);
        if (entry) {
            entry.push(preset);
        } else {
            grouped.set(preset.group, [preset]);
        }
    }

    return [...grouped.entries()];
}

const MetricTile = ({ label, value, detail }: { label: string; value: string; detail: string }): ReactElement => (
    <DawPluginMetricTile
        compact
        className="crust-window"
        label={label}
        value={value}
        detail={detail}
        valueClassName="tabular-nums"
        detailClassName="min-h-6"
    />
);

type CrustPickerProps = {
    label: 'Preset' | 'Target';
    name: string;
    detail?: string;
    menuName: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children: ReactNode;
};

const CrustPicker = ({
    label,
    name,
    detail,
    menuName,
    open,
    onOpenChange,
    children,
}: CrustPickerProps): ReactElement => {
    const triggerRef = useRef<HTMLButtonElement>(null);

    return (
        <div role="group" aria-label={`${label} selector`} className="min-w-0">
            <Popover open={open} onOpenChange={onOpenChange}>
                <PopoverTrigger asChild>
                    <Button
                        ref={triggerRef}
                        variant="bare"
                        size="bare"
                        type="button"
                        className="crust-window flex w-full items-center gap-1.5 whitespace-normal px-2 py-1.5 text-compact"
                        aria-haspopup="listbox"
                        title={name}
                        aria-label={detail ? `${label} ${name} ${detail}` : `${label} ${name}`}
                    >
                        <div className="min-w-0 flex-1 text-left">
                            <Row justify="between" gap={1}>
                                <span className="text-micro uppercase tracking-wider text-text-secondary">{label}</span>
                                {detail ? (
                                    <span className="whitespace-nowrap font-mono text-micro tabular-nums text-[var(--color-accent-copper)]">
                                        {detail}
                                    </span>
                                ) : null}
                            </Row>
                            <div className="min-h-[2lh] leading-tight text-foreground [overflow-wrap:anywhere] @lg:min-h-0">
                                {name}
                            </div>
                        </div>
                        <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                    </Button>
                </PopoverTrigger>
                <PopoverContent
                    align="start"
                    className="crust-window w-72 overflow-x-hidden p-1"
                    role="listbox"
                    aria-label={menuName}
                    onEscapeKeyDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onOpenChange(false);
                        triggerRef.current?.focus();
                    }}
                >
                    {children}
                </PopoverContent>
            </Popover>
        </div>
    );
};

// The instances map is empty until this device's first store write; the
// per-device accessors fall back to the default patch rather than crashing the
// panel (§209.1).
const defaultCrustInstances: Record<string, never> = {};

export const CrustPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // Per-device patch state (#3672): the panel renders the slice keyed by its
    // own deviceId — a second Crust instance ticking or writing elsewhere
    // cannot move this desk. Project hydration follows the Gluten pattern: the
    // store slice is re-projected from the device's persisted parameterValues
    // on mount and on every relevant project change (#3673), so commands, undo,
    // and collaborator writes that bypass this panel's setter still arrive.
    const allInstances = useStore(crustStore, defaultCrustInstances);
    const { patch } = allInstances[deviceId] ?? getCrustState(deviceId);
    const meters = useCrustMeters(deviceId);
    const [openMenu, setOpenMenu] = useState<'preset' | 'streaming' | null>(null);

    const grDb = meters.grDb;
    const inputDb = meters.inputDb;
    const outputDb = meters.outputDb;
    const lufsIntegrated = meters.lufsIntegrated;
    const lufsShortTerm = meters.lufsShortTerm;
    const lufsMomentary = meters.lufsMomentary;
    const lra = meters.lra;
    const truepeakMax = meters.truepeakMax;
    const truepeakExceeded = meters.truepeakExceeded;

    const numeric = useCrustParameterGesture(deviceId);
    const lufsTarget = getLufsTarget(patch.streamingPreset);
    const activeStreamingPreset = STREAMING_PRESETS.find((preset) => preset.id === patch.streamingPreset);
    const normalizationLoss = lufsTarget !== null ? Math.max(0, lufsShortTerm - lufsTarget) : 0;
    const streamingLabel = activeStreamingPreset ? activeStreamingPreset.label : 'Custom';

    const [ceilingDraft, setCeilingDraft] = useState<string | null>(null);

    function handleSetParam<TKey extends keyof CrustPatch>(
        key: TKey,
        value: CrustPatch[TKey],
        transient?: boolean,
        recordingSample = true
    ): void {
        if (typeof value === 'number') {
            if (transient === undefined) {
                numeric.start(key);
            }
            void numeric.change(key, value, transient ?? false, recordingSample);
            return;
        }
        setCrustParamWithAudio(deviceId, key, value);
    }

    function finishCeiling(value: string): void {
        if (value.trim() === '' || !Number.isFinite(Number(value))) {
            numeric.cancel('ceiling');
        } else {
            void numeric.settle('ceiling');
        }
        setCeilingDraft(null);
    }

    return (
        <div className="crust-faceplate @container h-full min-h-0 text-foreground">
            <Stack
                gap={2}
                role="region"
                aria-label="Crust controls"
                tabIndex={0}
                className="h-full min-h-0 min-w-0 overflow-y-auto overscroll-contain p-2 [&>*]:shrink-0 [scrollbar-gutter:stable]"
            >
                <Grid
                    as="header"
                    gap={1.5}
                    className="grid-cols-[minmax(0,3fr)_minmax(0,4fr)] @2xl:grid-cols-[11rem_15rem_minmax(0,1fr)]"
                >
                    <CrustPicker
                        label="Preset"
                        name={patch.name}
                        menuName="Crust presets"
                        open={openMenu === 'preset'}
                        onOpenChange={(open) => setOpenMenu(open ? 'preset' : null)}
                    >
                        <DawMenuSectionLabel className="px-2 py-1 text-micro tracking-[0.24em]">
                            Factory
                        </DawMenuSectionLabel>
                        {CRUST_PRESETS.map((preset) => (
                            <DawPluginChoiceRow
                                key={preset.id}
                                title={preset.name}
                                subtitle={preset.category}
                                active={preset.patch.name === patch.name}
                                className="crust-window w-full rounded-md"
                                onPress={() => {
                                    void selectCrustFactoryPreset(deviceId, preset.id);
                                    setOpenMenu(null);
                                }}
                                role="option"
                                aria-selected={preset.patch.name === patch.name}
                            />
                        ))}
                    </CrustPicker>

                    <CrustPicker
                        label="Target"
                        name={streamingLabel}
                        detail={lufsTarget !== null ? `${lufsTarget} LUFS` : 'Custom'}
                        menuName="Streaming loudness targets"
                        open={openMenu === 'streaming'}
                        onOpenChange={(open) => setOpenMenu(open ? 'streaming' : null)}
                    >
                        {groupPresets(STREAMING_PRESETS).map(([group, presets], groupIndex) => (
                            <div key={group} className="mb-1 last:mb-0">
                                {groupIndex > 0 ? <DawMenuSeparator className="mx-1 my-1 border-border/50" /> : null}
                                <DawMenuSectionLabel className="px-2 py-1 text-micro tracking-[0.24em]">
                                    {group}
                                </DawMenuSectionLabel>
                                {presets.map((preset) => (
                                    <DawPluginChoiceRow
                                        key={preset.id}
                                        title={preset.label}
                                        subtitle={`TP ${preset.tpCeiling.toFixed(1)}`}
                                        detail={`${preset.lufsTarget} LUFS`}
                                        active={patch.streamingPreset === preset.id}
                                        className="crust-window w-full rounded-md"
                                        onPress={() => {
                                            setOpenMenu(null);
                                            const writeCeiling =
                                                preset.id !== 'custom'
                                                    ? numeric.capture(CRUST_PARAM_IDS.ceiling)
                                                    : null;
                                            void setCrustStreamingPreset(deviceId, preset.id).then((accepted) => {
                                                if (accepted && writeCeiling) {
                                                    writeCeiling(preset.tpCeiling);
                                                }
                                            });
                                        }}
                                        role="option"
                                        aria-selected={patch.streamingPreset === preset.id}
                                    />
                                ))}
                            </div>
                        ))}
                    </CrustPicker>

                    <Row gap={2} justify="end" className="crust-window col-span-2 px-2 py-1 @2xl:col-span-1">
                        <DawPluginLed tone="copper" className="w-28 justify-center whitespace-nowrap tabular-nums">
                            {normalizationLoss > 0.25 ? `Watch ${normalizationLoss.toFixed(1)} dB` : 'On target'}
                        </DawPluginLed>
                    </Row>
                </Grid>

                <Row wrap gap={1.5} className="crust-window px-2 py-1">
                    <Row as="label" gap={2} className="text-dense text-muted-foreground">
                        <span className="uppercase tracking-[0.22em] text-text-secondary">Ceiling</span>
                        <DawCompactInput
                            type="number"
                            min={-6}
                            max={0}
                            step={0.1}
                            value={ceilingDraft ?? patch.ceiling}
                            onFocus={() => {
                                numeric.start('ceiling');
                                setCeilingDraft(String(patch.ceiling));
                            }}
                            onChange={(event) => {
                                const value = event.target.value;
                                if (ceilingDraft === null) {
                                    numeric.start('ceiling');
                                }
                                setCeilingDraft(value);
                                if (value.trim() !== '' && Number.isFinite(Number(value))) {
                                    handleSetParam(CRUST_PARAM_IDS.ceiling, Number(value), true);
                                }
                            }}
                            onBlur={(event) => finishCeiling(event.currentTarget.value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    finishCeiling(event.currentTarget.value);
                                } else if (event.key === 'Escape') {
                                    event.preventDefault();
                                    numeric.cancel('ceiling');
                                    setCeilingDraft(null);
                                }
                            }}
                            className="crust-window w-16"
                            align="center"
                            monospace
                            aria-label="Output ceiling in dBTP"
                        />
                        <span className="text-micro text-muted-foreground">dBTP</span>
                    </Row>

                    <DawPluginChip
                        active={patch.truePeak}
                        tone="copper"
                        size="sm"
                        onClick={() => handleSetParam(CRUST_PARAM_IDS.truePeak, !patch.truePeak)}
                    >
                        True peak
                    </DawPluginChip>

                    <DawPluginChip
                        type="button"
                        tone="copper"
                        size="sm"
                        className="ml-auto"
                        onClick={() => resetCrustPanelMeters(deviceId)}
                    >
                        Reset
                    </DawPluginChip>
                </Row>

                <CrustLimiterModeControls patch={patch} setParam={handleSetParam} />

                <Grid gap={2} className="@3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                    <Grid gap={2} className="crust-window min-w-0 p-2 @5xl:grid-cols-[minmax(0,1fr)_13rem]">
                        <Row align="stretch" gap={2} className="min-h-44 min-w-0">
                            <CrustGainStrip
                                value={patch.gain}
                                gestureAuthority={numeric.authority('gain')}
                                onCancel={() => numeric.cancel('gain')}
                                onChange={(value, transient) => handleSetParam(CRUST_PARAM_IDS.gain, value, transient)}
                            />
                            <Stack grow gap={1} className="min-w-0">
                                <DawPluginSectionHeader
                                    className="flex-wrap gap-y-0.5 px-1"
                                    size="xs"
                                    title="Mission control"
                                    titleClassName="text-muted-foreground"
                                    actions={
                                        <Row gap={2} className="text-caption text-muted-foreground">
                                            <Stack gap={0.5}>
                                                <DawReadoutRow
                                                    label="ST"
                                                    value={`${lufsShortTerm.toFixed(1)} LUFS`}
                                                    className="gap-1.5 min-w-24"
                                                    labelClassName="text-micro text-text-secondary"
                                                    valueClassName="text-micro text-muted-foreground tabular-nums"
                                                />
                                                <DawReadoutRow
                                                    label="TP"
                                                    value={`${truepeakMax.toFixed(1)} dB`}
                                                    className="gap-1.5 min-w-24"
                                                    labelClassName="text-micro text-text-secondary"
                                                    valueClassName="text-micro text-muted-foreground tabular-nums"
                                                />
                                            </Stack>
                                        </Row>
                                    }
                                />
                                <div className="relative min-h-0 flex-1 overflow-hidden rounded-md border border-white/6">
                                    <div className="absolute inset-0">
                                        <CrustWaveformDisplay
                                            grDb={grDb}
                                            inputDb={inputDb}
                                            outputDb={outputDb}
                                            lufsShortTerm={lufsShortTerm}
                                            lufsTarget={lufsTarget}
                                            deltaListen={patch.deltaListen}
                                            scrollSpeed={patch.scrollSpeed}
                                        />
                                    </div>
                                </div>
                            </Stack>
                        </Row>
                        <Grid gap={1.5} className="grid-cols-2 @sm:grid-cols-4 @5xl:grid-cols-2">
                            <MetricTile label="Push" value={`${patch.gain.toFixed(1)} dB`} detail="Input shove" />
                            <MetricTile
                                label="Shave"
                                value={`${Math.abs(grDb).toFixed(1)} dB`}
                                detail={Math.abs(grDb) > 4 ? 'Transient flattening is obvious' : 'Still holding shape'}
                            />
                            <MetricTile
                                label="Target"
                                value={lufsTarget !== null ? `${lufsTarget} LUFS` : 'Custom'}
                                detail={streamingLabel}
                            />
                            <MetricTile
                                label="Penalty"
                                value={`${normalizationLoss.toFixed(1)} dB`}
                                detail={
                                    normalizationLoss > 0.25 ? 'Likely normalization loss' : 'Little to no turn-down'
                                }
                            />
                        </Grid>
                    </Grid>
                    <CrustMeteringStrip
                        grDb={grDb}
                        outputDb={outputDb}
                        lufsIntegrated={lufsIntegrated}
                        lufsShortTerm={lufsShortTerm}
                        lufsMomentary={lufsMomentary}
                        lra={lra}
                        truepeakMax={truepeakMax}
                        truepeakExceeded={truepeakExceeded}
                        lufsTarget={lufsTarget}
                        onResetTp={() => resetCrustTruePeakIndicator(deviceId)}
                    />
                </Grid>

                <CrustControlZone
                    patch={patch}
                    setParam={handleSetParam}
                    gestureAuthority={numeric.authority}
                    onCancel={numeric.cancel}
                    lufsIntegrated={lufsIntegrated}
                    lufsShortTerm={lufsShortTerm}
                    lufsMomentary={lufsMomentary}
                    lra={lra}
                    truepeakMax={truepeakMax}
                    grDb={grDb}
                />
            </Stack>
        </div>
    );
};

import { type ReactElement, useId, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawPluginSectionHeader } from '#/components/daw/DawPluginSectionHeader';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Grid, Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';
import { crustStore, getCrustState } from '../../stores/crustStore';
import { setCrustParamWithAudio } from '../../useCases/crustParamBridge/setCrustParamWithAudio';
import { resetCrustPanelMeters } from '../../useCases/resetCrustPanelMeters';
import { resetCrustTruePeakIndicator } from '../../useCases/resetCrustTruePeakIndicator';
import { setCrustStreamingPreset } from '../../useCases/setCrustStreamingPreset';
import { CrustControlZone } from '../components/CrustControlZone';
import { CrustGainStrip } from '../components/CrustGainStrip';
import { CrustLimiterModeControls } from '../components/CrustLimiterModeControls';
import { CrustMeteringStrip } from '../components/CrustMeteringStrip';
import { CrustRoutingView } from '../components/CrustRoutingView';
import { CrustWaveformDisplay } from '../components/CrustWaveformDisplay';
import { getLufsTarget, getStreamingPresetLabel, type StreamingPreset } from '../helpers/crustStreamingTargets';
import { useCrustMeters } from '../hooks/useCrustMeters';
import { useCrustParameterGesture } from '../hooks/useCrustParameterGesture';

import { CrustPanelHeader, type CrustView } from './CrustPanelHeader';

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
    const [view, setView] = useState<CrustView>('limiter');
    const tabsId = useId();
    const panelId = useId();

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
    const normalizationLoss = lufsTarget !== null ? Math.max(0, lufsShortTerm - lufsTarget) : 0;
    const streamingLabel = getStreamingPresetLabel(patch.streamingPreset);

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
            void numeric.change(key, value, { transient: transient ?? false, recordingSample });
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

    async function handleSelectStreamingPreset(preset: StreamingPreset): Promise<void> {
        const writeCeiling = preset.id !== 'custom' ? numeric.capture(CRUST_PARAM_IDS.ceiling) : null;
        const accepted = await setCrustStreamingPreset(deviceId, preset.id);
        if (accepted && writeCeiling) {
            writeCeiling(preset.tpCeiling);
        }
    }

    return (
        <div className="crust-faceplate @container flex h-full min-h-0 flex-col text-foreground">
            <CrustPanelHeader
                deviceId={deviceId}
                patch={patch}
                setParam={handleSetParam}
                onSelectTarget={(preset) => {
                    void handleSelectStreamingPreset(preset);
                }}
                view={view}
                onSelectView={setView}
                tabsId={tabsId}
                panelId={panelId}
            />
            <Stack
                gap={2}
                role="region"
                aria-label="Crust controls"
                tabIndex={0}
                className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-2 [&>*]:shrink-0 [scrollbar-gutter:stable]"
            >
                <div
                    role="tabpanel"
                    id={panelId}
                    aria-labelledby={getDawTabId(tabsId, view)}
                    className="flex flex-col gap-2"
                >
                    {view === 'routing' ? (
                        <CrustRoutingView patch={patch} setParam={handleSetParam} />
                    ) : (
                        <>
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
                                            onChange={(value, transient) =>
                                                handleSetParam(CRUST_PARAM_IDS.gain, value, transient)
                                            }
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
                                        <MetricTile
                                            label="Push"
                                            value={`${patch.gain.toFixed(1)} dB`}
                                            detail="Input shove"
                                        />
                                        <MetricTile
                                            label="Shave"
                                            value={`${Math.abs(grDb).toFixed(1)} dB`}
                                            detail={
                                                Math.abs(grDb) > 4
                                                    ? 'Transient flattening is obvious'
                                                    : 'Still holding shape'
                                            }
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
                                                normalizationLoss > 0.25
                                                    ? 'Likely normalization loss'
                                                    : 'Little to no turn-down'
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
                        </>
                    )}
                </div>
            </Stack>
        </div>
    );
};

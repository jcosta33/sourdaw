import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginInsetCard } from '#/components/daw/DawPluginInsetCard';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawPluginReadoutList } from '#/components/daw/DawPluginReadoutList';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Grid, Row, Stack } from '#/components/layout';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { GlutenCurve } from '../components/GlutenCurve';
import { GrHistory } from '../components/GrHistory';
import { GrMeter } from '../components/GrMeter';

import { clampToRange, STYLE_META, STYLES, TOPOLOGIES, TOPOLOGY_META } from './glutenPanelModel';
import { ControlCard, Knob } from './GlutenPanelParts';

import type { GlutenPanelModel } from './useGlutenPanel';

function GlutenDynamicsKnobs({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;

    return (
        <>
            <Knob
                deviceId={deviceId}
                value={patch.threshold}
                param={GLUTEN_PARAM_IDS.threshold}
                label="Threshold"
                min={-60}
                max={0}
                step={0.5}
                defaultValue={-18}
                unit="dB"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.threshold, 'Threshold')}
            />
            <Knob
                deviceId={deviceId}
                value={panel.effectiveRatio}
                param={GLUTEN_PARAM_IDS.ratio}
                label="Ratio"
                min={1}
                max={20}
                step={0.5}
                defaultValue={clampToRange(4, panel.ratioRange)}
                unit=":1"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.ratio, 'Ratio')}
                activeRange={panel.ratioRange}
            />
            <Knob
                deviceId={deviceId}
                value={panel.effectiveAttack}
                param={GLUTEN_PARAM_IDS.attack}
                label="Attack"
                min={0.02}
                max={250}
                step={0.1}
                defaultValue={clampToRange(10, panel.attackRange)}
                unit="ms"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.attack, 'Attack')}
                activeRange={panel.attackRange}
            />
            <Knob
                deviceId={deviceId}
                value={patch.release}
                param={GLUTEN_PARAM_IDS.release}
                label="Release"
                min={25}
                max={5000}
                step={1}
                defaultValue={300}
                unit="ms"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.release, 'Release')}
            />
        </>
    );
}

function GlutenCompressorOutputKnobs({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;

    return (
        <>
            <Knob
                deviceId={deviceId}
                value={patch.knee}
                param={GLUTEN_PARAM_IDS.knee}
                label="Knee"
                min={0}
                max={30}
                step={0.5}
                defaultValue={6}
                unit="dB"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.knee, 'Knee')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.makeup}
                param={GLUTEN_PARAM_IDS.makeup}
                label="Makeup"
                min={-12}
                max={24}
                step={0.5}
                defaultValue={0}
                unit="dB"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.makeup, 'Makeup')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.mix}
                param={GLUTEN_PARAM_IDS.mix}
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
                unit="mix"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.mix, 'Mix')}
            />
        </>
    );
}

function GlutenCompressorCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch } = panel;
    const compressorNotice = panel.cardNotice([
        [GLUTEN_PARAM_IDS.threshold, 'Threshold'],
        [GLUTEN_PARAM_IDS.ratio, 'Ratio'],
        [GLUTEN_PARAM_IDS.knee, 'Knee'],
        [GLUTEN_PARAM_IDS.attack, 'Attack'],
        [GLUTEN_PARAM_IDS.release, 'Release'],
        [GLUTEN_PARAM_IDS.makeup, 'Makeup'],
        [GLUTEN_PARAM_IDS.mix, 'Mix'],
    ]);

    return (
        <ControlCard title="Compressor controls" detail={compressorNotice}>
            <Row role="group" aria-label="Primary topology" wrap gap={1.5}>
                {TOPOLOGIES.map((topology) => {
                    const meta = TOPOLOGY_META[topology];
                    const Icon = meta.icon;
                    const active = patch.topology === topology;
                    return (
                        <DawPluginChip
                            key={topology}
                            active={active}
                            tone="lavender"
                            caps={false}
                            className="gap-1.5"
                            title={meta.detail}
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.topology, topology)}
                        >
                            <Icon aria-hidden="true" className="size-3.5" style={{ color: meta.color }} />
                            {meta.label}
                        </DawPluginChip>
                    );
                })}
            </Row>
            <Row role="group" aria-label="Compressor style" wrap gap={1.5}>
                {STYLES.map((style) => {
                    const active = patch.style === style;
                    return (
                        <DawPluginChip
                            key={style}
                            active={active}
                            tone="lavender"
                            size="sm"
                            onClick={() => panel.applyStyle(style)}
                        >
                            {STYLE_META[style].label}
                        </DawPluginChip>
                    );
                })}
            </Row>
            <Grid gap={3} className="grid-cols-3 @[30rem]:grid-cols-4">
                <GlutenDynamicsKnobs panel={panel} />
                <GlutenCompressorOutputKnobs panel={panel} />
            </Grid>
        </ControlCard>
    );
}

function GlutenSignalMeters({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <Grid gap={3} className="grid-cols-2 @[30rem]:grid-cols-4">
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Grab"
                value={`${Math.abs(panel.grDb).toFixed(1)} dB`}
                detail="Current gain reduction"
            />
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Crest"
                value={`${panel.crest.toFixed(1)} dB`}
                detail="Transient spread"
            />
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Phase"
                value={panel.phaseCorrStr}
                detail="Stereo correlation"
            />
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Latency"
                value={`${panel.latency} smp`}
                detail="Lookahead cost"
            />
        </Grid>
    );
}

function GlutenSignalTrace({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, accentColor, grDb, inputDb } = panel;

    return (
        <Grid gap={3} className="grid-cols-[minmax(0,1fr)_3.375rem]">
            <Stack gap={2} className="min-w-0">
                <GlutenCurve
                    threshold={patch.threshold}
                    ratio={panel.effectiveRatio}
                    knee={patch.knee}
                    makeup={patch.makeup}
                    grDb={grDb}
                    inputDb={inputDb}
                    width={420}
                    height={150}
                    onThresholdChange={(value, isTransient) =>
                        panel.setParam(GLUTEN_PARAM_IDS.threshold, value, isTransient)
                    }
                    accentColor={accentColor}
                />
                <GrHistory grDb={grDb} width={420} height={34} accentColor={accentColor} />
            </Stack>
            <GrMeter
                grDb={grDb}
                width={54}
                height={192}
                fillHeight
                accentColor={accentColor}
                label={`${patch.name} gain reduction meter`}
            />
        </Grid>
    );
}

function GlutenSignalReadout({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, topologyMeta, inputDb, outputDb } = panel;

    return (
        <DawPluginInsetCard
            className="gluten-window min-w-0"
            title="Quick read"
            titleClassName="text-foreground"
            actions={<DawPluginLed tone="lavender">{topologyMeta.detail}</DawPluginLed>}
        >
            <DawPluginReadoutList density="tight">
                <DawReadoutRow
                    label="Input"
                    value={`${inputDb.toFixed(1)} dB`}
                    valueClassName="wrap-anywhere text-foreground/85"
                />
                <DawReadoutRow
                    label="Output"
                    value={`${outputDb.toFixed(1)} dB`}
                    valueClassName="wrap-anywhere text-foreground/85"
                />
                <DawReadoutRow
                    label="Mode"
                    value={patch.detection.toUpperCase()}
                    valueClassName="wrap-anywhere text-foreground/85"
                />
                <DawReadoutRow
                    label="Story"
                    value={STYLE_META[patch.style].detail}
                    valueClassName="wrap-anywhere text-foreground/85"
                />
            </DawPluginReadoutList>
        </DawPluginInsetCard>
    );
}

function GlutenSignalCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <ControlCard title="Signal">
            <GlutenSignalMeters panel={panel} />
            <GlutenSignalTrace panel={panel} />
            <GlutenSignalReadout panel={panel} />
        </ControlCard>
    );
}

export function GlutenOverview({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <Grid as="section" aria-label="Gluten dynamics overview" gap={3} className="shrink-0 @[43rem]:grid-cols-2">
            <GlutenCompressorCard panel={panel} />
            <GlutenSignalCard panel={panel} />
        </Grid>
    );
}

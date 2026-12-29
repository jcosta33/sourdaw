import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Grid, Row } from '#/components/layout';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { OVERSAMPLING_FACTORS, SC_LPF_FREQ_RANGE } from '../../models/GlutenPatch';
import { GLUTEN_TOPOLOGY_OWNED_CONTROLS, glutenCardNotice } from '../../models/GlutenTopologyGating';

import { GlutenCharacterControls } from './GlutenCharacterControls';
import { ControlCard, Knob, LensBar, ToggleChip } from './GlutenPanelParts';
import { GlutenPresetsSection } from './GlutenPresetsSection';
import { CHARACTER_CONTROL_LABELS, normalize, TOPOLOGIES, TOPOLOGY_META } from './glutenPanelModel';

import type { GlutenPanelModel } from './useGlutenPanel';

function GlutenRangeAndTimingCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;
    const dynamicsNotice = panel.cardNotice([
        [GLUTEN_PARAM_IDS.amount, 'Amount'],
        [GLUTEN_PARAM_IDS.range, 'Range'],
        [GLUTEN_PARAM_IDS.autoRelease, 'Auto rel'],
        [GLUTEN_PARAM_IDS.autoMakeup, 'Auto gain'],
    ]);

    return (
        <ControlCard title="Range and timing" detail={dynamicsNotice}>
            <Grid gap={3} className="grid-cols-2">
                <Knob
                    deviceId={deviceId}
                    value={patch.amount}
                    param={GLUTEN_PARAM_IDS.amount}
                    label="Amount"
                    min={0}
                    max={100}
                    step={1}
                    defaultValue={50}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.amount, 'Amount')}
                />
                <Knob
                    deviceId={deviceId}
                    value={patch.range}
                    param={GLUTEN_PARAM_IDS.range}
                    label="Range"
                    min={0}
                    max={60}
                    step={1}
                    defaultValue={15}
                    unit="dB"
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.range, 'Range')}
                />
            </Grid>
            <Row wrap gap={1.5}>
                <ToggleChip
                    label="Auto rel"
                    active={patch.autoRelease}
                    accentColor={panel.accentColor}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.autoRelease, 'Auto rel')}
                    onClick={() => panel.setParam(GLUTEN_PARAM_IDS.autoRelease, !patch.autoRelease)}
                />
                <ToggleChip
                    label="Auto gain"
                    active={patch.autoMakeup}
                    accentColor={panel.accentColor}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.autoMakeup, 'Auto gain')}
                    onClick={() => panel.setParam(GLUTEN_PARAM_IDS.autoMakeup, !patch.autoMakeup)}
                />
            </Row>
        </ControlCard>
    );
}

function GlutenStageTwoCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;
    const stageAmountNotice = panel.gateFor(GLUTEN_PARAM_IDS.blendAmount, 'Stage 2').explanation;
    // The Stage-two chooser's refusal is per *option*, not per parameter, so its
    // notice is built from the option gates rather than through `cardNotice`.
    const stageTwoNotice = glutenCardNotice({
        labels: TOPOLOGIES.map((topology) => TOPOLOGY_META[topology].label),
        gates: TOPOLOGIES.map((option) => panel.stageTwoGate(option)),
    });

    return (
        <ControlCard title="Stage two" detail={stageTwoNotice}>
            <Row wrap gap={1.5}>
                {TOPOLOGIES.map((topology) => {
                    const active = patch.blendTopology === topology;
                    return (
                        <ToggleChip
                            key={topology}
                            label={TOPOLOGY_META[topology].label}
                            active={active}
                            accentColor={panel.accentColor}
                            gate={panel.stageTwoGate(topology)}
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.blendTopology, topology)}
                        />
                    );
                })}
            </Row>
            {stageAmountNotice ? (
                <p className="wrap-anywhere text-compact leading-snug text-muted-foreground">{stageAmountNotice}</p>
            ) : null}
            <Row wrap gap={1.5}>
                <Knob
                    deviceId={deviceId}
                    value={patch.blendAmount}
                    param={GLUTEN_PARAM_IDS.blendAmount}
                    label="Stage 2"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    unit="mix"
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.blendAmount, 'Stage 2')}
                />
            </Row>
        </ControlCard>
    );
}

function GlutenDynamicsSection({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <Grid gap={3} className="@[43rem]:grid-cols-2">
            <GlutenRangeAndTimingCard panel={panel} />
            <GlutenStageTwoCard panel={panel} />
        </Grid>
    );
}

function GlutenDetectorModeCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch } = panel;
    const detectorNotice = panel.cardNotice([[GLUTEN_PARAM_IDS.thrust, 'Thrust']]);
    const thrustGate = panel.gateFor(GLUTEN_PARAM_IDS.thrust, 'Thrust');

    return (
        <ControlCard title="Detector mode" detail={detectorNotice}>
            <Row wrap gap={1.5}>
                {(['rms', 'peak'] as const).map((mode) => {
                    const active = patch.detection === mode;
                    return (
                        <DawPluginChip
                            key={mode}
                            active={active}
                            tone="lavender"
                            size="sm"
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.detection, mode)}
                        >
                            {mode.toUpperCase()}
                        </DawPluginChip>
                    );
                })}
            </Row>
            <Row wrap gap={1.5}>
                {[0, 1, 2].map((thrust) => {
                    const labels = ['Thrust off', 'Thrust med', 'Thrust loud'];
                    const active = patch.thrust === thrust;
                    return (
                        <DawPluginChip
                            key={thrust}
                            active={active}
                            tone="lavender"
                            size="sm"
                            aria-disabled={thrustGate.isInert || undefined}
                            title={thrustGate.explanation ?? undefined}
                            onClick={() => {
                                if (thrustGate.isInert) {
                                    return;
                                }
                                panel.setParam(GLUTEN_PARAM_IDS.thrust, thrust);
                            }}
                        >
                            {labels[thrust]}
                        </DawPluginChip>
                    );
                })}
            </Row>
        </ControlCard>
    );
}

function GlutenDetectorLensCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, accentColor } = panel;

    return (
        <ControlCard title="Detector lens">
            <LensBar
                label="Attack"
                value={normalize(panel.effectiveAttack, panel.attackRange.min, panel.attackRange.max)}
                accentColor={accentColor}
            />
            <LensBar label="Release" value={normalize(patch.release, 25, 5000)} accentColor={accentColor} />
            <LensBar label="Knee" value={normalize(patch.knee, 0, 30)} accentColor={accentColor} />
        </ControlCard>
    );
}

function GlutenDetectorSection({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <Grid gap={3} className="@[43rem]:grid-cols-2">
            <GlutenDetectorModeCard panel={panel} />
            <GlutenDetectorLensCard panel={panel} />
        </Grid>
    );
}

function GlutenSidechainFilterToggles({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch } = panel;

    return (
        <Row wrap gap={1.5}>
            <ToggleChip
                label="HPF"
                active={patch.scHpfEnabled}
                accentColor={panel.accentColor}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scHpfEnabled, 'HPF')}
                onClick={() => panel.setParam(GLUTEN_PARAM_IDS.scHpfEnabled, !patch.scHpfEnabled)}
            />
            <ToggleChip
                label="LPF"
                active={patch.scLpfEnabled}
                accentColor={panel.accentColor}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scLpfEnabled, 'LPF')}
                onClick={() => panel.setParam(GLUTEN_PARAM_IDS.scLpfEnabled, !patch.scLpfEnabled)}
            />
            <ToggleChip
                label="SC EQ"
                active={patch.scEqEnabled}
                accentColor={panel.accentColor}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scEqEnabled, 'SC EQ')}
                onClick={() => panel.setParam(GLUTEN_PARAM_IDS.scEqEnabled, !patch.scEqEnabled)}
            />
        </Row>
    );
}

function GlutenSidechainFilterKnobs({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;

    return (
        <Grid gap={3} className="grid-cols-3 @[64rem]:grid-cols-5">
            <Knob
                deviceId={deviceId}
                value={patch.scHpfFreq}
                param={GLUTEN_PARAM_IDS.scHpfFreq}
                label="SC HPF"
                min={20}
                max={500}
                step={1}
                defaultValue={80}
                unit="Hz"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scHpfFreq, 'SC HPF')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.scLpfFreq}
                param={GLUTEN_PARAM_IDS.scLpfFreq}
                label="SC LPF"
                min={1000}
                max={MAX_AUDIBLE_FREQ_HZ}
                step={100}
                defaultValue={MAX_AUDIBLE_FREQ_HZ}
                unit="Hz"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scLpfFreq, 'SC LPF')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.scEqFreq}
                param={GLUTEN_PARAM_IDS.scEqFreq}
                label="SC EQ"
                min={MIN_AUDIBLE_FREQ_HZ}
                max={MAX_AUDIBLE_FREQ_HZ}
                step={10}
                defaultValue={1000}
                unit="Hz"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scEqFreq, 'SC EQ')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.scEqGain}
                param={GLUTEN_PARAM_IDS.scEqGain}
                label="EQ Gain"
                min={-18}
                max={18}
                step={0.5}
                defaultValue={0}
                unit="dB"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scEqGain, 'EQ Gain')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.scEqQ}
                param={GLUTEN_PARAM_IDS.scEqQ}
                label="EQ Q"
                min={0.1}
                max={10}
                step={0.1}
                defaultValue={1}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.scEqQ, 'EQ Q')}
            />
        </Grid>
    );
}

function GlutenSidechainFiltersCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const sidechainNotice = panel.cardNotice([
        [GLUTEN_PARAM_IDS.scHpfFreq, 'SC HPF'],
        [GLUTEN_PARAM_IDS.scLpfFreq, 'SC LPF'],
        [GLUTEN_PARAM_IDS.scEqFreq, 'SC EQ'],
        [GLUTEN_PARAM_IDS.scEqGain, 'EQ Gain'],
        [GLUTEN_PARAM_IDS.scEqQ, 'EQ Q'],
        [GLUTEN_PARAM_IDS.scHpfEnabled, 'HPF'],
        [GLUTEN_PARAM_IDS.scLpfEnabled, 'LPF'],
        [GLUTEN_PARAM_IDS.scEqEnabled, 'SC EQ toggle'],
    ]);

    return (
        <ControlCard title="Sidechain filters" detail={sidechainNotice}>
            <GlutenSidechainFilterToggles panel={panel} />
            <GlutenSidechainFilterKnobs panel={panel} />
        </ControlCard>
    );
}

function GlutenSidechainSourceCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch } = panel;
    const sourceNotice = panel.cardNotice([[GLUTEN_PARAM_IDS.extSidechain, 'Ext SC']]);

    return (
        <ControlCard title="Sidechain source" detail={sourceNotice}>
            <Row wrap gap={1.5}>
                <ToggleChip
                    label="Ext SC"
                    active={patch.extSidechain}
                    accentColor={panel.accentColor}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.extSidechain, 'Ext SC')}
                    onClick={() => panel.setParam(GLUTEN_PARAM_IDS.extSidechain, !patch.extSidechain)}
                />
            </Row>
            <LensBar label="HPF" value={normalize(patch.scHpfFreq, 20, 500)} accentColor={panel.accentColor} />
            <LensBar
                label="LPF"
                value={normalize(patch.scLpfFreq, SC_LPF_FREQ_RANGE.min, SC_LPF_FREQ_RANGE.max)}
                accentColor={panel.accentColor}
            />
            <LensBar label="Link" value={patch.stereoLink} accentColor={panel.accentColor} />
        </ControlCard>
    );
}

function GlutenSidechainSection({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <Grid gap={3} className="@[43rem]:grid-cols-2">
            <GlutenSidechainFiltersCard panel={panel} />
            <GlutenSidechainSourceCard panel={panel} />
        </Grid>
    );
}

function GlutenRoutingSection({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;
    const routingNotice = panel.cardNotice([[GLUTEN_PARAM_IDS.stereoLink, 'Link']]);

    return (
        <ControlCard title="Stereo routing" detail={routingNotice}>
            <Row wrap gap={1.5}>
                {(['stereo', 'mid', 'side', 'dual-mono'] as const).map((mode) => {
                    const active = patch.stereoMode === mode;
                    return (
                        <DawPluginChip
                            key={mode}
                            active={active}
                            tone="lavender"
                            size="sm"
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.stereoMode, mode)}
                        >
                            {mode === 'dual-mono' ? 'Dual mono' : mode}
                        </DawPluginChip>
                    );
                })}
            </Row>
            <Row wrap gap={1.5}>
                <Knob
                    deviceId={deviceId}
                    value={patch.stereoLink}
                    param={GLUTEN_PARAM_IDS.stereoLink}
                    label="Link"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={1}
                    unit="link"
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.stereoLink, 'Link')}
                />
            </Row>
        </ControlCard>
    );
}

function GlutenMonitoringCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;
    const monitorNotice = panel.cardNotice([
        [GLUTEN_PARAM_IDS.lookahead, 'Look'],
        [GLUTEN_PARAM_IDS.oversampling, 'Oversampling'],
        [GLUTEN_PARAM_IDS.deltaListen, 'Delta'],
        [GLUTEN_PARAM_IDS.gainMatchBypass, 'Match'],
    ]);
    // The three OS chips are one control, so they share one gate rather than
    // resolving the same row three times and risking three different sentences.
    const oversamplingGate = panel.gateFor(GLUTEN_PARAM_IDS.oversampling, 'Oversampling');

    return (
        <ControlCard title="Monitoring" detail={monitorNotice}>
            <Row wrap gap={1.5}>
                <ToggleChip
                    label="Delta"
                    active={patch.deltaListen}
                    accentColor={panel.accentColor}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.deltaListen, 'Delta')}
                    onClick={() => panel.setParam(GLUTEN_PARAM_IDS.deltaListen, !patch.deltaListen)}
                />
                <ToggleChip
                    label="Match"
                    active={patch.gainMatchBypass}
                    accentColor={panel.accentColor}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.gainMatchBypass, 'Match')}
                    onClick={() => panel.setParam(GLUTEN_PARAM_IDS.gainMatchBypass, !patch.gainMatchBypass)}
                />
            </Row>
            <Row role="group" aria-label="Oversampling" wrap gap={1.5}>
                <span className="text-micro uppercase tracking-[0.2em] text-muted-foreground">Oversampling</span>
                {OVERSAMPLING_FACTORS.map((factor) => {
                    const active = patch.oversampling === factor;
                    return (
                        <DawPluginChip
                            key={factor}
                            active={active}
                            tone="lavender"
                            size="sm"
                            aria-disabled={oversamplingGate.isInert || undefined}
                            title={oversamplingGate.explanation ?? undefined}
                            onClick={() => {
                                if (oversamplingGate.isInert) {
                                    return;
                                }
                                panel.setParam(GLUTEN_PARAM_IDS.oversampling, factor);
                            }}
                        >
                            {`${factor}×`}
                        </DawPluginChip>
                    );
                })}
            </Row>
            <Row wrap gap={1.5}>
                <Knob
                    deviceId={deviceId}
                    value={patch.lookahead}
                    param={GLUTEN_PARAM_IDS.lookahead}
                    label="Look"
                    min={0}
                    max={20}
                    step={0.5}
                    defaultValue={0}
                    unit="ms"
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.lookahead, 'Look')}
                />
            </Row>
        </ControlCard>
    );
}

function GlutenCharacterCard({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const characterNotice = panel.cardNotice(
        panel.characterStages.flatMap((topology) =>
            GLUTEN_TOPOLOGY_OWNED_CONTROLS[topology].map(
                (paramKey) => [paramKey, CHARACTER_CONTROL_LABELS[paramKey] ?? String(paramKey)] as const
            )
        )
    );

    return (
        <ControlCard title="Character" detail={characterNotice}>
            <GlutenCharacterControls panel={panel} />
        </ControlCard>
    );
}

function GlutenAdvancedSection({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <Grid gap={3} className="@[43rem]:grid-cols-2">
            <GlutenMonitoringCard panel={panel} />
            <GlutenCharacterCard panel={panel} />
        </Grid>
    );
}

export function GlutenSectionContent({ panel }: { panel: GlutenPanelModel }): ReactElement {
    if (panel.section === 'Dynamics') {
        return <GlutenDynamicsSection panel={panel} />;
    }
    if (panel.section === 'Detector') {
        return <GlutenDetectorSection panel={panel} />;
    }
    if (panel.section === 'Sidechain') {
        return <GlutenSidechainSection panel={panel} />;
    }
    if (panel.section === 'Routing') {
        return <GlutenRoutingSection panel={panel} />;
    }
    if (panel.section === 'Advanced') {
        return <GlutenAdvancedSection panel={panel} />;
    }
    return <GlutenPresetsSection panel={panel} />;
}

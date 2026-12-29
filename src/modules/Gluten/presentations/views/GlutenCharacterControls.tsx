import { type ReactElement } from 'react';

import { Grid, Row, Stack } from '#/components/layout';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { type GlutenTopology } from '../../models/GlutenPatch';
import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';

import { Knob, ToggleChip } from './GlutenPanelParts';
import { TOPOLOGY_META } from './glutenPanelModel';

import type { GlutenPanelModel } from './useGlutenPanel';

function GlutenCharacterHeading({
    panel,
    topology,
}: {
    panel: GlutenPanelModel;
    topology: GlutenTopology;
}): ReactElement | null {
    if (panel.characterStages.length < 2) {
        return null;
    }
    const role = topology === panel.patch.topology ? 'Primary' : 'Stage two';
    return (
        <div className="text-micro uppercase tracking-[0.26em] text-[var(--color-accent-lavender)]/68">
            {`${role} — ${TOPOLOGY_META[topology].label}`}
        </div>
    );
}

function GlutenFetCharacterKnobs({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId } = panel;

    return (
        <Grid cols={3} gapX={2} gapY={3}>
            <Knob
                deviceId={deviceId}
                value={patch.inputGain}
                param={GLUTEN_PARAM_IDS.inputGain}
                label="Input"
                min={-12}
                max={24}
                step={0.5}
                defaultValue={0}
                unit="dB"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.inputGain, 'Input')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.outputGain}
                param={GLUTEN_PARAM_IDS.outputGain}
                label="Output"
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={0}
                unit="dB"
                gate={panel.gateFor(GLUTEN_PARAM_IDS.outputGain, 'Output')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.xfmrDrive}
                param={GLUTEN_PARAM_IDS.xfmrDrive}
                label="Xfmr"
                min={0}
                max={3}
                step={0.01}
                defaultValue={1.2}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.xfmrDrive, 'Xfmr')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.jfetK3}
                param={GLUTEN_PARAM_IDS.jfetK3}
                label="Odd"
                min={0}
                max={0.5}
                step={0.01}
                defaultValue={0.15}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.jfetK3, 'Odd')}
            />
            <Knob
                deviceId={deviceId}
                value={patch.xfmrK2}
                param={GLUTEN_PARAM_IDS.xfmrK2}
                label="Even"
                min={0}
                max={0.3}
                step={0.01}
                defaultValue={0}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.xfmrK2, 'Even')}
            />
        </Grid>
    );
}

function GlutenFetCharacter({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, accentColor } = panel;

    return (
        <Stack gap={3}>
            <GlutenCharacterHeading panel={panel} topology="fet" />
            <GlutenFetCharacterKnobs panel={panel} />
            <ToggleChip
                label="All buttons"
                active={patch.allButtons}
                accentColor={accentColor}
                gate={panel.gateFor(GLUTEN_PARAM_IDS.allButtons, 'All buttons')}
                onClick={() => panel.setParam(GLUTEN_PARAM_IDS.allButtons, !patch.allButtons)}
            />
        </Stack>
    );
}

function GlutenOptoCharacter({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, accentColor } = panel;

    return (
        <Stack gap={2}>
            <GlutenCharacterHeading panel={panel} topology="opto" />
            <Row wrap gap={1.5}>
                {[false, true].map((mode, index) => {
                    const labels = ['Compress', 'Limit'];
                    const active = patch.limitMode === mode;
                    return (
                        <ToggleChip
                            key={labels[index]}
                            label={labels[index] ?? ''}
                            active={active}
                            accentColor={accentColor}
                            gate={panel.gateFor(GLUTEN_PARAM_IDS.limitMode, labels[index] ?? '')}
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.limitMode, mode)}
                        />
                    );
                })}
            </Row>
        </Stack>
    );
}

function GlutenDiodeCharacter({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, accentColor } = panel;

    return (
        <Stack gap={2}>
            <GlutenCharacterHeading panel={panel} topology="diode" />
            <Row wrap gap={1.5}>
                {[1, 2, 3, 4, 5].map((value) => {
                    const active = patch.recovery === value;
                    return (
                        <ToggleChip
                            key={value}
                            label={`Recovery ${value}`}
                            active={active}
                            accentColor={accentColor}
                            gate={panel.gateFor(GLUTEN_PARAM_IDS.recovery, `Recovery ${value}`)}
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.recovery, value)}
                        />
                    );
                })}
            </Row>
            <p className="text-compact leading-snug text-muted-foreground">
                Fixed release times: 50, 100, 400, 800 and 1500 ms. Low positions let the level spring back between
                hits; high positions hold the reduction through the tail.
            </p>
        </Stack>
    );
}

function GlutenVcaCharacter({ panel }: { panel: GlutenPanelModel }): ReactElement {
    const { patch, deviceId, accentColor } = panel;

    return (
        <Stack gap={3}>
            <GlutenCharacterHeading panel={panel} topology="vca" />
            <Grid cols={2} gap={2}>
                <Knob
                    deviceId={deviceId}
                    value={patch.vcaCharacter}
                    param={GLUTEN_PARAM_IDS.vcaCharacter}
                    label="Color"
                    min={0}
                    max={0.02}
                    step={0.001}
                    defaultValue={0.003}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.vcaCharacter, 'Color')}
                />
                <Knob
                    deviceId={deviceId}
                    value={patch.vcaType}
                    param={GLUTEN_PARAM_IDS.vcaType}
                    label="VCA type"
                    min={0}
                    max={2}
                    step={1}
                    defaultValue={1}
                    gate={panel.gateFor(GLUTEN_PARAM_IDS.vcaType, 'VCA type')}
                />
            </Grid>
            <Row wrap gap={1.5}>
                {[false, true].map((mode, index) => {
                    const labels = ['Feedback', 'Feed forward'];
                    const active = patch.feedForward === mode;
                    return (
                        <ToggleChip
                            key={labels[index]}
                            label={labels[index] ?? ''}
                            active={active}
                            accentColor={accentColor}
                            gate={panel.gateFor(GLUTEN_PARAM_IDS.feedForward, labels[index] ?? '')}
                            onClick={() => panel.setParam(GLUTEN_PARAM_IDS.feedForward, mode)}
                        />
                    );
                })}
            </Row>
        </Stack>
    );
}

export function GlutenCharacterControls({ panel }: { panel: GlutenPanelModel }): ReactElement {
    return (
        <>
            {panel.characterStages.includes('fet') ? <GlutenFetCharacter panel={panel} /> : null}
            {panel.characterStages.includes('opto') ? <GlutenOptoCharacter panel={panel} /> : null}
            {panel.characterStages.includes('diode') ? <GlutenDiodeCharacter panel={panel} /> : null}
            {panel.characterStages.includes('vca') ? <GlutenVcaCharacter panel={panel} /> : null}
        </>
    );
}

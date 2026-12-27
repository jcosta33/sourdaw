import { type ReactElement } from 'react';

import { Power } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Grid, Row, Stack } from '#/components/layout';

import { GrandBouleVisualizations } from '../components/GrandBouleVisualizations';
import { MidiCalibrationPanel } from '../components/MidiCalibrationPanel';
import { MorphPanel } from '../components/MorphPanel';
import { PerNoteEditor } from '../components/PerNoteEditor';
import { GRAND_BOULE_PER_NOTE_AVAILABLE } from '../helpers/perNoteAvailability';

import { EDITOR_SECTIONS, MICROPHONE_POSITIONS, TEMPERAMENT_OPTIONS } from './grandBoulePanelModel';
import { Knob, SectionCard } from './GrandBouleSectionPrimitives';
import { type GrandBoulePanelModel } from './useGrandBoulePanel';

type SectionProps = { panel: GrandBoulePanelModel };

export const GrandBoulePresetBar = ({ panel }: SectionProps): ReactElement => (
    <div className="grand-boule-window grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 px-2.5 py-1.5">
        <Row wrap gap={1.5} role="group" aria-label="Grand Boule presets" className="min-w-0">
            <span className="text-micro font-semibold uppercase tracking-wider text-muted-foreground">Presets</span>
            {panel.presets.map((preset) => (
                <DawPluginChip
                    key={preset.id}
                    caps={false}
                    choice
                    active={panel.matchingPresetId === preset.id}
                    className="min-w-0 whitespace-normal wrap-anywhere text-left"
                    title={preset.description}
                    onClick={() => panel.actions.loadPreset(preset.id)}
                >
                    {preset.name}
                </DawPluginChip>
            ))}
        </Row>
        <DawPluginChip tone="danger" size="sm" caps={false} className="shrink-0 gap-1" onClick={panel.actions.panic}>
            <Power aria-hidden="true" className="size-3.5" />
            Panic
        </DawPluginChip>
    </div>
);

export const GrandBouleMixCard = ({ panel }: SectionProps): ReactElement => (
    <SectionCard title="Mix" detail="Master, soundboard, sympathetic.">
        <Grid cols={3} gap={2}>
            <Knob
                value={panel.config.masterGain}
                onChange={panel.actions.setMasterGain}
                label="Master"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.1}
                readout={`${Math.round(panel.config.masterGain * 100)}%`}
            />
            <Knob
                value={panel.config.soundboardSend}
                onChange={panel.actions.setSoundboardSend}
                label="Board"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.6}
                readout={`${Math.round(panel.config.soundboardSend * 100)}%`}
            />
            <Knob
                value={panel.config.sympatheticSend}
                onChange={panel.actions.setSympatheticSend}
                label="Symp"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.25}
                readout={`${Math.round(panel.config.sympatheticSend * 100)}%`}
            />
        </Grid>
    </SectionCard>
);

export const GrandBouleRadiationCard = ({ panel }: SectionProps): ReactElement => (
    <SectionCard title="Radiation" detail="Audible lid transfer and microphone perspective.">
        <Grid cols={2} gap={2} className="items-center">
            <Knob
                value={panel.config.lidPosition}
                onChange={panel.actions.setLidPosition}
                label="Lid position"
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
                readout={`${Math.round(panel.config.lidPosition * 100)}% open`}
            />
            <Stack as="label" gap={1} className="min-w-0 items-start text-caption text-muted-foreground">
                Microphone
                <DawCompactSelect
                    aria-label="Microphone position"
                    className="max-w-full"
                    value={panel.config.micPosition}
                    onChange={(event) => panel.actions.setMicPosition(Number(event.currentTarget.value))}
                >
                    {MICROPHONE_POSITIONS.map((position) => (
                        <option key={position.value} value={position.value}>
                            {position.label}
                        </option>
                    ))}
                </DawCompactSelect>
            </Stack>
        </Grid>
    </SectionCard>
);

export const GrandBouleVoicingCard = ({ panel }: SectionProps): ReactElement => (
    <SectionCard title="Voicing" detail="Stretched tuning, attack bite and velocity curve.">
        <Grid cols={3} gap={2}>
            <Knob
                value={panel.config.stretchAmount}
                onChange={panel.actions.setStretch}
                label="Stretch"
                min={0}
                max={2}
                step={0.01}
                defaultValue={1.0}
                readout={`${Math.round(panel.config.stretchAmount * 100)}%`}
            />
            <Knob
                value={panel.config.attackBite}
                onChange={panel.actions.setAttackBite}
                label="Bite"
                min={0}
                max={2}
                step={0.01}
                defaultValue={1.0}
                readout={`${Math.round(panel.config.attackBite * 100)}%`}
            />
            <Knob
                value={panel.parameters.velocityCurve}
                onChange={panel.actions.setVelocityCurve}
                label="Curve"
                min={0.5}
                max={2}
                step={0.05}
                defaultValue={1.0}
                readout={panel.velocityReadout}
            />
        </Grid>
    </SectionCard>
);

export const GrandBouleEditorTabs = ({ panel }: SectionProps): ReactElement => (
    <Row as="nav" wrap gap={1.5} aria-label="Grand Boule sections">
        {EDITOR_SECTIONS.map(({ id, label }) => (
            <DawPluginChip
                key={id}
                active={panel.editorSection === id}
                caps={false}
                aria-controls={`${panel.editorSectionId}-${id}`}
                onClick={() => panel.setEditorSection(id)}
            >
                {label}
            </DawPluginChip>
        ))}
    </Row>
);

export const GrandBoulePerformanceSection = ({ panel }: SectionProps): ReactElement => (
    <div id={`${panel.editorSectionId}-performance`} hidden={panel.editorSection !== 'performance'}>
        <SectionCard title="Pedals and tuning">
            <Row wrap gap={3}>
                <Knob
                    value={panel.pedals.sustain}
                    onChange={panel.actions.setSustain}
                    label="Sustain"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    readout={`${Math.round(panel.pedals.sustain * 100)}%`}
                />
                <Stack gap={2}>
                    <Row gap={2}>
                        <span className="text-caption uppercase tracking-[0.18em] text-foreground">Una corda</span>
                        <DawPluginToggle
                            aria-label="Una corda"
                            pressed={panel.pedals.unaCorda}
                            tone="neutral"
                            onClick={() => panel.actions.setUnaCorda(!panel.pedals.unaCorda)}
                        />
                    </Row>
                    <Row gap={2}>
                        <span className="text-caption uppercase tracking-[0.18em] text-foreground">Sostenuto</span>
                        <DawPluginToggle
                            aria-label="Sostenuto"
                            pressed={panel.pedals.sostenuto}
                            tone="neutral"
                            onClick={() => panel.actions.setSostenuto(!panel.pedals.sostenuto)}
                        />
                    </Row>
                </Stack>
            </Row>
            <Row as="label" wrap gap={2} className="text-caption text-muted-foreground">
                <span>Temperament</span>
                <DawCompactSelect
                    className="max-w-full"
                    value={panel.temperament}
                    onChange={(event) => {
                        const value = Number(event.currentTarget.value);
                        const option = TEMPERAMENT_OPTIONS.find((candidate) => candidate.value === value);
                        if (option) {
                            panel.actions.setTemperament(option.value);
                        }
                    }}
                >
                    {TEMPERAMENT_OPTIONS.map(({ value, label }) => (
                        <option key={value} value={value}>
                            {label}
                        </option>
                    ))}
                </DawCompactSelect>
            </Row>
        </SectionCard>
    </div>
);

export const GrandBouleMorphSection = ({ panel }: SectionProps): ReactElement => (
    <div id={`${panel.editorSectionId}-morph`} hidden={panel.editorSection !== 'morph'}>
        <MorphPanel
            morph={panel.morph}
            onMorphPositionChange={panel.actions.setMorphPosition}
            onLayerBalanceChange={panel.actions.setMorphBalance}
            onModelAChange={(modelId) => panel.actions.setMorphModel('modelA', modelId)}
            onModelBChange={(modelId) => panel.actions.setMorphModel('modelB', modelId)}
            onEnabledChange={panel.actions.setMorphEnabled}
        />
    </div>
);

export const GrandBouleCalibrationSection = ({ panel }: SectionProps): ReactElement => (
    <div id={`${panel.editorSectionId}-calibration`} hidden={panel.editorSection !== 'calibration'}>
        <MidiCalibrationPanel
            calibration={panel.midiCalibration}
            showHistogram={panel.editorSection === 'calibration'}
            lastVelocity={panel.lastVelocity}
            onVelocityCurveExponentChange={panel.actions.setVelocityCurveExponent}
            onVelocityFloorChange={panel.actions.setVelocityFloor}
            onVelocityCeilingChange={panel.actions.setVelocityCeiling}
            onCcSmoothingMsChange={panel.actions.setCcSmoothingMs}
            onSustainThresholdChange={panel.actions.setSustainThreshold}
            onReset={panel.actions.resetMidiCalibration}
        />
    </div>
);

export const GrandBoulePerNoteSection = ({ panel }: SectionProps): ReactElement => (
    <div id={`${panel.editorSectionId}-per-note`} hidden={panel.editorSection !== 'per-note'}>
        <SectionCard title="Per-note" detail="Key-specific parameter editing.">
            {GRAND_BOULE_PER_NOTE_AVAILABLE ? (
                <PerNoteEditor
                    perNoteOverrides={panel.perNoteOverrides}
                    onParamChange={panel.actions.setPerNoteParam}
                    onReset={panel.actions.resetPerNote}
                />
            ) : (
                <DawBlockedState
                    compact
                    eyebrow="Per-Note Voicing"
                    title="Per-note voicing not yet active"
                    description="Per-key overrides are captured but the piano engine does not apply them yet."
                    summary="These controls return once the per-note engine path lands."
                />
            )}
        </SectionCard>
    </div>
);

export const GrandBouleVisualizationArea = ({ panel }: SectionProps): ReactElement => (
    <div
        className={
            panel.openVisualizations.length > 0
                ? 'grid items-start gap-2 @[42rem]:grid-cols-[minmax(0,3fr)_minmax(14rem,2fr)]'
                : 'grid gap-2'
        }
    >
        <GrandBouleVisualizations
            visualizationId={panel.visualizationId}
            deviceId={panel.deviceId}
            activeNotes={panel.activeNotes}
            sustainPedal={panel.pedals.sustain}
            lidPosition={panel.config.lidPosition}
            analyser={panel.analyser}
            sampleRate={panel.engineSampleRate}
            openVisualizations={panel.openVisualizations}
            onPreviewHoldChange={panel.setPianoPreviewHeld}
            onPreviewNote={panel.handlePreviewNote}
        />
        <div className="min-w-0">
            <GrandBoulePerformanceSection panel={panel} />
            <GrandBouleMorphSection panel={panel} />
            <GrandBouleCalibrationSection panel={panel} />
            <GrandBoulePerNoteSection panel={panel} />
        </div>
    </div>
);

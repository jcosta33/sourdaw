/**
 * Oscillator engine and waveform controls with a waveform preview.
 */
import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { OscillatorWaveform } from '#/components/daw/visualizers/OscillatorWaveform';
import { Row, Stack } from '#/components/layout';

import { ENGINE_NAMES, WAVEFORM_NAMES, NOISE_COLOR_NAMES } from '../../models/FermenterPatch';

const WAVEFORM_KEYS = ['sine', 'sawtooth', 'square', 'triangle'] as const;

type OscillatorSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    activeLayer: number;
    numLayers: number;
    engine: number;
    waveform: number;
    level: number;
    coarse: number;
    fine: number;
    pulseWidth: number;
    noiseLevel: number;
    noiseColor: number;
    onEngineChange: (v: number) => void;
    onWaveformChange: (wf: number) => void;
    onLevelChange: (v: number) => void;
    onCoarseChange: (v: number) => void;
    onFineChange: (v: number) => void;
    onPulseWidthChange: (v: number) => void;
    onNoiseLevelChange: (v: number) => void;
    onNoiseColorChange: (v: number) => void;
};

export const OscillatorSection = ({
    rotaryKnob: Knob = RotaryKnob,
    activeLayer,
    numLayers,
    engine,
    waveform,
    level,
    coarse,
    fine,
    pulseWidth,
    noiseLevel,
    noiseColor,
    onEngineChange,
    onWaveformChange,
    onLevelChange,
    onCoarseChange,
    onFineChange,
    onPulseWidthChange,
    onNoiseLevelChange,
    onNoiseColorChange,
}: OscillatorSectionProps): ReactElement => {
    const wfKey = WAVEFORM_KEYS[waveform] ?? 'sawtooth';
    const showPW = engine === 1 && waveform === 2;

    return (
        <Stack gap={2} role="group" aria-label="Oscillator edit context" className="w-full min-w-0 max-w-[300px]">
            <div className="text-xs font-medium text-foreground">
                Layer {activeLayer + 1} edit target
                {activeLayer >= numLayers ? ' · inactive' : null}
            </div>
            {numLayers > 1 || activeLayer >= numLayers ? (
                <div className="text-xs text-muted-foreground">Patch settings may differ from individual layers</div>
            ) : null}
            <Row role="group" aria-label="Oscillator engine" align="stretch" wrap gap={0.5}>
                {ENGINE_NAMES.map((name, i) => (
                    <DawPluginChip
                        key={name}
                        active={engine === i}
                        tone="cyan"
                        size="xs"
                        onClick={() => onEngineChange(i)}
                    >
                        {name}
                    </DawPluginChip>
                ))}
            </Row>

            {/* Waveform selector */}
            <Row role="group" aria-label="Oscillator waveform" align="stretch" wrap gap={0.5}>
                {WAVEFORM_NAMES.map((name, i) => (
                    <DawPluginChip
                        key={name}
                        active={waveform === i}
                        tone="lavender"
                        size="xs"
                        shape="soft"
                        onClick={() => onWaveformChange(i)}
                    >
                        {name}
                    </DawPluginChip>
                ))}
            </Row>

            {engine === 0 || engine === 1 ? (
                <div>
                    <div className="text-xs text-muted-foreground">
                        {showPW ? 'Patch waveform model · pulse width not shown' : 'Patch waveform model'}
                    </div>
                    <div className="overflow-clip rounded-md border border-border/20 bg-black/20 [&>canvas]:max-w-full">
                        <OscillatorWaveform
                            waveform={wfKey}
                            osc2Waveform={wfKey}
                            osc2Mix={0}
                            detune={0}
                            width={290}
                            height={52}
                        />
                    </div>
                </div>
            ) : (
                <div className="text-xs text-muted-foreground">
                    Stored patch waveform setting · model available for Wavetable and Analog
                </div>
            )}

            {/* Knob row: Level + Coarse + Fine + (PW) */}
            <Row align="end" wrap gap={2}>
                <Knob
                    paramId="oscLevel"
                    value={level}
                    onChange={onLevelChange}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.8}
                    size="lg"
                    label="Level"
                    tone="sage"
                />
                <Knob
                    paramId="oscCoarse"
                    value={coarse}
                    onChange={onCoarseChange}
                    min={-24}
                    max={24}
                    step={1}
                    defaultValue={0}
                    size="lg"
                    label="Coarse"
                    tone="sage"
                />
                <Knob
                    paramId="oscFine"
                    value={fine}
                    onChange={onFineChange}
                    min={-100}
                    max={100}
                    step={0.1}
                    defaultValue={0}
                    size="lg"
                    label="Fine"
                    tone="sage"
                />
                {showPW ? (
                    <Knob
                        paramId="pulseWidth"
                        value={pulseWidth}
                        onChange={onPulseWidthChange}
                        min={0.05}
                        max={0.95}
                        step={0.01}
                        defaultValue={0.5}
                        size="lg"
                        label="PW"
                        tone="sage"
                    />
                ) : null}
            </Row>

            {/* Noise sub-row */}
            <Row align="end" wrap gap={2} className="pt-1 border-t border-border/15">
                <Knob
                    paramId="noiseLevel"
                    value={noiseLevel}
                    onChange={onNoiseLevelChange}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    size="md"
                    label="Noise"
                    tone="sage"
                />
                <Row align="stretch" wrap gap={0.5} className="pb-2">
                    {NOISE_COLOR_NAMES.map((name, i) => (
                        <DawPluginChip
                            key={name}
                            active={noiseColor === i}
                            tone="neutral"
                            size="xs"
                            caps={false}
                            onClick={() => onNoiseColorChange(i)}
                        >
                            {name}
                        </DawPluginChip>
                    ))}
                </Row>
            </Row>
        </Stack>
    );
};

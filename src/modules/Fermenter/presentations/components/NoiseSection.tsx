/**
 * Noise controls — noise level and noise color.
 */
import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Row } from '#/components/layout';

import { NOISE_COLOR_NAMES } from '../../models/FermenterPatch';

type NoiseSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    noiseLevel: number;
    noiseColor: number;
    onNoiseLevelChange: (v: number) => void;
    onNoiseColorChange: (v: number) => void;
};

export const NoiseSection = ({
    rotaryKnob: Knob = RotaryKnob,
    noiseLevel,
    noiseColor,
    onNoiseLevelChange,
    onNoiseColorChange,
}: NoiseSectionProps): ReactElement => {
    return (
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
    );
};

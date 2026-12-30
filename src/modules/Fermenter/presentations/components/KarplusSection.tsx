/**
 * The String engine's group in the Oscillator tab's row.
 */
import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { fermenterParamDefault } from './fermenterParamDefault';
import { formatPercent, speakPercent } from './knobValueText';
import { namedKnob } from './namedKnob';
import { PartGroup } from './PartGroup';

const DampingKnob = namedKnob('String damping');
const BrightnessKnob = namedKnob('String brightness');

type KarplusSectionProps = {
    className?: string;
    damping: number;
    brightness: number;
    onDampingChange: (v: number) => void;
    onBrightnessChange: (v: number) => void;
};

export const KarplusSection = ({
    className = '',
    damping,
    brightness,
    onDampingChange,
    onBrightnessChange,
}: KarplusSectionProps): ReactElement => (
    <PartGroup name="String" className={className}>
        <div className="grid grid-cols-2 justify-items-center">
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={DampingKnob}
                paramId="ksDamping"
                name="Damping"
                valueText={formatPercent(damping)}
                spokenText={speakPercent(damping)}
                value={damping}
                onChange={onDampingChange}
                min={0}
                max={0.99}
                step={0.01}
                defaultValue={fermenterParamDefault('ksDamping')}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={BrightnessKnob}
                paramId="ksBrightness"
                name="Brightness"
                valueText={formatPercent(brightness)}
                spokenText={speakPercent(brightness)}
                value={brightness}
                onChange={onBrightnessChange}
                min={0.1}
                max={1}
                step={0.01}
                defaultValue={fermenterParamDefault('ksBrightness')}
            />
        </div>
    </PartGroup>
);

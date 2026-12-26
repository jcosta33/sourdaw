/**
 * The Granular engine's group in the Oscillator tab's row.
 */
import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { fermenterParamDefault } from './fermenterParamDefault';
import {
    formatDensity,
    formatMilliseconds,
    formatPercent,
    formatSpan,
    speakDensity,
    speakMilliseconds,
    speakPercent,
    speakSpan,
} from './knobValueText';
import { namedKnob } from './namedKnob';
import { PartGroup } from './PartGroup';

const DensityKnob = namedKnob('Granular density');
const SizeKnob = namedKnob('Granular size');
const PositionKnob = namedKnob('Granular position');
const SprayKnob = namedKnob('Granular spray');
const PitchKnob = namedKnob('Granular pitch variation');
const PanSpreadKnob = namedKnob('Granular pan spread');

type GranularSectionProps = {
    className?: string;
    density: number;
    size: number;
    position: number;
    spray: number;
    pitchVar: number;
    panSpread: number;
    onParam: (key: string, value: number) => void;
};

type CloudKnobsProps = Pick<GranularSectionProps, 'density' | 'size' | 'position' | 'onParam'>;

const CloudKnobs = ({ density, size, position, onParam }: CloudKnobsProps): ReactElement => (
    <>
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={DensityKnob}
            paramId="grainDensity"
            name="Density"
            valueText={formatDensity(density)}
            spokenText={speakDensity(density)}
            value={density}
            onChange={(value) => onParam('grainDensity', value)}
            min={1}
            max={100}
            step={1}
            defaultValue={fermenterParamDefault('grainDensity')}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={SizeKnob}
            paramId="grainSize"
            name="Size"
            valueText={formatMilliseconds(size)}
            spokenText={speakMilliseconds(size)}
            value={size}
            onChange={(value) => onParam('grainSize', value)}
            min={5}
            max={500}
            step={1}
            defaultValue={fermenterParamDefault('grainSize')}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={PositionKnob}
            paramId="grainPosition"
            name="Position"
            valueText={formatPercent(position)}
            spokenText={speakPercent(position)}
            value={position}
            onChange={(value) => onParam('grainPosition', value)}
            min={0}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('grainPosition')}
        />
    </>
);

type ScatterKnobsProps = Pick<GranularSectionProps, 'spray' | 'pitchVar' | 'panSpread' | 'onParam'>;

const ScatterKnobs = ({ spray, pitchVar, panSpread, onParam }: ScatterKnobsProps): ReactElement => (
    <>
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={SprayKnob}
            paramId="grainSpray"
            name="Spray"
            valueText={formatPercent(spray)}
            spokenText={speakPercent(spray)}
            value={spray}
            onChange={(value) => onParam('grainSpray', value)}
            min={0}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('grainSpray')}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={PitchKnob}
            paramId="grainPitchVar"
            name="Pitch"
            valueText={formatSpan(pitchVar)}
            spokenText={speakSpan(pitchVar)}
            value={pitchVar}
            onChange={(value) => onParam('grainPitchVar', value)}
            min={0}
            max={12}
            step={0.1}
            defaultValue={fermenterParamDefault('grainPitchVar')}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={PanSpreadKnob}
            paramId="grainPanSpread"
            name="Spread"
            valueText={formatPercent(panSpread)}
            spokenText={speakPercent(panSpread)}
            value={panSpread}
            onChange={(value) => onParam('grainPanSpread', value)}
            min={0}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('grainPanSpread')}
        />
    </>
);

export const GranularSection = ({ className = '', onParam, ...values }: GranularSectionProps): ReactElement => (
    <PartGroup name="Grains" className={className}>
        {/* Six across from 18rem, where each still has 48px; three and three below. */}
        <div className="grid grid-cols-3 justify-items-center gap-y-3.5 @min-[18rem]/inspector:grid-cols-6">
            <CloudKnobs density={values.density} size={values.size} position={values.position} onParam={onParam} />
            <ScatterKnobs
                spray={values.spray}
                pitchVar={values.pitchVar}
                panSpread={values.panSpread}
                onParam={onParam}
            />
        </div>
    </PartGroup>
);

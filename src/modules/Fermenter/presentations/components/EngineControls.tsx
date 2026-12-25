/**
 * The group that stands where Unison stands, for the engines that have their own controls.
 */
import { type ReactElement } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { type FermenterPatch } from '../../models/FermenterPatch';

import { AdditiveSection } from './AdditiveSection';
import { CrumbsSection } from './CrumbsSection';
import { FmModulation } from './FmSection';
import { GranularSection } from './GranularSection';
import { KarplusSection } from './KarplusSection';

type EngineControlsProps = {
    /** Draws FM's knobs, which alone of these offer MIDI learn. */
    rotaryKnob?: RotaryKnobComponent;
    className: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

export const EngineControls = ({
    rotaryKnob,
    className,
    patch,
    onParam,
}: EngineControlsProps): ReactElement | null => {
    if (patch.oscEngine === 2) {
        return (
            <FmModulation
                rotaryKnob={rotaryKnob}
                className={className}
                algorithm={patch.fmAlgorithm}
                feedback={patch.fmFeedback}
                modAmount={patch.fmModAmount}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 3) {
        return (
            <KarplusSection
                className={className}
                damping={patch.ksDamping}
                brightness={patch.ksBrightness}
                onDampingChange={(value) => onParam('ksDamping', value)}
                onBrightnessChange={(value) => onParam('ksBrightness', value)}
            />
        );
    }

    if (patch.oscEngine === 4) {
        return (
            <GranularSection
                className={className}
                density={patch.grainDensity}
                size={patch.grainSize}
                position={patch.grainPosition}
                spray={patch.grainSpray}
                pitchVar={patch.grainPitchVar}
                panSpread={patch.grainPanSpread}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 5) {
        return (
            <AdditiveSection
                className={className}
                partials={patch.additivePartials}
                tilt={patch.additiveTilt}
                oddEmphasis={patch.additiveOdd}
                inharmonicity={patch.additiveInharm}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 6) {
        return (
            <CrumbsSection
                className={className}
                mode={patch.samplerMode}
                start={patch.samplerStart}
                end={patch.samplerEnd}
                onParam={onParam}
            />
        );
    }

    return null;
};

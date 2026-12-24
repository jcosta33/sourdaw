/**
 * The controls that belong to the active oscillator engine. Engines without their own section take unison.
 */
import { type ReactElement } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { type FermenterPatch } from '../../models/FermenterPatch';

import { AdditiveSection } from './AdditiveSection';
import { CrumbsSection } from './CrumbsSection';
import { FmSection } from './FmSection';
import { GranularSection } from './GranularSection';
import { KarplusSection } from './KarplusSection';
import { UnisonSection } from './UnisonSection';

type EngineControlsProps = {
    rotaryKnob?: RotaryKnobComponent;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

export const EngineControls = ({ rotaryKnob, patch, onParam }: EngineControlsProps): ReactElement => {
    if (patch.oscEngine === 2) {
        return (
            <FmSection
                rotaryKnob={rotaryKnob}
                algorithm={patch.fmAlgorithm}
                ratios={[patch.fmRatio1, patch.fmRatio2, patch.fmRatio3, patch.fmRatio4]}
                levels={[patch.fmLevel1, patch.fmLevel2, patch.fmLevel3, patch.fmLevel4]}
                feedback={patch.fmFeedback}
                modAmount={patch.fmModAmount}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 3) {
        return (
            <KarplusSection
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
                mode={patch.samplerMode}
                start={patch.samplerStart}
                end={patch.samplerEnd}
                onParam={onParam}
            />
        );
    }

    return (
        <UnisonSection
            rotaryKnob={rotaryKnob}
            voices={patch.unisonVoices}
            detune={patch.unisonDetune}
            spread={patch.unisonSpread}
            onVoicesChange={(value) => onParam('unisonVoices', value)}
            onDetuneChange={(value) => onParam('unisonDetune', value)}
            onSpreadChange={(value) => onParam('unisonSpread', value)}
        />
    );
};

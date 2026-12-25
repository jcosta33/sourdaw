/**
 * The Additive engine's group in the Oscillator tab's row.
 */
import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { additiveOddReason, additiveTiltReason, playedPartials } from './engineControlReasons';
import { fermenterParamDefault } from './fermenterParamDefault';
import {
    formatDecibels,
    formatFinePercent,
    formatPercent,
    speakDecibels,
    speakFinePercent,
    speakPercent,
} from './knobValueText';
import { namedKnob } from './namedKnob';
import { ReasonKnob } from './ReasonKnob';
import { PartGroup } from './PartGroup';

const PartialsKnob = namedKnob('Additive partials');
const TiltKnob = namedKnob('Additive tilt');
const OddKnob = namedKnob('Additive odd emphasis');
const InharmKnob = namedKnob('Additive inharmonicity');

type AdditiveSectionProps = {
    className?: string;
    partials: number;
    tilt: number;
    oddEmphasis: number;
    inharmonicity: number;
    onParam: (key: string, value: number) => void;
};

type SeriesKnobsProps = Pick<AdditiveSectionProps, 'partials' | 'tilt' | 'onParam'>;

const SeriesKnobs = ({ partials, tilt, onParam }: SeriesKnobsProps): ReactElement => {
    const played = playedPartials(partials);

    return (
        <>
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={PartialsKnob}
                paramId="additivePartials"
                name="Partials"
                valueText={String(played)}
                value={played}
                onChange={(value) => onParam('additivePartials', value)}
                min={1}
                max={64}
                step={1}
                // The engine plays whole partials, so Shift cannot move by less.
                fineStep={1}
                defaultValue={fermenterParamDefault('additivePartials')}
            />
            <ReasonKnob
                reason={additiveTiltReason(partials)}
                rotaryKnob={TiltKnob}
                paramId="additiveTilt"
                name="Tilt"
                valueText={formatDecibels(tilt)}
                spokenText={speakDecibels(tilt)}
                value={tilt}
                onChange={(value) => onParam('additiveTilt', value)}
                min={-6}
                max={6}
                step={0.1}
                defaultValue={fermenterParamDefault('additiveTilt')}
                bipolar
            />
        </>
    );
};

export const AdditiveSection = ({
    className = '',
    partials,
    tilt,
    oddEmphasis,
    inharmonicity,
    onParam,
}: AdditiveSectionProps): ReactElement => (
    <PartGroup name="Partials" className={className}>
        <div className="grid grid-cols-4 justify-items-center">
            <SeriesKnobs partials={partials} tilt={tilt} onParam={onParam} />
            <ReasonKnob
                reason={additiveOddReason(partials)}
                rotaryKnob={OddKnob}
                paramId="additiveOdd"
                name="Odd"
                valueText={formatPercent(oddEmphasis)}
                spokenText={speakPercent(oddEmphasis)}
                value={oddEmphasis}
                onChange={(value) => onParam('additiveOdd', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={fermenterParamDefault('additiveOdd')}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={InharmKnob}
                paramId="additiveInharm"
                name="Inharm"
                valueText={formatFinePercent(inharmonicity)}
                spokenText={speakFinePercent(inharmonicity)}
                value={inharmonicity}
                onChange={(value) => onParam('additiveInharm', value)}
                min={0}
                max={0.1}
                step={0.001}
                defaultValue={fermenterParamDefault('additiveInharm')}
            />
        </div>
    </PartGroup>
);

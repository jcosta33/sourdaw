/**
 * The envelopes of the Envelopes tab: the keys that choose which one the picture lets you drag, the picture of
 * both, then the knobs of both. The choice is view state: nothing saves it. The picture takes the height the
 * others leave.
 */
import { type ReactElement, useState } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { type EnvelopeSettings, type EnvelopeStage } from '../../models/FermenterEnvelopeShape';
import { type ReadPatchValue } from '../hooks/readPatchValue';

import { EnvelopeDisplay, type EnvelopeName } from './EnvelopeDisplay';
import { EnvelopeKnobs } from './EnvelopeKnobs';
import { fermenterParamDefault } from './fermenterParamDefault';
import { NamedKnobBaseContext } from './namedKnob';
import { PartGroove, PartGroup } from './PartGroup';
import { ReachKnob } from './ReachKnob';

const AMP_KEYS = {
    attack: 'ampAttack',
    decay: 'ampDecay',
    sustain: 'ampSustain',
    release: 'ampRelease',
} as const;

const FILTER_KEYS = {
    attack: 'filterAttack',
    decay: 'filterDecay',
    sustain: 'filterSustain',
    release: 'filterRelease',
} as const;

const ENVELOPE_NAMES: readonly EnvelopeName[] = ['Amp', 'Filter'];

type EnvelopeSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    ampA: number;
    ampD: number;
    ampS: number;
    ampR: number;
    filterA: number;
    filterD: number;
    filterS: number;
    filterR: number;
    onAmpChange: (key: (typeof AMP_KEYS)[EnvelopeStage], value: number) => void;
    onFilterChange: (key: (typeof FILTER_KEYS)[EnvelopeStage], value: number) => void;
    readPatchValue: ReadPatchValue;
};

/** A stored value that is no number is shown as the parameter's default. */
function readableSettings(keys: typeof AMP_KEYS | typeof FILTER_KEYS, stored: EnvelopeSettings): EnvelopeSettings {
    const read = (stage: EnvelopeStage): number =>
        Number.isFinite(stored[stage]) ? stored[stage] : fermenterParamDefault(keys[stage]);

    return { attack: read('attack'), decay: read('decay'), sustain: read('sustain'), release: read('release') };
}

// The two groups stand side by side once each of their four knobs has at least 48px.
const LAYOUT = {
    grid: '@min-[28rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,1fr)]',
    groove: '@min-[28rem]/inspector:daw-groove-y @min-[28rem]/inspector:h-auto',
};

export const EnvelopeSection = ({
    rotaryKnob = ReachKnob,
    onAmpChange,
    onFilterChange,
    readPatchValue,
    ...values
}: EnvelopeSectionProps): ReactElement => {
    const [chosen, setChosen] = useState<EnvelopeName>('Amp');
    const amp = readableSettings(AMP_KEYS, {
        attack: values.ampA,
        decay: values.ampD,
        sustain: values.ampS,
        release: values.ampR,
    });
    const filter = readableSettings(FILTER_KEYS, {
        attack: values.filterA,
        decay: values.filterD,
        sustain: values.filterS,
        release: values.filterR,
    });
    const changeAmp = (stage: EnvelopeStage, value: number) => onAmpChange(AMP_KEYS[stage], value);
    const changeFilter = (stage: EnvelopeStage, value: number) => onFilterChange(FILTER_KEYS[stage], value);

    return (
        <NamedKnobBaseContext value={rotaryKnob}>
            <div className="flex min-w-0 flex-1 flex-col gap-3.5">
                <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                    <div className="w-fit max-w-full">
                        <DawKeySlot size="panel" role="group" aria-label="Envelope to edit">
                            {ENVELOPE_NAMES.map((name) => (
                                <Button
                                    key={name}
                                    type="button"
                                    variant="segment"
                                    size="panel-segment"
                                    aria-pressed={chosen === name}
                                    onClick={() => setChosen(name)}
                                >
                                    {name}
                                </Button>
                            ))}
                        </DawKeySlot>
                    </div>
                    <EnvelopeDisplay
                        chosen={chosen}
                        amp={amp}
                        filter={filter}
                        onChange={chosen === 'Amp' ? changeAmp : changeFilter}
                        readStage={(stage) => readPatchValue((chosen === 'Amp' ? AMP_KEYS : FILTER_KEYS)[stage])}
                    />
                </div>
                <div className={`grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5 ${LAYOUT.grid}`}>
                    <PartGroup name="Amp envelope" className="">
                        <EnvelopeKnobs keys={AMP_KEYS} settings={amp} onChange={changeAmp} />
                    </PartGroup>
                    <PartGroove className={LAYOUT.groove} />
                    <PartGroup name="Filter envelope" className="">
                        <EnvelopeKnobs keys={FILTER_KEYS} settings={filter} onChange={changeFilter} />
                    </PartGroup>
                </div>
            </div>
        </NamedKnobBaseContext>
    );
};

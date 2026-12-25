import { use } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { MidiLearnRotaryKnob } from '#/modules/ControlSurface/presentations/views';

import { MacroReachContext } from '../components/MacroReachContext';

/** The MIDI learn knob, with the arc of the chosen macro when that macro moves the knob's parameter. */
export const MacroReachKnob: RotaryKnobComponent = (props) => {
    const reachByParam = use(MacroReachContext);
    const reach = props.paramId ? reachByParam.get(props.paramId) : undefined;

    return <MidiLearnRotaryKnob {...props} reach={reach} />;
};

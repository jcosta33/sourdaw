import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { MidiLearnRotaryKnob } from '#/modules/ControlSurface/presentations/views';

import { useMacroReach } from '../components/MacroReachContext';

/** The MIDI learn knob, with the arc of the chosen macro when that macro moves the knob's parameter. */
export const MacroReachKnob: RotaryKnobComponent = (props) => {
    const reach = useMacroReach(props.paramId);

    return <MidiLearnRotaryKnob {...props} reach={reach} />;
};

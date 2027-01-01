import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { useMacroReach } from './MacroReachContext';

/** A knob without MIDI learn, with the arc of the chosen macro when that macro moves its parameter. */
export const ReachKnob: RotaryKnobComponent = (props) => {
    const reach = useMacroReach(props.paramId);

    return <RotaryKnob {...props} reach={reach} />;
};

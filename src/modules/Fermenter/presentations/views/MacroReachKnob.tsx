import { use } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { MidiLearnRotaryKnob } from '#/modules/ControlSurface/presentations/views';

import { useMacroReach } from '../components/MacroReachContext';

import { FermenterDeviceContext } from './FermenterDeviceContext';

/** The MIDI learn knob, with the arc of the chosen macro when that macro moves the knob's parameter. */
export const MacroReachKnob: RotaryKnobComponent = (props) => {
    const deviceId = use(FermenterDeviceContext);
    const reach = useMacroReach(props.paramId);

    return <MidiLearnRotaryKnob {...props} deviceId={deviceId} reach={reach} />;
};

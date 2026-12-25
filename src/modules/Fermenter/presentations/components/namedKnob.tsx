import { createContext, use } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { ReachKnob } from './ReachKnob';

/** What draws a named knob. A group provides another one where its knobs also offer MIDI learn. */
export const NamedKnobBase = createContext<RotaryKnobComponent>(ReachKnob);

/**
 * A knob named to a screen reader by more than what is printed under it, for where that alone would not say
 * which part of the sound it belongs to.
 */
export function namedKnob(accessibleName: string): RotaryKnobComponent {
    const NamedKnob: RotaryKnobComponent = (props) => {
        const Knob = use(NamedKnobBase);
        return <Knob {...props} aria-label={accessibleName} />;
    };
    return NamedKnob;
}

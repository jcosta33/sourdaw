import { type WebMidiInputMessage } from '../../../models/WebMidiTypes';
import { getActiveInput } from '../getActiveInput';
import { resetInputDeviceControllerState } from '../resetInputDeviceControllerState';
import { setActiveInput } from '../setActiveInput';
import { webMidiRuntime } from '../state';

type AttachInputInput = {
    input: MIDIInput;
    onMidiMessage: (event: WebMidiInputMessage) => void;
    onInputReset: () => void;
};

export function attachInput({ input, onMidiMessage, onInputReset }: AttachInputInput): void {
    const current = getActiveInput();
    if (current !== input) {
        resetInputDeviceControllerState(onInputReset);
    }
    // `midimessage` only ever delivers a MIDIMessageEvent, which satisfies
    // WebMidiInputMessage; the checked assignment below proves the handler
    // accepts one before the unavoidable widening to EventListener.
    const midiListener: (event: MIDIMessageEvent) => void = onMidiMessage;
    const listener = midiListener as EventListener;
    if (
        current &&
        webMidiRuntime.midiMessageListener &&
        (current !== input || webMidiRuntime.midiMessageListener !== listener)
    ) {
        current.removeEventListener('midimessage', webMidiRuntime.midiMessageListener);
    }
    setActiveInput(input);
    webMidiRuntime.midiMessageListener = listener;
    input.addEventListener('midimessage', listener);
}

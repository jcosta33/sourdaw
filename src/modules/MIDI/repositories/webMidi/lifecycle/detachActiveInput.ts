import { getActiveInput } from '../getActiveInput';
import { resetInputDeviceControllerState } from '../resetInputDeviceControllerState';
import { setActiveInput } from '../setActiveInput';
import { webMidiRuntime } from '../state';

export function detachActiveInput(onInputReset: () => void): void {
    const input = getActiveInput();
    const listener = webMidiRuntime.midiMessageListener;

    if (input && listener) {
        input.removeEventListener('midimessage', listener);
    }

    if (input) {
        input.onmidimessage = null;
        resetInputDeviceControllerState(onInputReset);
    }

    webMidiRuntime.midiMessageListener = null;
    setActiveInput(null);
}

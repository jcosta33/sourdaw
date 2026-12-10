import { selectMidiInput as chooseMidiInput } from '../../repositories/webMidi/lifecycle/selectMidiInput';

import { handleWebMidiMessage } from './handleWebMidiMessage';
import { releaseForwardedLiveHolds } from './releaseForwardedLiveHolds';

export function selectMidiInput(deviceId: string): ReturnType<typeof chooseMidiInput> {
    return chooseMidiInput({
        deviceId,
        onMidiMessage: (event) => {
            void handleWebMidiMessage(event);
        },
        onInputReset: releaseForwardedLiveHolds,
    });
}

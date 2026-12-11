import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';

export function useLibraryAuditionOutput() {
    const output = useStore(auditionOutputStore, 'main');
    const audioEngine = readAudioEngine();
    const availability = useSyncExternalStore(audioEngine.subscribeCueAvailability, audioEngine.getCueAvailability);
    return {
        output,
        availability,
        onChange: (destination: 'main' | 'cue') => {
            void executeUserAppAction({ type: 'setAuditionOutput', payload: { destination } });
        },
    };
}

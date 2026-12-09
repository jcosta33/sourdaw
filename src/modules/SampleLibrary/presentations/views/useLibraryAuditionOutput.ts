import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { audioEngine } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';

export function useLibraryAuditionOutput() {
    const output = useStore(auditionOutputStore, 'main');
    const availability = useSyncExternalStore(audioEngine.subscribeCueAvailability, audioEngine.getCueAvailability);
    return {
        output,
        availability,
        onChange: (destination: 'main' | 'cue') => {
            void executeUserAppAction({ type: 'setAuditionOutput', payload: { destination } });
        },
    };
}

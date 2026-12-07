import { type ReactElement, useId, useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { audioEngine } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';

const REASONS = {
    native: 'Cue is unavailable while native playback owns the output.',
    stereo: 'Cue needs an output with at least four channels.',
    unavailable: 'Cue output is unavailable.',
    available: undefined,
};

export function AuditionOutputControl(): ReactElement {
    const helpId = useId();
    const output = useStore(auditionOutputStore, 'main');
    const availability = useSyncExternalStore(audioEngine.subscribeCueAvailability, audioEngine.getCueAvailability);
    const reason = REASONS[availability];
    return (
        <>
            <label className="flex items-center gap-1.5">
                Audition output
                <select
                    value={output ?? 'main'}
                    aria-describedby={reason ? helpId : undefined}
                    onChange={(event) => {
                        const destination = event.currentTarget.value === 'cue' ? 'cue' : 'main';
                        void executeUserAppAction({ type: 'setAuditionOutput', payload: { destination } });
                    }}
                >
                    <option value="main">Main 1/2</option>
                    <option value="cue" disabled={availability !== 'available'}>
                        Cue 3/4
                    </option>
                </select>
            </label>
            {reason ? <p id={helpId}>{reason}</p> : null}
        </>
    );
}

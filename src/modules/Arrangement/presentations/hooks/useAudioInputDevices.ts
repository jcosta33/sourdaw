import { useEffect, useState } from 'react';

import { getAudioDevices } from '#/modules/AudioEngine/useCases';

// Local field-identical copy of AudioEngine's private getAudioDevices() row shape.
type AudioDeviceInfo = { id: string; label: string; kind: 'audioinput' | 'audiooutput' };

/** The audio inputs on this machine, read each time `wanted` turns on. */
export function useAudioInputDevices(wanted: boolean): readonly AudioDeviceInfo[] {
    const [devices, setDevices] = useState<readonly AudioDeviceInfo[]>([]);

    useEffect(() => {
        if (!wanted) {
            return;
        }
        void getAudioDevices().then((found) => setDevices(found.filter((device) => device.kind === 'audioinput')));
    }, [wanted]);

    return devices;
}

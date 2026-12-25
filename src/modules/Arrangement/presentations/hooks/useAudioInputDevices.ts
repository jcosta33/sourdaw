import { useEffect, useState } from 'react';

import { getAudioDevices } from '#/modules/AudioEngine/useCases';

// Local field-identical copy of AudioEngine's private getAudioDevices() row shape.
type AudioDeviceInfo = { id: string; label: string; kind: 'audioinput' | 'audiooutput' };

/**
 * The audio inputs on this machine, read each time `wanted` turns on; `null` until that read ends.
 * Reading them can ask for microphone permission, so ask only where they are listed.
 */
export function useAudioInputDevices(wanted: boolean): readonly AudioDeviceInfo[] | null {
    const [devices, setDevices] = useState<readonly AudioDeviceInfo[] | null>(null);

    useEffect(() => {
        if (!wanted) {
            return undefined;
        }
        let current = true;
        void getAudioDevices().then((found) => {
            if (current) {
                // A refused permission lists inputs with no id, which name no device to choose.
                setDevices(found.filter((device) => device.kind === 'audioinput' && device.id !== ''));
            }
        });
        return () => {
            current = false;
            setDevices(null);
        };
    }, [wanted]);

    return devices;
}

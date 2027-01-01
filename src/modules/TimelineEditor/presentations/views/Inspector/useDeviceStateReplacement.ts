import { type ChangeEvent, useRef } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { readExternalPluginStateChunk } from '../../helpers/externalPluginStateFile';

function replaceExternalDeviceState(deviceId: string, file: File): void {
    const chunkReady = readExternalPluginStateChunk(file)
        .then((stateChunk) =>
            executeUserAppAction({
                type: 'setExternalPluginState',
                payload: { intent: 'replacement', deviceId, stateChunk },
            })
        )
        .catch((error: unknown) => {
            logger.warn(`Could not read replacement state for device ${deviceId}: ${String(error)}`);
        });
    void chunkReady;
}

/** One hidden file picker, remembering which device asked. */
export function useDeviceStateReplacement() {
    const inputRef = useRef<HTMLInputElement>(null);
    const deviceIdRef = useRef<string | null>(null);

    const requestReplacement = (deviceId: string): void => {
        deviceIdRef.current = deviceId;
        inputRef.current?.click();
    };
    const onFileChosen = (event: ChangeEvent<HTMLInputElement>): void => {
        const file = event.target.files?.[0];
        const deviceId = deviceIdRef.current;
        deviceIdRef.current = null;
        if (file && deviceId) {
            replaceExternalDeviceState(deviceId, file);
        }
        event.target.value = '';
    };

    return { inputRef, requestReplacement, onFileChosen };
}

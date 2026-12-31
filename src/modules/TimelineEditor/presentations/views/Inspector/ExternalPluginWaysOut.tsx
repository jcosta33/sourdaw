import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';

import { type Device } from '../../../models/TrackViewTypes';

import { deriveDeviceSlot } from './deriveDeviceSlot';
import { useDeviceHostState } from './useDeviceHostState';
import { useDeviceStateReplacement } from './useDeviceStateReplacement';

type ExternalPluginWaysOutProps = {
    trackId: string;
    device: Device;
};

/** The keys that get a plugin out of a failed load or a rejected saved state. */
export const ExternalPluginWaysOut = ({ trackId, device }: ExternalPluginWaysOutProps): ReactElement | null => {
    const hostState = useDeviceHostState();
    const { inputRef, requestReplacement, onFileChosen } = useDeviceStateReplacement();
    const { unavailable, canReplaceState } = deriveDeviceSlot(device, hostState);
    const canRetry = unavailable && device.externalInstanceId !== undefined;
    if (!canRetry && !canReplaceState) {
        return null;
    }

    return (
        <Row gap={2} wrap>
            <input
                ref={inputRef}
                type="file"
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={onFileChosen}
            />
            {canRetry && (
                <Button
                    type="button"
                    size="bar"
                    lamp={false}
                    onClick={() => {
                        projectTrackToLiveStrip({ trackId, activateDormantExternalPlugins: true });
                    }}
                >
                    Retry
                </Button>
            )}
            {canReplaceState && (
                <Button type="button" size="bar" lamp={false} onClick={() => requestReplacement(device.id)}>
                    Replace saved state…
                </Button>
            )}
        </Row>
    );
};

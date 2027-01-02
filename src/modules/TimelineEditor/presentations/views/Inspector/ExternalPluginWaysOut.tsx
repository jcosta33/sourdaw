import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { enableSafeStartExternalPlugin } from '#/modules/PluginHost/useCases';

import { type Device } from '../../../models/TrackViewTypes';

import { deriveDeviceSlot } from './deriveDeviceSlot';
import { useDeviceHostState } from './useDeviceHostState';
import { useDeviceStateReplacement } from './useDeviceStateReplacement';

type ExternalPluginWaysOutProps = {
    trackId: string;
    device: Device;
};

/** A key here goes away once it works, so the view takes focus first, and Delete stays in it. */
function focusView(key: Element): void {
    key.closest<HTMLElement>('[role="group"]')?.focus({ preventScroll: true });
}

/** The keys that get a plugin out of a safe-start hold, failed load, or rejected saved state. */
export const ExternalPluginWaysOut = ({ trackId, device }: ExternalPluginWaysOutProps): ReactElement | null => {
    const hostState = useDeviceHostState();
    const { inputRef, requestReplacement, onFileChosen } = useDeviceStateReplacement();
    const { unavailable, safeStartDisabled, canReplaceState } = deriveDeviceSlot(device, hostState);
    const instanceId = device.externalInstanceId;
    const canTurnOn = safeStartDisabled && instanceId !== undefined;
    const canRetry = unavailable && instanceId !== undefined;
    if (!canTurnOn && !canRetry && !canReplaceState) {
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
            {canTurnOn && instanceId ? (
                <Button
                    type="button"
                    size="bar"
                    lamp={false}
                    onClick={(event) => {
                        focusView(event.currentTarget);
                        enableSafeStartExternalPlugin(instanceId);
                        projectTrackToLiveStrip({ trackId, activateDormantExternalPlugins: true });
                    }}
                >
                    Turn on
                </Button>
            ) : null}
            {canRetry ? (
                <Button
                    type="button"
                    size="bar"
                    lamp={false}
                    onClick={(event) => {
                        focusView(event.currentTarget);
                        projectTrackToLiveStrip({ trackId, activateDormantExternalPlugins: true });
                    }}
                >
                    Retry
                </Button>
            ) : null}
            {canReplaceState ? (
                <Button
                    type="button"
                    size="bar"
                    lamp={false}
                    onClick={(event) => {
                        focusView(event.currentTarget);
                        requestReplacement(device.id);
                    }}
                >
                    Replace saved state…
                </Button>
            ) : null}
        </Row>
    );
};

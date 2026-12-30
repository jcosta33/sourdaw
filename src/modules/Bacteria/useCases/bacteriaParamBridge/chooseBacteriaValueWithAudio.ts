import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type BacteriaConvolutionIr,
    type BacteriaDistortionMode,
    type BacteriaFilterMode,
    DEFAULT_BAND,
    DEFAULT_PATCH,
} from '../../models/BacteriaPatch';
import { getBacteriaState, setBacteriaBandParam, setBacteriaParam } from '../../stores/bacteriaStore';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';

import { encodePatchValue, paramBatcher } from './helpers';

export type BacteriaBandSwitchKey =
    | 'distortionEnabled'
    | 'filterEnabled'
    | 'chorusEnabled'
    | 'phaserEnabled'
    | 'granularEnabled'
    | 'spectralEnabled'
    | 'freqShiftEnabled'
    | 'lofiEnabled'
    | 'convolutionEnabled'
    | 'grainFreeze'
    | 'spectralFreeze';

type BandChoice = { bandIndex: number } & (
    | { key: BacteriaBandSwitchKey; value: boolean }
    | { key: 'distortionMode'; value: BacteriaDistortionMode }
    | { key: 'filterMode'; value: BacteriaFilterMode }
    | { key: 'convolutionIr'; value: BacteriaConvolutionIr }
);

export type BacteriaChoice = BandChoice | { key: 'bypass'; value: boolean };

/**
 * Make one discrete choice on a Bacteria device: a switch or a mode.
 *
 * It is committed as one `setDeviceParameter` through the app-action door, which
 * puts it on the undo stack and in the document, and sends it to the engine. The
 * session store moves first so the keys answer at once, and is read back from
 * the document afterwards, so a refused or failed write leaves the panel showing
 * what is saved.
 */
export async function chooseBacteriaValueWithAudio(deviceId: string, choice: BacteriaChoice): Promise<void> {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible' || !hasChosenBand(deviceId, choice)) {
        return;
    }
    const paramId = choice.key === 'bypass' ? choice.key : `band${choice.bandIndex}_${choice.key}`;
    const value = encodePatchValue(choice.key, choice.value);
    if (value === null) {
        return;
    }

    showChoice(deviceId, choice);
    paramBatcher.cancel(`${target.deviceId}:${paramId}`);
    if (savedValue(target.deviceId, paramId, choice) === value) {
        return;
    }

    const payload: { deviceId: string; paramId: string; value: number; automationRecordingPolicy?: 'suppressed' } = {
        deviceId: target.deviceId,
        paramId,
        value,
    };
    // A body choice is recorded as automation; no switch or other type is.
    if (choice.key !== 'convolutionIr') {
        payload.automationRecordingPolicy = 'suppressed';
    }

    try {
        await executeUserAppAction({ type: 'setDeviceParameter', payload });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Unable to change Bacteria', 'error');
    } finally {
        hydrateBacteriaPatchFromProject(deviceId);
    }
}

function hasChosenBand(deviceId: string, choice: BacteriaChoice): boolean {
    if (choice.key === 'bypass') {
        return true;
    }
    return choice.bandIndex >= 0 && choice.bandIndex < getBacteriaState(deviceId).patch.bands.length;
}

function showChoice(deviceId: string, choice: BacteriaChoice): void {
    if (choice.key === 'bypass') {
        setBacteriaParam(deviceId, choice.key, choice.value);
        return;
    }
    setBacteriaBandParam(deviceId, choice.bandIndex, choice.key, choice.value);
}

/** What the device holds now. A band value never saved plays the device-wide one, or else its default. */
function savedValue(deviceId: string, paramId: string, choice: BacteriaChoice): number | null {
    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    const stored = device?.parameterValues[paramId] ?? device?.parameterValues[choice.key];
    if (stored !== undefined) {
        return stored;
    }
    const defaultValue = choice.key === 'bypass' ? DEFAULT_PATCH.bypass : DEFAULT_BAND[choice.key];
    return encodePatchValue(choice.key, defaultValue);
}

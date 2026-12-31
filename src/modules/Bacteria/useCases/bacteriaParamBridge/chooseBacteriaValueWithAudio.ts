import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { getValueWhenDeviceParameterIsAbsent } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type BacteriaConvolutionIr,
    type BacteriaDistortionMode,
    type BacteriaFilterMode,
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
    | { key: BacteriaBandSwitchKey | 'solo' | 'mute'; value: boolean }
    | { key: 'distortionMode'; value: BacteriaDistortionMode }
    | { key: 'filterMode'; value: BacteriaFilterMode }
    | { key: 'convolutionIr'; value: BacteriaConvolutionIr }
);

export type BacteriaChoice = BandChoice | { key: 'bypass'; value: boolean };

type ChoicePayload = { deviceId: string; paramId: string; value: number; automationRecordingPolicy?: 'suppressed' };

const choicesInFlight = new Map<string, Promise<void>>();

/**
 * Make one discrete choice on a Bacteria device: a switch or a mode.
 *
 * It is committed as one `setDeviceParameter` through the app-action door, which
 * puts it on the undo stack and in the document, and sends it to the engine. The
 * session store moves first so the keys answer at once, and is read back from
 * the document afterwards, so a refused or failed write leaves the panel showing
 * what is saved. Choices on one parameter are committed in the order they were
 * made, and the document is read back after the last of them.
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
    const parameter = `${target.deviceId}:${paramId}`;
    paramBatcher.cancel(parameter);

    const payload: ChoicePayload = { deviceId: target.deviceId, paramId, value };
    // A body choice is recorded as automation; no switch or other type is.
    if (choice.key !== 'convolutionIr') {
        payload.automationRecordingPolicy = 'suppressed';
    }

    // A choice is compared with what plays only once the one before it has landed, so a second press
    // is not taken for no change.
    const previous = choicesInFlight.get(parameter);
    const next = previous ? previous.then(() => commitChoice(payload)) : commitChoice(payload);
    choicesInFlight.set(parameter, next);
    await next;

    if (choicesInFlight.get(parameter) === next) {
        choicesInFlight.delete(parameter);
        hydrateBacteriaPatchFromProject(deviceId);
    }
}

/** Never rejects, so a failed write does not block the choice queued behind it. */
async function commitChoice(payload: ChoicePayload): Promise<void> {
    if (playedValue(payload.deviceId, payload.paramId) === payload.value) {
        return;
    }
    try {
        await executeUserAppAction({ type: 'setDeviceParameter', payload });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Unable to change Bacteria', 'error');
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

/** What the device plays now, saved or not. */
function playedValue(deviceId: string, paramId: string): number | undefined {
    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        return undefined;
    }
    const absent = getValueWhenDeviceParameterIsAbsent({
        deviceType: device.type,
        paramId,
        savedValues: device.parameterValues,
    });
    return device.parameterValues[paramId] ?? absent;
}

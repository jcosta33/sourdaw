import { logger } from '#/infra/logger/appLogger';
import { captureDevicePatchCommitValidation } from '#/modules/Arrangement/useCases';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type GlutenPresetMetadataSnapshot, glutenPresetMetadataFromState } from '../models/GlutenPatch';
import { GLUTEN_PRESET_PARAMETER_ORDER } from '../models/GlutenPresetParameterOrder';

import { getGlutenFactoryPreset } from './getGlutenFactoryPreset';
import { encodeGlutenPresetParameters } from './glutenParamBridge/encodeGlutenPresetParameters';
import { syncGlutenPresetRuntime } from './glutenParamBridge/syncGlutenPresetRuntime';
import { readGlutenFactoryPresetTarget } from './readGlutenFactoryPresetTarget';

function reportPresetSelectionError(presetName: string, error: unknown): void {
    logger.error(new Error('Gluten factory preset selection failed', { cause: error }));
    if (isAppActionCommittedError(error)) {
        notifyUser(`${presetName} was saved, but Gluten could not finish applying it.`, 'warning');
        return;
    }
    notifyUser(`Could not load ${presetName}.`, 'error');
}

function readEditablePresetSelection(deviceId: string, presetName: string) {
    const owner = readGlutenFactoryPresetTarget(deviceId);
    if (!owner) {
        notifyUser('Could not load the preset. The Gluten device is no longer editable.', 'warning');
        return null;
    }
    if (owner.state.deviceState && owner.state.deviceState.version !== 1) {
        notifyUser('This Gluten preset state was saved by a newer version and cannot be changed here.', 'warning');
        return null;
    }
    const authority = captureDevicePatchCommitValidation({
        trackId: owner.trackId,
        deviceId,
        parameterIds: GLUTEN_PRESET_PARAMETER_ORDER,
        requireCurrentProjection: true,
    });
    if (!authority) {
        notifyUser(`Could not load ${presetName} on this Gluten device.`, 'warning');
        return null;
    }
    return { owner, authority };
}

export async function selectGlutenFactoryPreset(deviceId: string, presetId: string): Promise<void> {
    const preset = getGlutenFactoryPreset(presetId);
    if (!preset) {
        return;
    }
    const selection = readEditablePresetSelection(deviceId, preset.name);
    if (!selection) {
        return;
    }
    const after = encodeGlutenPresetParameters(preset.patch);
    if (!after) {
        notifyUser(`Could not load ${preset.name} on this Gluten device.`, 'warning');
        return;
    }
    const { owner, authority } = selection;
    const { trackId, deviceIds, state } = owner;
    const before = state.parameterValues;
    const beforeMetadata = glutenPresetMetadataFromState(state.deviceState ?? undefined);
    const afterMetadata: GlutenPresetMetadataSnapshot = { presetName: preset.patch.name };
    const alreadyApplied = valuesEqual(before, after) && valuesEqual(beforeMetadata, afterMetadata);
    const admission: { observed: boolean } = { observed: false };
    try {
        await executeUserAppAction(
            {
                type: 'setGlutenFactoryPreset',
                payload: {
                    deviceId,
                    trackId,
                    deviceIds,
                    presetId,
                    before,
                    after,
                    beforeMetadata,
                    afterMetadata,
                },
            },
            {
                shouldExecute: authority.isCurrent,
                shouldCommit: authority.isCurrent,
                skipMacroRecording: true,
                observeMaterializedAction: () => {
                    admission.observed = true;
                },
            }
        );
        if (alreadyApplied && admission.observed && authority.isCurrent()) {
            // Command drops equal project writes. The explicit pick still selects and reasserts the sound.
            syncGlutenPresetRuntime(trackId, deviceId, after, preset.name);
        }
    } catch (error) {
        reportPresetSelectionError(preset.name, error);
    }
}

import { inject } from '#/infra/di/inject';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { applyGrinderProjectParameters } from '../../models/GrinderProjectParameterMap';
import { type GrinderPedalType } from '../../models/GrinderPatch';
import { getGrinderState, movePedalTypeInArray } from '../../stores/grinderStore';

import { getPedalOrderAudioEntries } from './getPedalOrderAudioEntries';
import { grinderParamBridgeDependencies } from './grinderParamBridgeDependencies';

function pedalDisplayName(pedal_type: GrinderPedalType): string {
    return pedal_type.charAt(0).toUpperCase() + pedal_type.slice(1);
}

export const moveGrinderPedalInChainWithAudio = inject(grinderParamBridgeDependencies)(({
    getAllTracks,
    resolveEligibleDeviceWriteTarget,
}) => {
    return async function moveGrinderPedalInChainWithAudio(
        deviceId: string,
        isPost: boolean,
        pedalType: GrinderPedalType,
        direction: 'left' | 'right'
    ): Promise<void> {
        const target = resolveEligibleDeviceWriteTarget(deviceId);
        if (target.status !== 'eligible') {
            return;
        }
        const track = getAllTracks().find((candidate) => candidate.id === target.trackId);
        const device = track?.devices.find((candidate) => candidate.id === target.deviceId);
        if (!track || !device || device.type !== 'grinder' || track.frozen) {
            return;
        }

        const projected = applyGrinderProjectParameters(getGrinderState(deviceId).patch, device.parameterValues);
        const chain_key = isPost ? 'postPedals' : 'prePedals';
        const current_pedals = projected[chain_key];
        const next_pedals = movePedalTypeInArray(current_pedals, pedalType, direction);
        const before_entries = getPedalOrderAudioEntries(isPost, current_pedals);
        const after_entries = getPedalOrderAudioEntries(isPost, next_pedals);
        if (after_entries.every((entry, index) => entry.value === before_entries[index]?.value)) {
            return;
        }

        const expected_device_ids = track.devices.map((candidate) => candidate.id);
        const actions = after_entries.flatMap((entry) => {
            const present = Object.hasOwn(device.parameterValues, entry.key);
            const previous = device.parameterValues[entry.key];
            if (present && previous === entry.value) {
                return [];
            }
            return [
                {
                    type: 'setDeviceParameter' as const,
                    payload: {
                        deviceId: target.deviceId,
                        paramId: entry.key,
                        value: entry.value,
                        expectedTrackId: target.trackId,
                        expectedDeviceType: 'grinder',
                        expectedDeviceIds: expected_device_ids,
                        expectedTrackFrozen: track.frozen,
                        expectedValuePresent: present,
                        expectedValue: previous,
                        automationRecordingPolicy: 'suppressed' as const,
                    },
                },
            ];
        });
        if (actions.length === 0) {
            return;
        }

        try {
            const result = await executeAppActionBatch(actions, {
                source: 'manual',
                groupId: crypto.randomUUID(),
                groupLabel: `Move Grinder ${pedalDisplayName(pedalType)} ${direction}`,
            });
            if (result.actions.length === 0 && result.status !== 'no-op') {
                notifyUser('Unable to move the Grinder pedal.', 'error');
            }
        } catch {
            notifyUser('Unable to move the Grinder pedal.', 'error');
        }
    };
});

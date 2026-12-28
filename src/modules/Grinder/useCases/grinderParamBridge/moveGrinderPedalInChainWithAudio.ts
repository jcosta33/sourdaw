import { inject } from '#/infra/di/inject';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type GrinderPedalType } from '../../models/GrinderPatch';
import { applyGrinderProjectParameters } from '../../models/GrinderProjectParameterMap';
import { getGrinderState, movePedalTypeInArray } from '../../stores/grinderStore';

import { getPedalOrderAudioEntries } from './getPedalOrderAudioEntries';
import { grinderParamBridgeDependencies } from './grinderParamBridgeDependencies';

function pedalDisplayName(pedal_type: GrinderPedalType): string {
    return pedal_type.charAt(0).toUpperCase() + pedal_type.slice(1);
}

type MoveOrderDevice = { readonly parameterValues: Readonly<Record<string, number>> };
type MoveOrderTrack = { readonly frozen: boolean; readonly devices: readonly { readonly id: string }[] };
type MoveOrderEntry = { readonly key: string; readonly value: number };
type MoveDirection = 'left' | 'right';

function collectOrderMoveActions(
    target: { readonly trackId: string; readonly deviceId: string },
    track: MoveOrderTrack,
    device: MoveOrderDevice,
    after_entries: readonly MoveOrderEntry[]
) {
    const expected_device_ids = track.devices.map((candidate) => candidate.id);
    return after_entries.flatMap((entry) => {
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
}

function orderEntriesMatch(
    before_entries: readonly MoveOrderEntry[],
    after_entries: readonly MoveOrderEntry[]
): boolean {
    return after_entries.every((entry, index) => entry.value === before_entries[index]?.value);
}

async function executeOrderMove(
    actions: ReturnType<typeof collectOrderMoveActions>,
    pedalType: GrinderPedalType,
    direction: MoveDirection
): Promise<void> {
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
}

export const moveGrinderPedalInChainWithAudio = inject(grinderParamBridgeDependencies)(({
    getAllTracks,
    resolveEligibleDeviceWriteTarget,
}) => {
    function resolveMoveTarget(deviceId: string) {
        const target = resolveEligibleDeviceWriteTarget(deviceId);
        if (target.status !== 'eligible') {
            return undefined;
        }
        const track = getAllTracks().find((candidate) => candidate.id === target.trackId);
        const device = track?.devices.find((candidate) => candidate.id === target.deviceId);
        if (!track || !device || device.type !== 'grinder' || track.frozen) {
            return undefined;
        }
        return { target, track, device };
    }

    return async function moveGrinderPedalInChainWithAudio(
        deviceId: string,
        isPost: boolean,
        pedalType: GrinderPedalType,
        direction: MoveDirection
    ): Promise<void> {
        const resolved = resolveMoveTarget(deviceId);
        if (!resolved) {
            return;
        }
        const { target, track, device } = resolved;

        const projected = applyGrinderProjectParameters(getGrinderState(deviceId).patch, device.parameterValues);
        const current_pedals = projected[isPost ? 'postPedals' : 'prePedals'];
        const next_pedals = movePedalTypeInArray(current_pedals, pedalType, direction);
        const before_entries = getPedalOrderAudioEntries(isPost, current_pedals);
        const after_entries = getPedalOrderAudioEntries(isPost, next_pedals);
        if (orderEntriesMatch(before_entries, after_entries)) {
            return;
        }

        const actions = collectOrderMoveActions(target, track, device, after_entries);
        if (actions.length === 0) {
            return;
        }

        await executeOrderMove(actions, pedalType, direction);
    };
});

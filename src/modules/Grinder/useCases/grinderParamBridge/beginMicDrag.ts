import { inject } from '#/infra/di/inject';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { grinderParamBridgeDependencies } from './grinderParamBridgeDependencies';
import { paramBatcher } from './helpers';

type Position = { positionX: number; positionY: number };

function captureOwner(
    deviceId: string,
    { getAllTracks, resolveEligibleDeviceWriteTarget }: typeof grinderParamBridgeDependencies
) {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const { trackId } = target;
    const project = captureProjectIdentity();
    const owner = getAllTracks().find((track) => track.id === trackId);
    if (!owner || owner.frozen) {
        return undefined;
    }
    const expectedTrackFrozen = owner.frozen;
    const expectedDeviceIds = owner.devices.map((device) => device.id);
    function currentDevice() {
        if (captureProjectIdentity() !== project) {
            return undefined;
        }
        const live = resolveEligibleDeviceWriteTarget(deviceId);
        if (live.status !== 'eligible' || live.trackId !== trackId) {
            return undefined;
        }
        const track = getAllTracks().find((candidate) => candidate.id === trackId);
        if (
            !track ||
            track.frozen !== expectedTrackFrozen ||
            track.devices.length !== expectedDeviceIds.length ||
            track.devices.some((candidate, index) => candidate.id !== expectedDeviceIds[index])
        ) {
            return undefined;
        }
        return track.devices.find((device) => device.id === deviceId && device.type === 'grinder');
    }
    return { trackId, expectedDeviceIds, expectedTrackFrozen, currentDevice };
}

async function submitPosition(
    actions: Parameters<typeof executeAppActionBatch>[0],
    mic: 1 | 2,
    canCommit: () => boolean,
    restore: () => void
) {
    try {
        const result = await executeAppActionBatch(actions, {
            source: 'manual',
            groupId: crypto.randomUUID(),
            groupLabel: `Move Grinder Mic ${mic}`,
            shouldExecute: canCommit,
        });
        if (result.actions.length === 0 && result.status !== 'no-op') {
            restore();
            notifyUser('Unable to move the Grinder microphone.', 'error');
        }
    } catch {
        restore();
        notifyUser('Unable to move the Grinder microphone.', 'error');
    }
}

export const beginMicDrag = inject(grinderParamBridgeDependencies)((dependencies) => {
    const { updateDeviceParam } = dependencies;
    return function beginMicDrag(deviceId: string, mic: 1 | 2, initial: Position) {
        const owner = captureOwner(deviceId, dependencies);
        if (!owner) {
            return undefined;
        }
        const { trackId, expectedDeviceIds, expectedTrackFrozen, currentDevice } = owner;
        const axes = [
            { paramId: `mic${mic}PositionX`, key: 'positionX' },
            { paramId: `mic${mic}PositionY`, key: 'positionY' },
        ] as const;
        for (const { paramId } of axes) {
            paramBatcher.flushPending(`${deviceId}:${paramId}`);
        }
        const device = currentDevice();
        if (!device) {
            return undefined;
        }
        const baseline = device.parameterValues;
        function restore() {
            const live = currentDevice();
            if (!live) {
                return;
            }
            for (const { paramId, key } of axes) {
                updateDeviceParam(trackId, deviceId, paramId, live.parameterValues[paramId] ?? initial[key]);
            }
        }
        async function commit(position: Position) {
            if (!currentDevice()) {
                return;
            }
            const actions = axes.map(({ paramId, key }) => ({
                type: 'setDeviceParameter' as const,
                payload: {
                    deviceId,
                    paramId,
                    value: position[key],
                    expectedTrackId: trackId,
                    expectedDeviceType: 'grinder',
                    expectedDeviceIds,
                    expectedTrackFrozen,
                    expectedValuePresent: Object.hasOwn(baseline, paramId),
                    expectedValue: baseline[paramId],
                    automationRecordingPolicy: 'suppressed' as const,
                },
            }));
            await submitPosition(actions, mic, () => !!currentDevice(), restore);
        }
        return {
            mic,
            restore,
            commit,
            preview(position: Position) {
                if (!currentDevice()) {
                    return;
                }
                for (const { paramId, key } of axes) {
                    updateDeviceParam(trackId, deviceId, paramId, position[key]);
                }
            },
        };
    };
});

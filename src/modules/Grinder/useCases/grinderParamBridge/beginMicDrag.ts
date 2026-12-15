import { inject } from '#/infra/di/inject';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { grinderParamBridgeDependencies } from './grinderParamBridgeDependencies';
import { paramBatcher } from './helpers';

type Position = { positionX: number; positionY: number };

export const beginMicDrag = inject(grinderParamBridgeDependencies)(({
    getAllTracks,
    resolveEligibleDeviceWriteTarget,
    updateDeviceParam,
}) => {
    return function beginMicDrag(deviceId: string, mic: 1 | 2, initial: Position) {
        const target = resolveEligibleDeviceWriteTarget(deviceId);
        if (target.status !== 'eligible') return;
        const { trackId } = target;
        const project = captureProjectIdentity();
        function currentDevice() {
            if (captureProjectIdentity() !== project) return;
            const live = resolveEligibleDeviceWriteTarget(deviceId);
            if (live.status !== 'eligible' || live.trackId !== trackId) return;
            const track = getAllTracks().find((candidate) => candidate.id === trackId);
            return track?.devices.find((device) => device.id === deviceId && device.type === 'grinder');
        }
        const device = currentDevice();
        if (!device) return;
        const baseline = device.parameterValues;
        const axes = [
            { paramId: `mic${mic}PositionX`, key: 'positionX' },
            { paramId: `mic${mic}PositionY`, key: 'positionY' },
        ] as const;
        for (const { paramId } of axes) paramBatcher.cancel(`${deviceId}:${paramId}`);
        function restore() {
            const live = currentDevice();
            if (!live) return;
            for (const { paramId, key } of axes) {
                updateDeviceParam(trackId, deviceId, paramId, live.parameterValues[paramId] ?? initial[key]);
            }
        }
        async function commit(position: Position) {
            const actions = axes.map(({ paramId, key }) => ({
                type: 'setDeviceParameter' as const,
                payload: {
                    deviceId,
                    paramId,
                    value: position[key],
                    expectedTrackId: trackId,
                    expectedDeviceType: 'grinder',
                    expectedValuePresent: Object.hasOwn(baseline, paramId),
                    expectedValue: baseline[paramId],
                    automationRecordingPolicy: 'suppressed' as const,
                },
            }));
            try {
                const result = await executeAppActionBatch(actions, {
                    source: 'manual',
                    groupId: crypto.randomUUID(),
                    groupLabel: `Move Grinder Mic ${mic}`,
                    shouldExecute: () => !!currentDevice(),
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
        return {
            mic,
            restore,
            commit,
            preview(position: Position) {
                if (!currentDevice()) return;
                for (const { paramId, key } of axes) updateDeviceParam(trackId, deviceId, paramId, position[key]);
            },
        };
    };
});

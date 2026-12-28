import { beforeEach, describe, expect, it, vi } from 'vitest';

import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';

import { createTrack } from '../../../../models/Track';
import { readDeviceParameterPreview } from '../../../../stores/deviceParameterGesturePreview';
import { defaultTrackState, trackStore } from '../../../../stores/trackStore';
import { createMappedDeviceParameterGesture } from '../beginMappedDeviceParameterGesture';

const mocks = vi.hoisted(() => ({
    owner: Symbol('runtime'),
    update: vi.fn(),
    release: vi.fn(),
    recordingRelease: vi.fn(),
    recordingDiscard: vi.fn(),
    current: true,
}));

vi.mock('#/modules/Project/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/stores')>()),
    projectTransitionEpoch: { captureEditAuthority: () => ({ isCurrent: () => mocks.current }) },
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.update,
    captureDeviceParameterRuntimeWriteAuthority: () => ({
        owner: mocks.owner,
        isCurrent: () => mocks.current,
        canCommit: () => mocks.current,
        release: mocks.release,
    }),
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    captureTouchAutomationRecordingAuthority: () => ({
        owner: Symbol('touch'),
        release: mocks.recordingRelease,
        discard: mocks.recordingDiscard,
    }),
}));

const beginMappedDeviceParameterGesture = createMappedDeviceParameterGesture({
    captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
    captureRecordingAuthority: captureTouchAutomationRecordingAuthority,
});

describe('mapped device gesture', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.current = true;
        const track = createTrack({ id: 't1', name: 'Track', kind: 'audio' });
        track.devices = [
            { id: 'd1', name: 'Device', type: 'builtin-synth', bypassed: false, parameterValues: { detune: 5 } },
        ];
        trackStore.set({ ...defaultTrackState, tracks: [track] });
    });

    it('samples without saving, plans the guarded action and restores current canonical audio', () => {
        const gesture = beginMappedDeviceParameterGesture('d1', 'detune');
        expect(gesture).toBeDefined();
        if (!gesture) {
            throw new Error('gesture was not admitted');
        }
        expect(gesture.sample(500)).toBe(100);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.detune).toBe(5);
        expect(mocks.update).toHaveBeenCalledWith('t1', 'd1', 'detune', 100, mocks.owner);
        const planned = gesture.plan([]);
        expect(planned.kind).toBe('action');
        if (planned.kind !== 'action') {
            throw new Error('action was not planned');
        }
        expect(planned.action.payload).toMatchObject({
            deviceId: 'd1',
            paramId: 'detune',
            value: 100,
            expectedTrackId: 't1',
            expectedDeviceType: 'builtin-synth',
            expectedDeviceIds: ['d1'],
            expectedValuePresent: true,
            expectedValue: 5,
            automationRecordingPolicy: 'suppressed',
        });
        expect(gesture.matches(gesture.startingWitness)).toBe(true);
        gesture.finish();
        expect(mocks.update).toHaveBeenLastCalledWith('t1', 'd1', 'detune', 5, mocks.owner);
        expect(mocks.recordingRelease).toHaveBeenCalledOnce();
        expect(mocks.release).toHaveBeenCalledOnce();
        expect(
            readDeviceParameterPreview(JSON.stringify([captureProjectRootIdentity(), 't1', 'd1', 'detune']))
        ).toBeUndefined();
    });

    it.each([false, true])('rebases only receipt fields when Ratio changed independently: %s', (changeRatio) => {
        const track = createTrack({ id: 't1', name: 'Track', kind: 'audio' });
        track.devices = [
            {
                id: 'd1',
                name: 'Gluten',
                type: 'gluten',
                bypassed: false,
                parameterValues: { amount: 50, threshold: -18, ratio: 4 },
            },
        ];
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        const gesture = beginMappedDeviceParameterGesture('d1', 'amount');
        if (!gesture) {
            throw new Error('gesture was not admitted');
        }
        const original = gesture.expectedWitness();

        const updated = {
            ...track,
            devices: [
                { ...track.devices[0]!, parameterValues: { amount: 50, threshold: 0, ratio: changeRatio ? 7 : 4 } },
            ],
        };
        trackStore.set({ ...defaultTrackState, tracks: [updated] });
        const threshold = gesture.readAffectedWitness('threshold');
        if (!threshold) {
            throw new Error('threshold witness was not available');
        }

        expect(gesture.rebaseWithReceipt(new Map([['threshold', threshold]]))).toBe(!changeRatio);
        const expected = gesture.expectedWitness();
        expect(expected.linked.find(({ paramId }) => paramId === 'ratio')).toEqual(
            original.linked.find(({ paramId }) => paramId === 'ratio')
        );
        expect(expected.linked.find(({ paramId }) => paramId === 'threshold')?.value).toBe(changeRatio ? -18 : 0);
        gesture.finish();
    });
});

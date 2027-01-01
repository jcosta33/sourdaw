import { from } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { bindFreshRackDevice, isSameProcessorSnapshot, isSameSnapshot } from '../rackState';

describe('isSameSnapshot', () => {
    it('accepts reordered processor and arp parameter keys', () => {
        expect(
            isSameSnapshot(
                { params: { pattern_0: 0, pattern_1: 1 }, id: 'processor-1' },
                { id: 'processor-1', params: { pattern_1: 1, pattern_0: 0 } }
            )
        ).toBe(true);
    });

    it('refuses changed processor parameters and reordered arp steps', () => {
        expect(isSameSnapshot({ params: { amount: 0.5 } }, { params: { amount: 0.75 } })).toBe(false);
        expect(isSameSnapshot([{ step: 0 }, { step: 1 }], [{ step: 1 }, { step: 0 }])).toBe(false);
    });
});

describe('isSameProcessorSnapshot', () => {
    it('treats an omitted durable empty params map as equivalent', () => {
        expect(
            isSameProcessorSnapshot(
                { id: 'processor-1', type: 'groove', name: 'Groove', bypassed: false, params: {} },
                { id: 'processor-1', type: 'groove', name: 'Groove', bypassed: false }
            )
        ).toBe(true);
    });

    it('compares Humanizer preset precedence but ignores unrelated ordering', () => {
        const snapshot = { id: 'one', type: 'humanizer', name: 'Humanizer', bypassed: false } as const;
        const compare = (left: Record<string, number>, right: Record<string, number>) =>
            isSameProcessorSnapshot({ ...snapshot, params: left }, { ...snapshot, params: right });
        expect(compare({ preset: 1, timing_sigma_ms: 3 }, { timing_sigma_ms: 3, preset: 1 })).toBe(false);
        expect(
            compare({ preset: 1, timing_sigma_ms: 3, vel_sigma: 4 }, { preset: 1, vel_sigma: 4, timing_sigma_ms: 3 })
        ).toBe(true);
        expect(compare({ preset: 99, timing_sigma_ms: 3 }, { timing_sigma_ms: 3, preset: 99 })).toBe(true);
    });

    it('refuses changed nonempty processor parameters', () => {
        expect(
            isSameProcessorSnapshot(
                { id: 'processor-1', type: 'groove', name: 'Groove', bypassed: false, params: { amount: 0.5 } },
                { id: 'processor-1', type: 'groove', name: 'Groove', bypassed: false, params: { amount: 0.75 } }
            )
        ).toBe(false);
    });
});

describe('bindFreshRackDevice', () => {
    const TRACK_ID = 'track-1';
    const DEVICE_ID = 'yeast-1';

    function seedActiveYeastDevice(): void {
        const doc = from({});
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: () => {},
        });
        trackStore.set({
            tracks: [
                {
                    ...createTrack({
                        id: TRACK_ID,
                        initialAlternativeId: `alt-${TRACK_ID}`,
                        name: TRACK_ID,
                        kind: 'midi',
                        withoutDefaultDevice: true,
                    }),
                    devices: [{ id: DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
                },
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
    }

    afterEach(() => {
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('skips binding when a command envelope is supplied', () => {
        seedActiveYeastDevice();
        const payload: { deviceId?: string } = {};

        bindFreshRackDevice(payload, { actions: [], actionIndex: 0, hasCommandEnvelope: true });

        expect(payload.deviceId).toBeUndefined();
    });

    it('binds the active project device when hasCommandEnvelope is omitted or false', () => {
        seedActiveYeastDevice();
        const omitted: { deviceId?: string } = {};
        const explicitFalse: { deviceId?: string } = {};

        bindFreshRackDevice(omitted, undefined);
        bindFreshRackDevice(explicitFalse, { actions: [], actionIndex: 0, hasCommandEnvelope: false });

        expect(omitted.deviceId).toBe(DEVICE_ID);
        expect(explicitFalse.deviceId).toBe(DEVICE_ID);
    });

    it('leaves an already-supplied deviceId unchanged', () => {
        seedActiveYeastDevice();
        const payload: { deviceId?: string } = { deviceId: 'other-yeast' };

        bindFreshRackDevice(payload, { actions: [], actionIndex: 0 });

        expect(payload.deviceId).toBe('other-yeast');
    });
});

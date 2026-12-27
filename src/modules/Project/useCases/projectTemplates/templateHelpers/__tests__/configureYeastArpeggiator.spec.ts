import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    setActiveYeastDevice: vi.fn(),
    addYeastProcessor: vi.fn(),
    setYeastProcessorParam: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('#/modules/Yeast/stores', () => ({ setActiveYeastDevice: mocks.setActiveYeastDevice }));
vi.mock('#/modules/Yeast/useCases', () => ({
    addYeastProcessor: mocks.addYeastProcessor,
    setYeastProcessorParam: mocks.setYeastProcessorParam,
}));

import { type Track } from '#/modules/Arrangement/stores';
import { setActiveYeastDevice } from '#/modules/Yeast/stores';
import { addYeastProcessor, setYeastProcessorParam } from '#/modules/Yeast/useCases';

import { configureYeastArpeggiator } from '../configureYeastArpeggiator';
import { templateArpeggiatorAuthoring } from '../templateArpeggiatorAuthoring';

// The composition root's rack write path over the doubled Yeast barrels: the
// registrar itself cannot load while they are mocked whole.
templateArpeggiatorAuthoring.configure({
    focusRack: setActiveYeastDevice,
    addProcessor: (deviceId, type, processorId, name) => {
        addYeastProcessor(deviceId, type, { processorId, name });
    },
    setProcessorParam: async (deviceId, processorId, name, value) => {
        await setYeastProcessorParam(deviceId, processorId, { name, value });
    },
});

function makeTrack(devices: Track['devices']): Track {
    return {
        id: 't1',
        name: 'Arp',
        kind: 'midi',
        devices,
    } as unknown as Track;
}

const YEAST_DEVICE = { id: 'dev-yeast', name: 'Arpeggiator', type: 'yeast', bypassed: false, parameterValues: {} };

describe('configureYeastArpeggiator', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.setYeastProcessorParam.mockResolvedValue(undefined);
    });

    it('adds one arpeggiator processor to the track yeast device rack and writes the arp values through the rack write path', async () => {
        await configureYeastArpeggiator({
            track: makeTrack([YEAST_DEVICE]),
            processorId: 'arpeggiator-edm-arp',
            mode: 2,
            rateDenominator: 16,
            gate: 0.7,
            swing: 0.1,
        });

        // The writes name the track's Yeast device rather than the active rack.
        expect(mocks.addYeastProcessor).toHaveBeenCalledExactlyOnceWith('dev-yeast', 'arpeggiator', {
            processorId: 'arpeggiator-edm-arp',
            name: 'Arpeggiator',
        });
        // The rack processor's own param arms, not device-parameter ids.
        expect(mocks.setYeastProcessorParam.mock.calls).toEqual([
            ['dev-yeast', 'arpeggiator-edm-arp', { name: 'mode', value: 2 }],
            ['dev-yeast', 'arpeggiator-edm-arp', { name: 'rate_denom', value: 16 }],
            ['dev-yeast', 'arpeggiator-edm-arp', { name: 'gate', value: 0.7 }],
            ['dev-yeast', 'arpeggiator-edm-arp', { name: 'swing', value: 0.1 }],
        ]);
    });

    it('pins the device rack for the whole configuration and unpins afterwards', async () => {
        await configureYeastArpeggiator({
            track: makeTrack([YEAST_DEVICE]),
            processorId: 'arpeggiator-edm-arp',
            mode: 0,
            rateDenominator: 8,
            gate: 0.8,
            swing: 0,
        });

        expect(mocks.setActiveYeastDevice.mock.calls).toEqual([['dev-yeast'], [null]]);
    });

    it('unpins even when a rack write fails', async () => {
        mocks.setYeastProcessorParam.mockRejectedValueOnce(new Error('projection push failed'));
        await expect(
            configureYeastArpeggiator({
                track: makeTrack([YEAST_DEVICE]),
                processorId: 'arpeggiator-edm-arp',
                mode: 0,
                rateDenominator: 8,
                gate: 0.8,
                swing: 0,
            })
        ).rejects.toThrow('projection push failed');

        expect(mocks.setActiveYeastDevice.mock.calls).toEqual([['dev-yeast'], [null]]);
    });

    it('throws when the track carries no Yeast device', async () => {
        await expect(
            configureYeastArpeggiator({
                track: makeTrack([
                    { id: 'dev-synth', name: 'Synth', type: 'builtin-synth', bypassed: false, parameterValues: {} },
                ]),
                processorId: 'arpeggiator-edm-arp',
                mode: 0,
                rateDenominator: 8,
                gate: 0.8,
                swing: 0,
            })
        ).rejects.toThrow('carries no Yeast device');

        expect(mocks.addYeastProcessor).not.toHaveBeenCalled();
        expect(mocks.setActiveYeastDevice).not.toHaveBeenCalled();
    });
});

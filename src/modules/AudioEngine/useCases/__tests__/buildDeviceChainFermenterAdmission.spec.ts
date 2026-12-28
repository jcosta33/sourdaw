import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type Device } from '../../models/TrackViewTypes';
import { type AudioDeviceStrategy } from '../../repositories/deviceStrategy/setupDeviceStrategies';
import { buildDeviceChain } from '../buildDeviceChain';
import { engineParameterAdmissionRegistry } from '../engineParameterAdmissionRegistry';

const { mocks } = vi.hoisted(() => ({
    mocks: {
        createDevice: vi.fn<(ctx: BaseAudioContext, device: Device) => Promise<AudioDeviceStrategy>>(),
    },
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('#/modules/PluginHost/useCases', () => ({
    compileFaustDSP: vi.fn(),
    createFaustNode: vi.fn(),
    isFaustModule: () => false,
    isFaustInstrumentModule: () => false,
    get getFaustModuleLatencyMs() {
        throw new Error('Unexpected read of getFaustModuleLatencyMs while loading device collaborators');
    },
    get setPluginBypass() {
        throw new Error('Unexpected read of setPluginBypass while loading device collaborators');
    },
    get setPluginParameter() {
        throw new Error('Unexpected read of setPluginParameter while loading device collaborators');
    },
}));

vi.mock('../../repositories/deviceStrategy/setupDeviceStrategies', () => ({
    createDeviceRegistry: () => ({ createDevice: mocks.createDevice }),
}));

function audioNode(): AudioNode {
    return { connect: vi.fn(), disconnect: vi.fn(), numberOfInputs: 1 } as unknown as AudioNode;
}

function strategy(): AudioDeviceStrategy {
    return {
        node: { inputNode: audioNode(), outputNode: audioNode(), nodes: [] },
        acceptsNotes: true,
        setParam: vi.fn(),
        resolveOfflineAutomation: () => null,
    };
}

function testFermenterAdmission(
    device: Parameters<typeof engineParameterAdmissionRegistry.resolve>[0]
): Readonly<Record<string, number>> {
    return {
        oscEngine: 0,
        eqLowFreq: 100,
        eqHighFreq: 8000,
        delayTime: 375,
        delayFeedback: 0.35,
        chorusRate: 1.2,
        chorusDepth: 0.4,
        phaserRate: 0.5,
        compThreshold: -20,
        unisonDetune: 15,
        unisonSpread: 0.7,
        ksBrightness: 0.7,
        fmRatio1: 1,
        fmRatio2: 2,
        fmRatio3: 3,
        fmRatio4: 4,
        fmLevel1: 1,
        fmLevel2: 0.8,
        fmLevel3: 0.5,
        fmLevel4: 0.3,
        macro0: 0.5,
        ampRelease: 0.3,
        ...(device.deviceState === undefined ? {} : { ampRelease: 5 }),
        ...device.parameterValues,
    };
}

engineParameterAdmissionRegistry.configure({ fermenter: testFermenterAdmission });

describe('buildDeviceChain Fermenter parameter admission', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.createDevice.mockResolvedValue(strategy());
        vi.stubGlobal('AudioWorkletNode', undefined);
    });

    it('builds an empty-parameter Fermenter strategy with the panel defaults in project ids', async () => {
        const device: Device = {
            id: 'ferm',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
        };

        const entries = await buildDeviceChain({} as BaseAudioContext, [device], audioNode(), audioNode());

        expect(entries).toHaveLength(1);
        const handed = mocks.createDevice.mock.calls[0]?.[1];
        expect(handed?.parameterValues).toMatchObject({
            eqLowFreq: 100,
            eqHighFreq: 8000,
            delayTime: 375,
            delayFeedback: 0.35,
            chorusRate: 1.2,
            chorusDepth: 0.4,
            phaserRate: 0.5,
            compThreshold: -20,
            unisonDetune: 15,
            unisonSpread: 0.7,
            ksBrightness: 0.7,
            fmRatio1: 1,
            fmRatio2: 2,
            fmRatio3: 3,
            fmRatio4: 4,
            fmLevel1: 1,
            fmLevel2: 0.8,
            fmLevel3: 0.5,
            fmLevel4: 0.3,
            macro0: 0.5,
        });
        expect(handed?.parameterValues).not.toBe(device.parameterValues);
        expect(device.parameterValues).toEqual({});
    });

    it('keeps explicit stored values over the panel defaults', async () => {
        const device: Device = {
            id: 'ferm',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { filterCutoff: 700, eqLowFreq: 240 },
        };

        await buildDeviceChain({} as BaseAudioContext, [device], audioNode(), audioNode());

        const handed = mocks.createDevice.mock.calls[0]?.[1];
        expect(handed?.parameterValues).toMatchObject({ filterCutoff: 700, eqLowFreq: 240, eqHighFreq: 8000 });
    });

    it('hands over a Fermenter snapshot and stored override from the whole device', async () => {
        const device: Device = {
            id: 'ferm',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { eqLowFreq: 240 },
            deviceState: { version: 1, data: { patch: { version: 1 } } },
        };

        await buildDeviceChain({} as BaseAudioContext, [device], audioNode(), audioNode());

        const handed = mocks.createDevice.mock.calls[0]?.[1];
        expect(handed?.parameterValues).toMatchObject({ ampRelease: 5, eqLowFreq: 240, eqHighFreq: 8000 });
    });
});

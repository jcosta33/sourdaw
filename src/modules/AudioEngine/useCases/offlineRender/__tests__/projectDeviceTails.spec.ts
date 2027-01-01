import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#/utils/automationDeviceTarget', () => ({
    getDeviceAutomationParameterId: vi.fn((targetId: string) => targetId.split(':')[1] ?? null),
    resolveDeviceAutomationTargetIndex: vi.fn(),
}));

import { getPluginById } from '#/modules/Arrangement/useCases';
import { FERMENTER_PARAMS, readFermenterEngineParameterValues } from '#/modules/Fermenter/useCases';
import { resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { estimateRenderTailSeconds } from '../../../services/estimateRenderTailSeconds';
import { engineParameterAdmissionRegistry } from '../../engineParameterAdmissionRegistry';
import { projectDeviceTails } from '../projectDeviceTails';

const mockedResolveIndex = vi.mocked(resolveDeviceAutomationTargetIndex);

function makeDevice(type: string, overrides: Record<string, unknown> = {}) {
    return { id: `d-${type}`, type, parameterValues: {}, bypassed: false, ...overrides };
}

function fermenterDeviceState(overrides: Readonly<Record<string, number | number[]>>) {
    const patch: { [key: string]: string | number | number[] } = {
        version: 1,
        name: 'Init',
        macros: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
    };
    for (const param of FERMENTER_PARAMS) {
        patch[param.id] = param.default;
    }
    Object.assign(patch, overrides);
    return { version: 1, data: { patch } };
}

engineParameterAdmissionRegistry.configure({ fermenter: readFermenterEngineParameterValues });

beforeEach(() => {
    vi.clearAllMocks();
});

describe('projectDeviceTails — basic projection', () => {
    it('maps each device to include its tail from tailForDeviceType', () => {
        const tailFn = (type: string) => (type === 'reverb' ? ({ kind: 'seconds', seconds: 3 } as never) : undefined);
        const result = projectDeviceTails({
            devices: [makeDevice('reverb'), makeDevice('compressor')],
            tailForDeviceType: tailFn,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });
        expect(result).toHaveLength(2);
        expect(result[0]!.tail).toEqual({ kind: 'seconds', seconds: 3 });
        expect(result[1]!.tail).toBeUndefined();
    });

    it('preserves device id, type, parameterValues, bypassed', () => {
        const result = projectDeviceTails({
            devices: [makeDevice('reverb', { parameterValues: { mix: 0.5 }, bypassed: true })],
            tailForDeviceType: () => undefined,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });
        expect(result[0]!.id).toBe('d-reverb');
        expect(result[0]!.bypassed).toBe(true);
        expect(result[0]!.parameterValues).toEqual({ mix: 0.5 });
    });
});

describe('projectDeviceTails — automatedParameterIds', () => {
    it('starts with empty automatedParameterIds per device', () => {
        const result = projectDeviceTails({
            devices: [makeDevice('reverb'), makeDevice('delay')],
            tailForDeviceType: () => undefined,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });
        expect(result[0]!.automatedParameterIds).toEqual([]);
        expect(result[1]!.automatedParameterIds).toEqual([]);
    });

    it('adds parameterId when automation lane targets a device with automated gate', () => {
        mockedResolveIndex.mockReturnValue(0);
        const result = projectDeviceTails({
            devices: [makeDevice('reverb')],
            automationLanes: [{ parameterId: 'd-reverb:mix', enabled: true }],
            tailForDeviceType: () => undefined,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });
        expect(result[0]!.automatedParameterIds).toContain('mix');
    });

    it('skips disabled automation lanes', () => {
        mockedResolveIndex.mockReturnValue(0);
        const result = projectDeviceTails({
            devices: [makeDevice('reverb')],
            automationLanes: [{ parameterId: 'd-reverb:mix', enabled: false }],
            tailForDeviceType: () => undefined,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });
        expect(result[0]!.automatedParameterIds).toEqual([]);
    });

    it('skips lanes that resolve to no target device (index < 0)', () => {
        mockedResolveIndex.mockReturnValue(-1);
        const result = projectDeviceTails({
            devices: [makeDevice('reverb')],
            automationLanes: [{ parameterId: 'd-other:mix' }],
            tailForDeviceType: () => undefined,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });
        expect(result[0]!.automatedParameterIds).toEqual([]);
    });
});

describe('projectDeviceTails — Fermenter panel defaults', () => {
    it('projects a valid snapshot release and reserves its 5 s tail', () => {
        const projected = projectDeviceTails({
            devices: [
                makeDevice('fermenter', {
                    parameterValues: {},
                    deviceState: fermenterDeviceState({ ampRelease: 5 }),
                }),
            ],
            tailForDeviceType: (type) => (type === 'fermenter' ? getPluginById(type)?.tail : undefined),
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: 48_000,
        });

        expect(projected[0]!.parameterValues).toMatchObject({
            ampRelease: 5,
            eqLowFreq: 100,
            eqHighFreq: 8000,
            delayTime: 375,
            macro0: 0.5,
        });
        expect(estimateRenderTailSeconds([{ devices: projected }]).seconds).toBe(5);
    });

    it('keeps an unregistered device parameter record by identity', () => {
        const parameterValues = { mix: 0.5 };

        const result = projectDeviceTails({
            devices: [makeDevice('reverb', { parameterValues })],
            tailForDeviceType: () => undefined,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: null,
        });

        expect(result[0]!.parameterValues).toBe(parameterValues);
    });
});

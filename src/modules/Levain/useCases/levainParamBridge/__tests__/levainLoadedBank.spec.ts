import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type LevainBankSummary, type LevainLoadProgress } from '../../../models/LevainBankSummary';
import { createDefaultPatch, type InstrumentId, type MicPositionType } from '../../../models/LevainPatch';
import { defaultLevainState, levainStore } from '../../../stores/levainStore';
import { createLevainBridge } from '../helpers';

type Load = {
    settle: PromiseWithResolvers<readonly MicPositionType[] | null>;
    report: (progress: LevainLoadProgress) => void;
};

function summaryOf(instrumentId: InstrumentId): LevainBankSummary {
    return {
        instrumentId,
        recordings: [{ articulationId: 0, rootNote: 60, loKey: 60, hiKey: 61, loVel: 0, hiVel: 127, take: 0 }],
        recordedSlurs: false,
    };
}

function setUp() {
    const loads: Load[] = [];
    const bridge = createLevainBridge({
        persistDeviceParam: vi.fn(),
        writeNativeBuiltinParameters: vi.fn(),
        sendNativeLiveMidiControl: vi.fn(() => Promise.resolve(true)),
        setLoadedMicPositions: vi.fn(),
        resolveEligibleDeviceWriteTarget: (deviceId: string) => ({ status: 'eligible', trackId: 'track-1', deviceId }),
        autoLoadLevainSamples: (_deviceId, _port, _instrumentId, _signal, onProgress) => {
            const settle = Promise.withResolvers<readonly MicPositionType[] | null>();
            loads.push({ settle, report: onProgress! });
            return settle.promise;
        },
    });
    const port = {} as MessagePort;

    function register() {
        levainStore.set({ d1: { ...defaultLevainState, patch: createDefaultPatch('violin-1') } });
        return bridge.registerLevainDevice('d1', { setParam: vi.fn(), handleCc: vi.fn() }, port);
    }

    return { bridge, loads, port, register };
}

function loadedBank(): LevainBankSummary | null | undefined {
    return levainStore.value?.d1?.loadedBank;
}

describe('the recordings a device pictures', () => {
    beforeEach(() => {
        levainStore.set({});
    });

    it('shows a loading bank as soon as it is announced and keeps it once committed', async () => {
        const { loads, register } = setUp();
        const registration = register();
        const violin = summaryOf('violin-1');
        expect(loadedBank()).toBeNull();

        loads[0]!.report({ type: 'bank', summary: violin });
        expect(loadedBank()).toBe(violin);

        loads[0]!.settle.resolve(['close']);
        await expect(registration).resolves.toBe('ready');
        expect(loadedBank()).toBe(violin);
    });

    it('ignores what a superseded load announces and settles with', async () => {
        const { bridge, loads, register } = setUp();
        const registration = register();
        const successor = bridge.loadSamplesForInstrument('d1', 'cello');
        const cello = summaryOf('cello');

        loads[1]!.report({ type: 'bank', summary: cello });
        loads[0]!.report({ type: 'bank', summary: summaryOf('violin-1') });
        expect(loadedBank()).toBe(cello);

        loads[0]!.settle.resolve(['close']);
        await vi.waitFor(() => expect(bridge.readRegistrySizes().committedBanks).toBe(1));
        expect(loadedBank()).toBe(cello);

        loads[1]!.settle.resolve(['close']);
        await expect(successor).resolves.toBe('ready');
        await expect(registration).resolves.toBe('ready');
        expect(loadedBank()).toBe(cello);
    });

    it('returns to the committed bank when the next load fails', async () => {
        const { bridge, loads, register } = setUp();
        const registration = register();
        const violin = summaryOf('violin-1');
        loads[0]!.report({ type: 'bank', summary: violin });
        loads[0]!.settle.resolve(['close']);
        await registration;

        const next = bridge.loadSamplesForInstrument('d1', 'cello');
        expect(loadedBank()).toBeNull();
        loads[1]!.report({ type: 'bank', summary: summaryOf('cello') });
        loads[1]!.settle.reject(new Error('decode failed'));

        await expect(next).resolves.toBe('failed');
        expect(loadedBank()).toBe(violin);
    });

    it('forgets the committed bank when the device is unregistered', async () => {
        const { bridge, loads, port, register } = setUp();
        const registration = register();
        loads[0]!.report({ type: 'bank', summary: summaryOf('violin-1') });
        loads[0]!.settle.resolve(['close']);
        await registration;

        bridge.unregisterLevainDevice('d1', port);
        const again = register();
        loads[1]!.settle.reject(new Error('decode failed'));

        await expect(again).resolves.toBe('failed');
        expect(loadedBank()).toBeNull();
    });
});

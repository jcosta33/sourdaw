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

function sounds(): boolean | undefined {
    return levainStore.value?.d1?.loadedBankSounds;
}

async function commitViolin({ loads, register }: ReturnType<typeof setUp>) {
    const registration = register();
    const violin = summaryOf('violin-1');
    loads[0]!.report({ type: 'bank', summary: violin });
    loads[0]!.settle.resolve(['close']);
    await registration;
    return violin;
}

describe('the recordings a device pictures', () => {
    beforeEach(() => {
        levainStore.set({});
    });

    it('fills a first bank in as it is announced, and calls it sounding once committed', async () => {
        const { loads, register } = setUp();
        const registration = register();
        const violin = summaryOf('violin-1');
        expect(loadedBank()).toBeNull();

        loads[0]!.report({ type: 'bank', summary: violin });
        expect(loadedBank()).toBe(violin);
        expect(sounds()).toBe(false);

        loads[0]!.settle.resolve(['close']);
        await expect(registration).resolves.toBe('ready');
        expect(loadedBank()).toBe(violin);
        expect(sounds()).toBe(true);
    });

    it('keeps the sounding bank until the next one is committed', async () => {
        const harness = setUp();
        const violin = await commitViolin(harness);
        const cello = summaryOf('cello');

        const next = harness.bridge.loadSamplesForInstrument('d1', 'cello');
        expect(loadedBank()).toBe(violin);
        harness.loads[1]!.report({ type: 'bank', summary: cello });
        expect(loadedBank()).toBe(violin);
        expect(sounds()).toBe(true);

        harness.loads[1]!.settle.resolve(['close']);
        await expect(next).resolves.toBe('ready');
        expect(loadedBank()).toBe(cello);
        expect(sounds()).toBe(true);
    });

    it('pictures a superseded load only once the engine has committed it', async () => {
        const { bridge, loads, register } = setUp();
        const registration = register();
        const successor = bridge.loadSamplesForInstrument('d1', 'cello');
        const violin = summaryOf('violin-1');
        const cello = summaryOf('cello');

        loads[1]!.report({ type: 'bank', summary: cello });
        loads[0]!.report({ type: 'bank', summary: violin });
        expect(loadedBank()).toBe(cello);
        expect(sounds()).toBe(false);

        loads[0]!.settle.resolve(['close']);
        await vi.waitFor(() => expect(bridge.readRegistrySizes().committedBanks).toBe(1));
        expect(loadedBank()).toBe(violin);
        expect(sounds()).toBe(true);

        loads[1]!.settle.resolve(['close']);
        await expect(successor).resolves.toBe('ready');
        await expect(registration).resolves.toBe('ready');
        expect(loadedBank()).toBe(cello);
    });

    it('keeps the sounding bank when the next load fails', async () => {
        const harness = setUp();
        const violin = await commitViolin(harness);

        const next = harness.bridge.loadSamplesForInstrument('d1', 'cello');
        harness.loads[1]!.report({ type: 'bank', summary: summaryOf('cello') });
        harness.loads[1]!.settle.reject(new Error('decode failed'));

        await expect(next).resolves.toBe('failed');
        expect(loadedBank()).toBe(violin);
        expect(sounds()).toBe(true);
    });

    it('keeps the sounding bank through two quick switches that never commit', async () => {
        const harness = setUp();
        const violin = await commitViolin(harness);

        void harness.bridge.loadSamplesForInstrument('d1', 'cello');
        const last = harness.bridge.loadSamplesForInstrument('d1', 'viola');
        harness.loads[1]!.report({ type: 'bank', summary: summaryOf('cello') });
        harness.loads[1]!.settle.resolve(null);
        harness.loads[2]!.report({ type: 'bank', summary: summaryOf('viola') });
        expect(loadedBank()).toBe(violin);
        harness.loads[2]!.settle.reject(new Error('decode failed'));

        await expect(last).resolves.toBe('failed');
        expect(loadedBank()).toBe(violin);
    });

    it("does not call a replaced node's bank sounding for the new node", async () => {
        const harness = setUp();
        await commitViolin(harness);

        void harness.bridge.registerLevainDevice('d1', { setParam: vi.fn(), handleCc: vi.fn() }, {} as MessagePort);

        expect(loadedBank()).toBeNull();
        expect(sounds()).toBe(false);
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

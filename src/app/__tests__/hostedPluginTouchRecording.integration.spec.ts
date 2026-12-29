import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { applyNativeHostedParameterTouch } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers, setAutomationRecordingDependencies, startAutomationRecording,
    stopAutomationRecording } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { createCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc,
    resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { isExternalPluginEditorActivationCurrent, observeExternalPluginEditorTouches } from '#/modules/PluginHost/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { initHostedPluginTouchRecording } from '../initHostedPluginTouchRecording';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';

vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...await original<typeof import('#/modules/AudioEngine/useCases')>(), applyNativeHostedParameterTouch: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (original) => ({
    ...await original<typeof import('#/modules/PluginHost/useCases')>(),
    observeExternalPluginEditorTouches: vi.fn(), isExternalPluginEditorActivationCurrent: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Touch = Parameters<Parameters<typeof observeExternalPluginEditorTouches>[0]>[0];
let push: (touch: Touch) => void;
let dispose: () => Promise<void>;
let operations: string[];
let refuseWrite: boolean;
let unknownAcquire: boolean;
let nativeCurrent: boolean;
const address = { instanceId: 'instance', parameterId: 4, generation: 55, gesture: 1 };
const initialPoints = [0, 8].map((beat) => ({ beat, value: 0.2, curve: 'linear' as const, tension: 0 }));

async function emit(touch: Touch, count: number): Promise<void> {
    push(touch);
    await vi.waitFor(() => expect(operations).toHaveLength(count));
}

describe('hosted editor Touch composed with the real recorder and Command transaction', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('hosted Touch fixture');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        const context = new AudioContext({ sampleRate: 48_000 });
        Object.defineProperties(context, { baseLatency: { value: 0 }, outputLatency: { value: 0 } });
        setAutomationRecordingDependencies({ getAudioContext: () => context, getCompensationDelay: () => 0 });
        const track = createTrack({ id: 'track', name: 'VST3 Touch', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ tracks: [{ ...track, automationMode: 'touch', devices: [{
            id: 'device', name: 'VST3 fixture', type: 'plugin', bypassed: false, parameterValues: {},
            externalPluginId: 'vst3:fixture', externalInstanceId: 'instance',
        }] }], selectedTrackId: track.id, ghostClips: [] });
        automationStore.set({ lanes: [{ id: 'ride', trackId: track.id, parameterId: 'device:4',
            parameterName: 'Cutoff', points: structuredClone(initialPoints), objects: [], visible: true,
            enabled: true, collapsed: false, minValue: 0, maxValue: 1 }] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        operations = [];
        refuseWrite = false;
        unknownAcquire = false;
        nativeCurrent = true;
        vi.mocked(isExternalPluginEditorActivationCurrent).mockReturnValue(true);
        vi.mocked(observeExternalPluginEditorTouches).mockImplementation((observe) => {
            push = observe;
            return () => {};
        });
        vi.mocked(applyNativeHostedParameterTouch).mockImplementation(async (command) => {
            operations.push(command.operation);
            const identity = { ...address, operation: command.operation };
            if (unknownAcquire && command.operation === 'acquire') {
                return { ...identity, disposition: 'unobserved', reason: 'callback missing' };
            }
            if (refuseWrite && command.operation === 'write') {
                return { ...identity, disposition: 'refused', reason: 'live slot busy', ownership: 'matching' };
            }
            if (command.operation === 'release' && nativeCurrent && !refuseWrite && !unknownAcquire) {
                expect(automationStore.value?.lanes[0]?.points.some((point) => point.value === 0.7)).toBe(true);
            }
            return { ...identity, disposition: 'applied', frame: operations.length * 24_000,
                loopWraps: 0, beat: operations.length + 1, sampleRate: 48_000,
                engineIncarnation: 'engine:1', isCurrent: () => nativeCurrent };
        });
        dispose = initHostedPluginTouchRecording();
    });
    afterEach(async () => {
        await dispose();
        stopAutomationRecording();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
    });

    it('flushes the real recorded ride before the matching native release', async () => {
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        await emit({ ...address, kind: 'release' }, 2);
        await dispose();
        expect(operations).toEqual(['acquire', 'release']);
        expect(automationStore.value?.lanes[0]?.points).toContainEqual({ beat: 2, value: 0.7, curve: 'linear', tension: 0 });
    });

    it('retires a known acquired owner after a later callback refuses its write', async () => {
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        refuseWrite = true;
        await emit({ ...address, kind: 'value', value: 0.9 }, 2);
        await emit({ ...address, kind: 'release' }, 3);
        await dispose();
        expect(operations).toEqual(['acquire', 'write', 'release']);
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('live slot busy'), 'warning');
    });

    it('reports an unobserved acquire, creates no recording, and sends its exact terminal', async () => {
        unknownAcquire = true;
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        await emit({ ...address, kind: 'release' }, 2);
        await dispose();
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('callback missing'), 'warning');
    });

    it('retains a finish whose real transaction loses commit authority until lifecycle cancellation', async () => {
        const handler = getAutomationHandlers().recordHostedParameterTouch;
        const execute = handler.execute;
        let calls = 0;
        const withdraw = vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
            const result = execute(action, context);
            calls += 1;
            if (calls === 2) {
                nativeCurrent = false;
            }
            return result;
        });
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        push({ ...address, kind: 'release' });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('ride was not saved'), 'warning'));
        expect(operations).toEqual(['acquire']);
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
        push({ ...address, kind: 'release' });
        transportStore.set({ ...defaultTransportState, isPlaying: false });
        await vi.waitFor(() => expect(operations).toEqual(['acquire', 'release']));
        withdraw.mockRestore();
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
    });

    it('leaves Read mode untouched', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected project tracks');
        }
        trackStore.set({ ...state, tracks: state.tracks.map((track) => ({ ...track, automationMode: 'read' })) });
        push({ ...address, kind: 'value', value: 0.7 });
        push({ ...address, kind: 'release' });
        await dispose();
        expect(operations).toEqual([]);
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
    });
});

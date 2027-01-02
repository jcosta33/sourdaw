import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type AutomationLane } from '../../../models/Automation';
import { automationStore, type AutomationStoreState } from '../../../stores/automationStore';
import { getAutomationHandlers } from '../../getAutomationHandlers';
import { createHostedTouchAutomationRecording } from '../createHostedTouchAutomationRecording';
import { recordAutomationValue } from '../recordAutomationValue';
import { setAutomationRecordingDependencies } from '../recordingDependencies';
import { releaseTouchAutomation } from '../releaseTouchAutomation';
import { startAutomationRecording } from '../startAutomationRecording';
import { stopAutomationRecording } from '../stopAutomationRecording';

const baseline = [0, 8].map((beat) => ({ beat, value: 0.2, curve: 'linear' as const, tension: 0 }));
const lane: AutomationLane = {
    id: 'track-lane',
    trackId: 'track',
    parameterId: 'gain',
    parameterName: 'Gain',
    points: baseline,
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};
let recorders: NonNullable<ReturnType<typeof createHostedTouchAutomationRecording>>[];

function capture() {
    const recorder = createHostedTouchAutomationRecording('track', 'gain', lane.id, () => true);
    if (!recorder) {
        throw new Error('Expected the bound hosted producer');
    }
    recorders.push(recorder);
    return recorder;
}

function lanePoints(id = lane.id) {
    return automationStore.value?.lanes.find((candidate) => candidate.id === id)?.points;
}

function expectProjectProjection(): void {
    flushAutomergeStorageWrites();
    const document = getCrdtDoc<{ automation: AutomationStoreState }>('root');
    expect(document?.automation).toEqual(automationStore.value);
}

describe('hosted Touch lane identity and independent producer buffers', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('hosted Touch lane binding');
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
        setAutomationRecordingDependencies({ getAudioContext: () => context, getMixLatencySeconds: () => 0 });
        const track = createTrack({ id: 'track', name: 'Touch', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ tracks: [{ ...track, automationMode: 'touch' }], selectedTrackId: track.id, ghostClips: [] });
        automationStore.set({ lanes: [structuredClone(lane)] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        recorders = [];
    });
    afterEach(async () => {
        for (const recorder of recorders) {
            await recorder.discard();
        }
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

    it('keeps ownerless points on the same lane pending independently and restores both producers through Undo', async () => {
        recordAutomationValue('track', 'gain', 0.35, 1.5);
        const recorder = capture();
        expect(await recorder.sample(0.7, 3, 0)).toBe(true);
        releaseTouchAutomation('track', 'gain');
        expect(lanePoints()).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(lanePoints()?.some((point) => point.value === 0.7)).toBe(false);
        expect(await recorder.release()).toBe(true);
        expect(lanePoints()).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(lanePoints()).toContainEqual({ beat: 3, value: 0.7, curve: 'linear', tension: 0 });
        const committed = structuredClone(lanePoints());
        stopAutomationRecording(4);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        await undo();
        expect(lanePoints()).toEqual(baseline);
        expectProjectProjection();
        await redo();
        expect(lanePoints()).toEqual(committed);
        expectProjectProjection();
    });

    it('preserves a committed hosted ride when an ownerless producer later releases on the same lane', async () => {
        recordAutomationValue('track', 'gain', 0.35, 1.5);
        const recorder = capture();
        expect(await recorder.sample(0.7, 3, 0)).toBe(true);
        expect(await recorder.release()).toBe(true);
        expect(lanePoints()?.some((point) => point.value === 0.35)).toBe(false);
        releaseTouchAutomation('track', 'gain');
        expect(lanePoints()).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(lanePoints()).toContainEqual({ beat: 3, value: 0.7, curve: 'linear', tension: 0 });
        expectProjectProjection();
    });

    it('does not flush private hosted points when an ownerless clip producer releases', async () => {
        automationStore.set({ lanes: [{ ...structuredClone(lane), id: 'clip-lane', clipId: 'clip' }, lane] });
        recordAutomationValue('track', 'gain', 0.35, 1.5);
        const recorder = capture();
        expect(await recorder.sample(0.7, 3, 0)).toBe(true);
        releaseTouchAutomation('track', 'gain');
        expect(lanePoints('clip-lane')).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(lanePoints()).toEqual(baseline);
        expect(await recorder.release()).toBe(true);
        expect(lanePoints('clip-lane')?.some((point) => point.value === 0.7)).toBe(false);
        expect(lanePoints()?.some((point) => point.value === 0.35)).toBe(false);
        expect(lanePoints()).toContainEqual({ beat: 3, value: 0.7, curve: 'linear', tension: 0 });
        expectProjectProjection();
    });

    it('discards only the invalid hosted buffer while ordinary input retains its existing disabled-lane behavior', async () => {
        recordAutomationValue('track', 'gain', 0.35, 1.5);
        const recorder = capture();
        expect(await recorder.sample(0.7, 3, 0)).toBe(true);
        automationStore.set({ lanes: [{ ...lane, enabled: false }] });
        stopAutomationRecording(4);
        expect(lanePoints()).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(lanePoints()?.some((point) => point.value === 0.7)).toBe(false);
        expect(await recorder.release()).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });

    it('keeps a committed loop pass and its Undo when disable and re-enable withdraw only the pending pass', async () => {
        const recorder = capture();
        expect(await recorder.sample(0.8, 2, 0)).toBe(true);
        expect(await recorder.sample(0.6, 3, 1)).toBe(true);
        const committed = structuredClone(lanePoints());
        expect(committed).toContainEqual({ beat: 2, value: 0.8, curve: 'linear', tension: 0 });
        automationStore.set({ lanes: [{ ...lane, points: lanePoints() ?? [], enabled: false }] });
        automationStore.set({ lanes: [{ ...lane, points: lanePoints() ?? [] }] });
        expect(await recorder.sample(0.9, 4, 1)).toBe(false);
        expect(await recorder.release()).toBe(false);
        stopAutomationRecording(5);
        expect(lanePoints()).toEqual(committed);
        expect(lanePoints()?.some((point) => point.value === 0.6)).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(lanePoints()).toEqual(baseline);
        await redo();
        expect(lanePoints()).toEqual(committed);
        expectProjectProjection();
        startAutomationRecording();
        const fresh = capture();
        expect(await fresh.sample(0.45, 4, 0)).toBe(true);
        expect(await fresh.release()).toBe(true);
        expect(lanePoints()).toContainEqual({ beat: 4, value: 0.45, curve: 'linear', tension: 0 });
    });
});

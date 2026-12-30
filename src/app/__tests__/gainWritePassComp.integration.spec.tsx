import * as Automerge from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { AutomergeStorageWriteConflictError, configureAutomergeStoragePort, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { getAutomergeStoragePort } from '#/infra/store/storage/automergeStorageRuntime';
import { TakeLanesView } from '#/modules/Arrangement/presentations/views';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { captureOfflineRenderInput, readAudioEngine, renderOfflineInput } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, setAutomationRecordingDependencies } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, reconcileSessionUndoForProject, redo, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, getCrdtDoc, projectCrdtToStores, replaceCrdtDocInLineage } from '#/modules/CrdtDocument/useCases';
import { MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { notePanicParticipants, stopPlayback, togglePlayback } from '#/modules/Transport/useCases';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';
import { configureOfflineRenderProjections } from '../configureOfflineRenderProjections';

import { bootWalkProject, readWalkProjectId, teardownWalkProject } from './editUndoWalkBoot';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

let cursorBeat = 2;
let startedWorkers = 0;
type Gain = ReturnType<ReturnType<typeof createMockAudioContext>['createGain']>;
const offlineGains: Gain[] = [];

class SchedulerWorker extends EventTarget {
    onmessage: ((event: MessageEvent) => void) | null = null;
    postMessage(message: unknown): void {
        if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'start') {
            startedWorkers += 1;
        }
    }
    terminate(): void {}
}

function gainLane() {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === 'gain-ride');
    if (!lane) {
        throw new Error('Expected the captured gain lane.');
    }
    return lane;
}

function rawGainLane() {
    const lane = getCrdtDoc<{ automation: AutomationStoreState }>('root')?.automation.lanes.find(
        (candidate) => candidate.id === 'gain-ride'
    );
    if (!lane) {
        throw new Error('Expected the raw captured gain lane.');
    }
    return lane;
}

function resetHistory(): void {
    clearUndoHistory();
    reconcileSessionUndoForProject({ projectId: readWalkProjectId(), captureWitness: captureDurableDocumentWitness });
}

async function playAt(beat: number): Promise<void> {
    cursorBeat = beat;
    transportStore.set({ ...transportStore.value!, isPlaying: false, playheadPosition: beat });
    const before = startedWorkers;
    togglePlayback();
    await vi.waitFor(() => expect(startedWorkers).toBe(before + 1));
}

async function recordFader(
    gain: number,
    samples: Array<[number, number]> = [[2, gain]],
    beforeStop?: () => void | Promise<void>,
    beforeSample?: (index: number) => void | Promise<void>
): Promise<void> {
    await playAt(2);
    const fader = screen.getByRole('slider', { name: 'Gain Comp gain' });
    const cap = fader.querySelector('[data-role="fader-cap"]');
    if (!cap) {
        throw new Error('Expected the real fader cap.');
    }
    const current = trackStore.value!.tracks.find((track) => track.id === 'track')!.gain;
    const startPosition = faderValueToPosition(current, 0, FADER_MAX_GAIN, 'gain');
    await act(async () => {
        fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
        for (const [index, [beat, sample]] of samples.entries()) {
            const preparation = beforeSample?.(index);
            if (preparation) {
                await preparation;
            }
            cursorBeat = beat;
            const targetPosition = faderValueToPosition(sample, 0, FADER_MAX_GAIN, 'gain');
            fireEvent.pointerMove(fader, { pointerId: 1, clientY: 50 + (startPosition - targetPosition) * 100 });
        }
        fireEvent.pointerUp(fader, { button: 0, pointerId: 1 });
    });
    await vi.waitFor(() => expect(trackStore.value!.tracks.find((track) => track.id === 'track')!.gain).toBeCloseTo(gain));
    cursorBeat = 8;
    await beforeStop?.();
    await act(async () => { await stopPlayback(); });
    flushAutomergeStorageWrites();
}

async function swipeFirstPass(): Promise<void> {
    const button = screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' });
    const row = button.parentElement;
    const strip = row?.querySelector('[role="presentation"]');
    if (!strip) {
        throw new Error('Expected the inherited comp swipe strip.');
    }
    await act(async () => {
        fireEvent.pointerDown(strip, { pointerId: 2, isPrimary: true, button: 0, buttons: 1, clientX: 200 / 3 });
        fireEvent.pointerMove(strip, { pointerId: 2, buttons: 1, clientX: 400 / 3 });
        fireEvent.pointerUp(strip, { pointerId: 2, button: 0, clientX: 400 / 3 });
    });
    await vi.waitFor(() => expect(gainLane().writePassComp?.selection).toHaveLength(3));
}

function installOfflineContext(): void {
    vi.stubGlobal('OfflineAudioContext', class {
        constructor(channels: number, length: number, sampleRate: number) {
            const context = createMockAudioContext();
            const createGain = context.createGain;
            context.sampleRate = sampleRate;
            context.baseLatency = 0;
            context.outputLatency = 0;
            context.createGain = vi.fn(() => {
                const node = createGain();
                offlineGains.push(node);
                return node;
            });
            return Object.assign(context, {
                length,
                startRendering: async () => context.createBuffer(channels, length, sampleRate),
            });
        }
    });
}

describe('Gain Write pass comp through production composition', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        bootWalkProject();
        configureOfflineRenderProjections();
        vi.stubGlobal('Worker', SchedulerWorker);
        startedWorkers = 0;
        offlineGains.length = 0;
        cursorBeat = 2;
        const engine = readAudioEngine();
        Object.defineProperties(engine.context, {
            currentTime: { configurable: true, value: 0 },
            baseLatency: { configurable: true, value: 0 },
            outputLatency: { configurable: true, value: 0 },
        });
        setAutomationRecordingDependencies({ getAudioContext: () => engine.context, getCompensationDelay: () => 0 });
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => cursorBeat });
        notePanicParticipants.configure({ settleGeneratedNotes: async () => {}, voiceReleases: [] });
        const track = createTrack({ id: 'track', name: 'Gain Comp', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            ...trackStore.value!,
            tracks: [...trackStore.value!.tracks, { ...track, gain: 0.8, automationMode: 'write', showVariationLanes: true }],
            selectedTrackId: track.id,
        });
        automationStore.set({ lanes: [{
            id: 'gain-ride', trackId: track.id, parameterId: 'gain', parameterName: 'Gain',
            points: [0, 12].map((beat) => ({ beat, value: 0.2, curve: 'linear', tension: 0 })),
            objects: [], visible: true, enabled: true, collapsed: false, minValue: 0, maxValue: FADER_MAX_GAIN,
        }] });
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 2 });
        flushAutomergeStorageWrites();
        resetHistory();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            if (this.dataset.role === 'fader-track') {
                return new DOMRect(0, 0, 40, 100);
            }
            return new DOMRect(0, 0, 200, 24);
        });
        render(<TooltipProvider><MixerPanel /><TakeLanesView /></TooltipProvider>);
    });

    afterEach(async () => {
        await stopPlayback();
        cleanup();
        teardownWalkProject();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('records real fader passes, swipes a prior interval, and replays it after a cold document projection', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        const recorded = structuredClone(gainLane());
        expect(recorded.writePassComp?.passes.map((pass) => pass.kind)).toEqual(['original', 'recorded', 'recorded']);
        expect(new Set(recorded.writePassComp?.passes.map((pass) => pass.id)).size).toBe(3);
        expect(screen.queryByText(/No takes yet/)).not.toBeInTheDocument();
        resetHistory();

        await swipeFirstPass();
        const selected = structuredClone(gainLane());
        expect(getAutomationValueAtBeat(selected.id, 3)).toBeCloseTo(0.7);
        expect(getAutomationValueAtBeat(selected.id, 4)).toBeCloseTo(0.4);
        expect(getAutomationValueAtBeat(selected.id, 5)).toBeCloseTo(0.4);
        expect(getAutomationValueAtBeat(selected.id, 6)).toBeCloseTo(0.7);
        expect(getAutomationValueAtBeat(selected.id, 7)).toBeCloseTo(0.7);
        expect(screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' })).toHaveAttribute('aria-pressed', 'false');
        expect(undoStore.value?.past).toHaveLength(1);
        await vi.waitFor(() => expect(JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!).past).toHaveLength(1));
        const document = getCrdtDoc('root');
        if (!document) {
            throw new Error('Expected the committed project document.');
        }
        await act(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load(Automerge.save(document)) });
            projectCrdtToStores({ resetProjections: true });
            clearHandlerRegistry();
            registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => false }));
            reconcileSessionUndoForProject({ projectId: readWalkProjectId(), captureWitness: captureDurableDocumentWitness });
        });
        expect(gainLane()).toEqual(selected);
        await act(async () => { expect((await undo()).headConsumed).toBe(true); });
        expect(gainLane()).toEqual(recorded);
        await act(async () => { await redo(); });
        expect(gainLane()).toEqual(selected);
    });

    it('feeds the chosen source to the real live scheduler and offline AudioParam schedule at discriminating frames', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        await swipeFirstPass();
        trackStore.set({ ...trackStore.value!, tracks: trackStore.value!.tracks.map((track) =>
            track.id === 'track' ? { ...track, automationMode: 'read' } : track) });
        flushAutomergeStorageWrites();
        const schedule = vi.spyOn(readAudioEngine(), 'scheduleTrackGain');
        for (const [beat, expected] of [[3, 0.7], [5, 0.4], [7, 0.7]]) {
            schedule.mockClear();
            await playAt(beat!);
            await vi.waitFor(() => expect(schedule).toHaveBeenCalledWith('track', expect.closeTo(expected!, 8), 0));
            const call = schedule.mock.calls.find(([track]) => track === 'track');
            expect(Math.round(call![2] * 48_000)).toBe(0);
            await stopPlayback();
        }
        installOfflineContext();
        const input = captureOfflineRenderInput({ durationBeats: 10, sampleRate: 48_000, tailSeconds: 0 });
        await renderOfflineInput(input);
        const scheduled = offlineGains.find((node) => node.gain.setValueAtTime.mock.calls.some(
            ([value, seconds]) => Math.abs(Number(value) - 0.4) < 1e-8 && Math.round(Number(seconds) * 48_000) === 96_000
        ));
        expect(scheduled).toBeDefined();
        expect(scheduled!.gain.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.7, 8), 3);
        expect(scheduled!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.7, 8), 2);
    });

    it('reports an unsupported nonlinear boundary through the user conflict route without history or writes', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        const lane = gainLane();
        automationStore.set({ lanes: [{ ...lane, points: [
            { beat: 2, value: 0.7, curve: 'exponential', tension: 0.5 },
            { beat: 8, value: 0.3, curve: 'linear', tension: 0 },
        ] }] });
        flushAutomergeStorageWrites();
        resetHistory();
        const before = structuredClone(gainLane());
        const button = screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' });
        const strip = button.parentElement?.querySelector('[role="presentation"]');
        if (!strip) {
            throw new Error('Expected the inherited swipe strip.');
        }
        await act(async () => {
            fireEvent.pointerDown(strip, { pointerId: 2, isPrimary: true, button: 0, buttons: 1, clientX: 200 / 3 });
            fireEvent.pointerUp(strip, { pointerId: 2, button: 0, clientX: 400 / 3 });
        });
        await vi.waitFor(() => expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('outside curve'), 'warning'));
        expect(gainLane()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('undoes and redoes uninterrupted loop passes as one exact recording segment', async () => {
        const before = structuredClone(gainLane());
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await recordFader(0.9, [[2, 0.4], [7, 0.5], [2, 0.8], [7, 0.9]]);
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes).toHaveLength(3);
        await act(async () => { expect((await undo()).headConsumed).toBe(true); });
        expect(gainLane()).toEqual(before);
        await act(async () => { await redo(); });
        expect(gainLane()).toEqual(after);
    });

    it('keeps a refused fader loop pass intact when Stop retries it and replays its exact recording history', async () => {
        const before = structuredClone(gainLane());
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the validated project publication boundary.');
        }
        let deny = true;
        const refuse = (input: Parameters<typeof port.mutateDoc>[0]): void => {
            if (deny && input.changedKeys.includes('automation')) {
                throw new AutomergeStorageWriteConflictError('Fixture holds the ending loop pass.');
            }
        };
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        try {
            await recordFader(0.9, [[2, 0.4], [7, 0.5], [2, 0.8], [7, 0.9]], () => {
                expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Press Stop again'), 'error');
                expect(rawGainLane().points).toEqual(before.points);
                resetHistory();
                deny = false;
            }, (index) => {
                if (index === 2) {
                    configureAutomergeStoragePort({
                        ...port,
                        mutateDoc: (input) => { refuse(input); port.mutateDoc(input); },
                        mutateDocValidated: (input) => { refuse(input); mutateValidated(input); },
                    });
                }
            });
            expect(transportStore.value?.isPlaying).toBe(false);
            const after = structuredClone(gainLane());
            expect(rawGainLane()).toEqual(after);
            expect(after.writePassComp?.passes).toHaveLength(2);
            expect(after.points).toEqual(expect.arrayContaining([
                expect.objectContaining({ beat: 2, value: expect.closeTo(0.4, 8) }),
                expect.objectContaining({ beat: 7, value: expect.closeTo(0.5, 8) }),
            ]));
            expect(getAutomationValueAtBeat(after.id, 4.5)).toBeCloseTo(0.45);
            expect(undoStore.value?.past).toHaveLength(1);
            await act(async () => { expect((await undo()).headConsumed).toBe(true); });
            expect(gainLane()).toEqual(before);
            expect(rawGainLane()).toEqual(before);
            await act(async () => { await redo(); });
            expect(gainLane()).toEqual(after);
            expect(rawGainLane()).toEqual(after);
            await act(async () => { await stopPlayback(); });
            expect(gainLane()).toEqual(after);
            expect(undoStore.value?.past).toHaveLength(1);
        } finally {
            configureAutomergeStoragePort(port);
        }
    });

    it.each(['touch', 'latch'] as const)('replays a completed Write lap followed by a real %s fader gesture without stale compound history', async (mode) => {
        const before = structuredClone(gainLane());
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await recordFader(0.7, [[2, 0.4], [7, 0.5], [2, 0.8], [4, 0.6], [6, 0.7]], undefined, async (index) => {
            if (index === 3) {
                expect(gainLane().writePassComp?.passes).toHaveLength(2);
                expect(getAutomationValueAtBeat(gainLane().id, 4.5)).toBeCloseTo(0.45);
                await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode } });
                expect(trackStore.value!.tracks.find((track) => track.id === 'track')?.automationMode).toBe(mode);
            }
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        const after = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(after);
        expect(rawGainLane().points).toEqual(expect.arrayContaining([
            expect.objectContaining({ beat: 6, value: expect.closeTo(0.7, 8) }),
        ]));
        expect(getAutomationValueAtBeat(after.id, 5)).toBeCloseTo(0.65);
        if (mode === 'latch') {
            expect(getAutomationValueAtBeat(after.id, 6)).toBeCloseTo(0.7);
        }
        expect(after.writePassComp?.passes).toHaveLength(2);
        const historyLength = undoStore.value!.past.length;
        expect(historyLength).toBeGreaterThan(0);
        let undoCount = 0;
        while (undoStore.value!.past.length > 0) {
            expect(undoCount).toBeLessThan(historyLength);
            await act(async () => { expect((await undo()).headConsumed).toBe(true); });
            expect(rawGainLane()).toEqual(gainLane());
            undoCount += 1;
        }
        expect(gainLane()).toEqual(before);
        for (let index = 0; index < undoCount; index += 1) {
            await act(async () => { await redo(); });
            expect(rawGainLane()).toEqual(gainLane());
        }
        expect(gainLane()).toEqual(after);
    });

    it('preserves another fader Touch release when a later Gain loop candidate is refused', async () => {
        const touchTrack = createTrack({ id: 'touch-track', name: 'Touch Comp', kind: 'audio', withoutDefaultDevice: true });
        await act(async () => {
            trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks,
                { ...touchTrack, gain: 0.8, automationMode: 'touch' }] });
            automationStore.set({ lanes: [...automationStore.value!.lanes,
                { ...structuredClone(gainLane()), id: 'touch-ride', trackId: touchTrack.id }] });
            transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
            flushAutomergeStorageWrites();
        });
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the validated project publication boundary.');
        }
        const beforeTouch = structuredClone(automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')!.points);
        let denyGain = false;
        const refuseGainCandidate = (document: { readonly [key: string]: unknown }): void => {
            const state = document.automation;
            if (denyGain && typeof state === 'object' && state !== null && 'lanes' in state && Array.isArray(state.lanes) &&
                state.lanes.some((lane: unknown) => typeof lane === 'object' && lane !== null &&
                    'id' in lane && lane.id === 'gain-ride' && 'writePassComp' in lane)) {
                throw new AutomergeStorageWriteConflictError('Fixture refuses only the Gain compound candidate.');
            }
        };
        let releasedPoints: ReturnType<typeof gainLane>['points'] = [];
        try {
            configureAutomergeStoragePort({
                ...port,
                mutateDoc: (input) => port.mutateDoc({
                    ...input,
                    changeFn: (document) => {
                        input.changeFn(document);
                        refuseGainCandidate(document);
                    },
                }),
                mutateDocValidated: (input) => mutateValidated({
                    ...input,
                    validateDocument: (document) => {
                        input.validateDocument(document);
                        refuseGainCandidate(document);
                    },
                }),
            });
            await recordFader(0.9, [[2, 0.4], [7, 0.5], [2, 0.8], [7, 0.9]], () => {
                expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Press Stop again'), 'error');
                const raw = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                expect(raw?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(releasedPoints);
                expect(releasedPoints).toEqual(expect.arrayContaining([
                    expect.objectContaining({ beat: 5, value: expect.closeTo(0.3, 8) }),
                    expect.objectContaining({ beat: 6, value: expect.closeTo(0.6, 8) }),
                ]));
                denyGain = false;
            }, (index) => {
                if (index !== 2) {
                    return;
                }
                const fader = screen.getByRole('slider', { name: 'Touch Comp gain' });
                const cap = fader.querySelector('[data-role="fader-cap"]');
                if (!cap) {
                    throw new Error('Expected the real Touch fader cap.');
                }
                denyGain = true;
                cursorBeat = 5;
                fireEvent.pointerDown(cap, { button: 0, pointerId: 3, clientY: 50 });
                const firstDelta = faderValueToPosition(0.8, 0, FADER_MAX_GAIN, 'gain') - faderValueToPosition(0.3, 0, FADER_MAX_GAIN, 'gain');
                fireEvent.pointerMove(fader, { pointerId: 3, clientY: 50 + firstDelta * 100 });
                cursorBeat = 6;
                const delta = faderValueToPosition(0.8, 0, FADER_MAX_GAIN, 'gain') - faderValueToPosition(0.6, 0, FADER_MAX_GAIN, 'gain');
                fireEvent.pointerMove(fader, { pointerId: 3, clientY: 50 + delta * 100 });
                fireEvent.pointerUp(fader, { button: 0, pointerId: 3 });
                releasedPoints = structuredClone(automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')!.points);
                expect(releasedPoints).not.toEqual(beforeTouch);
                expect(getCrdtDoc<{ automation: AutomationStoreState }>('root')?.automation.lanes.find(
                    (lane) => lane.id === 'touch-ride'
                )?.points).toEqual(beforeTouch);
            });
        } finally {
            configureAutomergeStoragePort(port);
        }
    });

    it('reselects the curve the point merger admitted when close samples collapse', async () => {
        await recordFader(0.9, [[2, 0.3], [2.02, 0.9], [7, 0.9]]);
        const admitted = getAutomationValueAtBeat(gainLane().id, 2.01);
        expect(admitted).toBeGreaterThan(0.8);
        await recordFader(0.7);
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' }));
        });
        await vi.waitFor(() => expect(getAutomationValueAtBeat(gainLane().id, 2.01)).toBeCloseTo(admitted!, 10));
    });

    it('reopens competing first captures without losing either source and undoes a later explicit source choice', async () => {
        const base = getCrdtDoc('root');
        if (!base) {
            throw new Error('Expected the project before either first capture.');
        }
        const peerBase = Automerge.clone(base);
        await recordFader(0.4);
        const left = getCrdtDoc('root');
        if (!left) {
            throw new Error('Expected the first peer recording.');
        }
        await act(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: peerBase });
            projectCrdtToStores({ resetProjections: true });
        });
        resetHistory();
        await recordFader(0.7);
        const right = getCrdtDoc('root');
        if (!right) {
            throw new Error('Expected the independent peer recording.');
        }
        const reopened = Automerge.load<Record<string, unknown>>(Automerge.save(Automerge.merge(Automerge.clone(left), Automerge.clone(right))));
        const beforeProjection = Automerge.getHeads(reopened);
        await act(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: reopened });
            projectCrdtToStores({ resetProjections: true });
        });
        const merged = structuredClone(gainLane());
        const passes = merged.writePassComp!.passes.filter((pass) => pass.kind === 'recorded');
        expect(passes).toHaveLength(2);
        expect(passes.some((pass) => pass.points.some((point) => Math.abs(point.value - 0.4) < 1e-8))).toBe(true);
        expect(passes.some((pass) => pass.points.some((point) => Math.abs(point.value - 0.7) < 1e-8))).toBe(true);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeProjection);
        const rawValue = getAutomationValueAtBeat(merged.id, 5);
        expect([0.4, 0.7].some((value) => Math.abs(value - rawValue!) < 1e-8)).toBe(true);
        const activeId = merged.writePassComp!.selection[0]?.passId;
        expect(passes.find((pass) => pass.id === activeId)?.points.some((point) => Math.abs(point.value - rawValue!) < 1e-8)).toBe(true);
        resetHistory();
        const sourceIndex = passes.findIndex((pass) => pass.points.some((point) => Math.abs(point.value - 0.4) < 1e-8));
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: `Comp Gain pass ${sourceIndex + 1} across its full pass` }));
        });
        await vi.waitFor(() => expect(getAutomationValueAtBeat(merged.id, 5)).toBeCloseTo(0.4));
        await act(async () => { expect((await undo()).headConsumed).toBe(true); });
        expect(gainLane()).toEqual(merged);
        await act(async () => { await redo(); });
        expect(getAutomationValueAtBeat(merged.id, 5)).toBeCloseTo(0.4);
        expect(gainLane().writePassComp!.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
    });

    it('finishes Stop and retains an unpublished pass through idle retries until the same owner can publish once', async () => {
        const before = structuredClone(gainLane());
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the real validated project publication boundary.');
        }
        let deny = true;
        const refuse = (input: Parameters<typeof port.mutateDoc>[0]): void => {
            if (deny && input.changedKeys.includes('automation')) {
                throw new AutomergeStorageWriteConflictError('Fixture holds the same-lane publication.');
            }
        };
        await recordFader(0.4, [[2, 0.4]], () => {
            resetHistory();
            configureAutomergeStoragePort({
                ...port,
                mutateDoc: (input) => { refuse(input); port.mutateDoc(input); },
                mutateDocValidated: (input) => { refuse(input); mutateValidated(input); },
            });
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Press Stop again'), 'error');
        await act(async () => { await stopPlayback(); });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);

        deny = false;
        await act(async () => { await stopPlayback(); });
        const published = structuredClone(gainLane());
        expect(published.writePassComp?.passes).toHaveLength(2);
        expect(published.writePassComp?.passes[1]).toMatchObject({ startBeat: 2, endBeat: 8 });
        expect(getAutomationValueAtBeat(published.id, 5)).toBeCloseTo(0.4);
        expect(undoStore.value?.past).toHaveLength(1);
        await act(async () => { await stopPlayback(); });
        expect(gainLane()).toEqual(published);
        expect(undoStore.value?.past).toHaveLength(1);
        configureAutomergeStoragePort(port);
    });

    it('does not send samples from a removed lane into a recreated lane with the same logical id', async () => {
        await recordFader(0.4, [[2, 0.4]], async () => {
            await executeAppAction({ type: 'removeAutomationLane', payload: { laneId: 'gain-ride' } });
            await executeAppAction({ type: 'addAutomationLane', payload: {
                trackId: 'track', parameterId: 'gain', parameterName: 'Gain', laneId: 'gain-ride',
            } });
            resetHistory();
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane().points).toEqual([]);
        expect(gainLane().writePassComp).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
        await act(async () => { await stopPlayback(); });
        expect(gainLane().points).toEqual([]);
        expect(gainLane().writePassComp).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('defers a retained Gain retry while an ordinary Touch gesture keeps its point-only history', async () => {
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the project publication boundary.');
        }
        const refuse = (input: Parameters<typeof port.mutateDoc>[0]): void => {
            if (input.changedKeys.includes('automation')) {
                throw new AutomergeStorageWriteConflictError('Fixture holds the Gain publication.');
            }
        };
        await recordFader(0.4, [[2, 0.4]], () => {
            configureAutomergeStoragePort({
                ...port,
                mutateDoc: (input) => { refuse(input); port.mutateDoc(input); },
                mutateDocValidated: (input) => { refuse(input); mutateValidated(input); },
            });
        });
        configureAutomergeStoragePort(port);
        trackStore.set({ ...trackStore.value!, tracks: trackStore.value!.tracks.map((track) =>
            track.id === 'track' ? { ...track, automationMode: 'touch' } : track) });
        flushAutomergeStorageWrites();
        await recordFader(0.6, [[2, 0.6]], resetHistory);
        expect(gainLane().writePassComp).toBeUndefined();
        const entry = undoStore.value?.past.at(-1);
        if (entry?.kind !== 'action') {
            throw new Error('Expected the ordinary Touch recording inverse.');
        }
        expect(entry.action.type).toBe('restoreAutomationLanePoints');
        expect(entry.action.payload).not.toHaveProperty('comp');
        expect(transportStore.value?.isPlaying).toBe(false);
        await act(async () => { await stopPlayback(); });
        expect(gainLane().writePassComp?.passes).toHaveLength(2);
        expect(getAutomationValueAtBeat(gainLane().id, 5)).toBeCloseTo(0.4);
    });

    it('uses the static fader as the exterior when active points were cleared but prior sources remain', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        automationStore.set({ lanes: [{ ...gainLane(), points: [] }] });
        flushAutomergeStorageWrites();
        const cleared = structuredClone(gainLane());
        resetHistory();
        await swipeFirstPass();
        expect(getAutomationValueAtBeat(gainLane().id, 3)).toBeCloseTo(0.7);
        expect(getAutomationValueAtBeat(gainLane().id, 5)).toBeCloseTo(0.4);
        expect(getAutomationValueAtBeat(gainLane().id, 7)).toBeCloseTo(0.7);
        await act(async () => { expect((await undo()).headConsumed).toBe(true); });
        expect(gainLane()).toEqual(cleared);
    });
});

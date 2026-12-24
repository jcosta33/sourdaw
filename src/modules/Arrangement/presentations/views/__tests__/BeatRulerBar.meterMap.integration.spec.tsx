import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import {
    defaultTransportState,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';
import { BeatRulerBar } from '../BeatRulerBar';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

type Paint = {
    labels: { text: string; x: number; y: number }[];
    rectangles: { x: number; y: number; width: number; height: number }[];
};
type Project = {
    tracks: NonNullable<typeof trackStore.value>;
    timeSignatureMap: NonNullable<typeof timeSignatureMapStore.value>;
};

const paints: Paint[] = [];
let stopProjectionBridge: () => void;
let canvasWidth = 600;

function recordCanvas(): void {
    vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockImplementation(() => canvasWidth);
    const context = document.createElement('canvas').getContext('2d');
    if (!context) {
        throw new Error('The canvas platform fixture must provide a 2D context');
    }
    // The face sits 10px above and 3px below its baseline, which puts the baseline at 17.5.
    vi.spyOn(context, 'measureText').mockReturnValue({
        width: 0,
        fontBoundingBoxAscent: 10,
        fontBoundingBoxDescent: 3,
    } as TextMetrics);
    vi.spyOn(context, 'fillRect').mockImplementation((x, y, width, height) => {
        // The ground is the one fill that covers the whole ruler, so it opens each paint.
        if (x === 0 && y === 0 && width === canvasWidth && height === 22) {
            paints.push({ labels: [], rectangles: [] });
        } else {
            paints.at(-1)?.rectangles.push({ x, y, width, height });
        }
    });
    vi.spyOn(context, 'fillText').mockImplementation((text, x, y) => {
        paints.at(-1)?.labels.push({ text, x, y });
    });
    vi.spyOn(context, 'setTransform');
}

function owners() {
    flushAutomergeStorageWrites();
    const project = getCrdtDoc<Project>('root');
    if (!project) {
        throw new Error('Expected the current CRDT project');
    }
    return structuredClone({
        raw: { tracks: project.tracks, timeSignatureMap: project.timeSignatureMap },
        projected: { tracks: trackStore.value, timeSignatureMap: timeSignatureMapStore.value },
    });
}

function mountRuler(): HTMLCanvasElement {
    render(<BeatRulerBar />);
    const canvas = screen.getByLabelText('Beat ruler').querySelector('canvas');
    if (!canvas) {
        throw new Error('The mounted ruler must contain its canvas');
    }
    expect(canvas.width).toBe(canvasWidth * window.devicePixelRatio);
    return canvas;
}

/** A bar line stands the ruler's full height. */
const barLineAt = (x: number) => ({ x, y: 0, width: 1, height: 22 });

async function expectFreshBar(cursor: number, bar: number, beat: number): Promise<void> {
    const view = timelineViewStore.value!;
    const x = beat * view.pixelsPerBeat - view.scrollX;
    await waitFor(() => {
        expect(paints.length).toBeGreaterThan(cursor);
        const paint = paints.at(-1)!;
        expect(paint.labels).toContainEqual({ text: String(bar), x: x + 5, y: 17.5 });
        expect(paint.rectangles).toContainEqual(barLineAt(x));
    });
}

function seedProject(): void {
    transportStore.set({ ...defaultTransportState, isPlaying: false });
    timeSignatureMapStore.set({ changes: [{ id: 'original-meter', beat: 0, numerator: 4, denominator: 4 }] });
    const clip = ClipDummy.create({
        id: 'bar-three',
        type: 'midi',
        audioBufferId: undefined,
        startBeat: 8,
        endBeat: 12,
    });
    trackStore.set({
        tracks: [TrackDummy.create({ kind: 'midi', clips: [clip] })],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true });
    flushAutomergeStorageWrites();
}

describe('the mounted ruler follows committed meter-map history', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('mounted ruler meter-map integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        sessionStorage.removeItem('sourdaw-undo-session');
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        paints.length = 0;
        canvasWidth = 600;
        vi.stubGlobal('devicePixelRatio', 1);
        recordCanvas();
        seedProject();
    });

    afterEach(() => {
        cleanup();
        flushAutomergeStorageWrites();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        stopProjectionBridge();
        configureAutomergeStoragePort(null);
        sessionStorage.removeItem('sourdaw-undo-session');
        removeCrdtDoc('root');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('paints a freshly published fractional seam before the outgoing next tick leaves the viewport', async () => {
        canvasWidth = 136;
        timelineViewStore.set({ scrollX: 320, scrollY: 0, pixelsPerBeat: 80, autoScrollEnabled: true });
        mountRuler();
        await expectFreshBar(0, 2, 4);
        const cursor = paints.length;

        act(() => {
            timeSignatureMapStore.set({
                changes: [
                    { id: 'original-meter', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'fractional', beat: 5.5, numerator: 3, denominator: 4 },
                ],
            });
        });

        await expectFreshBar(cursor, 2, 5.5);
        expect(paints.at(-1)?.rectangles).toContainEqual(barLineAt(120));
        act(() => {
            const project = owners();
            expect(project.raw.timeSignatureMap).toEqual(project.projected.timeSignatureMap);
        });
    });

    it('paints bar 3 at beat 10 after Insert 2 at 4 and repaints the same ruler through real Undo/Redo', async () => {
        mountRuler();
        await expectFreshBar(0, 3, 8);
        const original = owners();
        expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
        const insertCursor = paints.length;
        await act(async () => {
            await executeAppAction({ type: 'insertTime', payload: { atBeat: 4, durationBeats: 2 } });
        });
        const inserted = owners();
        expect(inserted.raw.tracks.tracks[0]?.clips[0]?.startBeat).toBe(10);
        expect(inserted.projected.tracks?.tracks[0]?.clips[0]?.startBeat).toBe(10);
        expect(inserted.raw.timeSignatureMap).toEqual(inserted.projected.timeSignatureMap);
        expect(inserted.raw.timeSignatureMap.changes).toEqual([
            { id: 'original-meter', beat: 0, numerator: 4, denominator: 4 },
            { id: expect.any(String), beat: 6, numerator: 4, denominator: 4 },
        ]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await expectFreshBar(insertCursor, 3, 10);
        expect(paints.at(-1)?.labels).not.toContainEqual({ text: '3', x: 101, y: 17.5 });

        const undoCursor = paints.length;
        await act(async () => {
            await undo();
        });
        expect(owners()).toEqual(original);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        await expectFreshBar(undoCursor, 3, 8);

        const redoCursor = paints.length;
        await act(async () => {
            await redo();
        });
        expect(owners()).toEqual(inserted);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        await expectFreshBar(redoCursor, 3, 10);
    });

    it('adopts a later 3/4 change after a real Insert 2 at 5, preserving both map and clip history', async () => {
        timeSignatureMapStore.set({
            changes: [
                { id: 'original-meter', beat: 0, numerator: 4, denominator: 4 },
                { id: 'later-meter', beat: 7, numerator: 3, denominator: 4 },
            ],
        });
        const original = owners();
        // At 20px a beat every bar here is wide enough to be numbered.
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 20, autoScrollEnabled: true });
        mountRuler();
        const cursor = paints.length;
        await act(async () => {
            await executeAppAction({ type: 'insertTime', payload: { atBeat: 5, durationBeats: 2 } });
        });
        const inserted = owners();
        expect(inserted.raw.timeSignatureMap.changes).toEqual([
            { id: 'original-meter', beat: 0, numerator: 4, denominator: 4 },
            { id: expect.any(String), beat: 6, numerator: 4, denominator: 4 },
            { id: 'later-meter', beat: 9, numerator: 3, denominator: 4 },
        ]);
        expect(inserted.raw.timeSignatureMap).toEqual(inserted.projected.timeSignatureMap);
        expect(inserted.raw.tracks.tracks[0]?.clips[0]?.startBeat).toBe(10);
        expect(inserted.projected.tracks?.tracks[0]?.clips[0]?.startBeat).toBe(10);
        await expectFreshBar(cursor, 3, 12);
        // The bar the insert opens: its number, and a full-height line at each end of the inserted span.
        expect(paints.at(-1)?.labels).toContainEqual({ text: '2', x: 85, y: 17.5 });
        expect(paints.at(-1)?.rectangles).toContainEqual(barLineAt(80));
        expect(paints.at(-1)?.rectangles).toContainEqual(barLineAt(120));
        const undoCursor = paints.length;
        await act(async () => {
            await undo();
        });
        expect(owners()).toEqual(original);
        await expectFreshBar(undoCursor, 3, 10);
        const redoCursor = paints.length;
        await act(async () => {
            await redo();
        });
        expect(owners()).toEqual(inserted);
        await expectFreshBar(redoCursor, 3, 12);
    });

    it.each([
        { numerator: 6, thirdBar: 6 },
        { numerator: 7, thirdBar: 7 },
    ])(
        'paints authored $numerator/8 while stopped with the transport default still 4/4',
        async ({ numerator, thirdBar }) => {
            mountRuler();
            const beforeTransport = transportStore.value;
            const beforeView = timelineViewStore.value;
            const beforeTracks = trackStore.value;
            const cursor = paints.length;
            act(() => {
                timeSignatureMapStore.set({ changes: [{ id: 'eighths', beat: 0, numerator, denominator: 8 }] });
            });
            await expectFreshBar(cursor, 3, thirdBar);
            expect(transportStore.value).toBe(beforeTransport);
            expect(timelineViewStore.value).toBe(beforeView);
            expect(trackStore.value).toBe(beforeTracks);
            expect(transportStore.value?.timeSignatureDenominator).toBe(4);
        }
    );

    it('paints an empty map using the real non-quarter default meter', async () => {
        transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 6, timeSignatureDenominator: 8 });
        timeSignatureMapStore.set({ changes: [] });
        mountRuler();
        await expectFreshBar(0, 3, 6);
    });

    it('preserves compact density, scrolled coordinates, DPR and backing-store cache reuse', async () => {
        canvasWidth = 180;
        vi.stubGlobal('devicePixelRatio', 2);
        timeSignatureMapStore.set({ changes: [] });
        timelineViewStore.set({ scrollX: 8, scrollY: 0, pixelsPerBeat: 2, autoScrollEnabled: true });
        const canvas = mountRuler();
        const context = canvas.getContext('2d')!;
        expect(canvas.height).toBe(44);
        expect(context.setTransform).toHaveBeenCalledTimes(1);
        // 8px bars, so every eighth is numbered: bar 9 starts at beat 32, 56px into the view.
        expect(paints.at(-1)?.labels).toContainEqual({ text: '9', x: 61, y: 17.5 });
        expect(paints.at(-1)?.labels.some(({ text }) => text.startsWith('Drag'))).toBe(false);
        // Nothing but full-height bar lines is ruled: no beat ticks.
        expect(paints.at(-1)?.rectangles.filter(({ width, height }) => width !== 1 || height !== 22)).toEqual([]);
        const cursor = paints.length;
        act(() => {
            timelineViewStore.set({ scrollX: 640, scrollY: 0, pixelsPerBeat: 80, autoScrollEnabled: true });
        });
        await expectFreshBar(cursor, 3, 8);
        expect(context.setTransform).toHaveBeenCalledTimes(1);
    });

    it('draws left-clipped bar lines in CSS coordinates and no hint text', async () => {
        timelineViewStore.set({ scrollX: 77, scrollY: 0, pixelsPerBeat: 14, autoScrollEnabled: true });
        timeSignatureMapStore.set({
            changes: [
                { id: 'original-meter', beat: 0, numerator: 4, denominator: 4 },
                { id: 'carry', beat: 6, numerator: 4, denominator: 4 },
            ],
        });
        mountRuler();
        await expectFreshBar(0, 3, 10);
        expect(paints.at(-1)?.rectangles).toContainEqual(barLineAt(-21));
        expect(paints.at(-1)?.rectangles).toContainEqual(barLineAt(7));
        expect(paints.at(-1)?.labels.some(({ text }) => text.startsWith('Drag'))).toBe(false);
    });
});

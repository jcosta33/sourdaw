import { change, clone, from, getHeads, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';

import { kneadStore, type KneadClipState, type KneadStoreState, type PitchContour } from '../kneadStore';

type RootDocument = Record<string, unknown> & { knead?: unknown };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function clipState(clipId: string, retuneSpeedMs = 45): KneadClipState {
    return {
        clipId,
        blobs: [],
        retuneSpeedMs,
        toleranceCents: 35,
        toleranceTimeMs: 20,
        humanizePercent: 12,
        formantPreserve: true,
    };
}

function contourState(frequency = 440): PitchContour {
    return {
        points: [{ time_ms: 10, frequency_hz: frequency, confidence: 0.8, voiced: true }],
        sample_rate: 48000,
        hop_size: 256,
    };
}

function createDocumentPort(initial: RootDocument) {
    let doc: Doc<RootDocument> = from<RootDocument>(initial);
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => getHeads(doc),
        getSemanticMessage: () => undefined,
        hasDoc: (docId: string) => docId === 'root',
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
        },
    };
    return {
        port,
        document: () => doc,
        applyPeerChange: (changeFn: (draft: RootDocument) => void): void => {
            const peer = change(clone(doc), (draft) => changeFn(draft));
            doc = merge(clone(doc), peer);
        },
        readSlot: (): { clips: Record<string, KneadClipState>; contours: Record<string, PitchContour> } =>
            structuredClone(
                doc.knead as { clips: Record<string, KneadClipState>; contours: Record<string, PitchContour> }
            ),
    };
}

function kneadSlot(state: KneadStoreState): Record<string, unknown> {
    return {
        activeClipId: state.activeClipId,
        clips: structuredClone(state.clips),
        contours: structuredClone(state.contours),
    };
}

function readKnead(): KneadStoreState {
    const state = kneadStore.value;
    if (!state) {
        throw new Error('Expected the knead store to hold a value');
    }
    return state;
}

function baselineState(): KneadStoreState {
    return {
        activeClipId: 'clip-a',
        clips: { 'clip-a': clipState('clip-a'), 'clip-b': clipState('clip-b') },
        contours: { 'clip-a': contourState(), 'clip-b': contourState() },
        isAnalyzing: false,
        analysisProgress: 0,
    };
}

beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    configureAutomergeStoragePort(null);
});

afterEach(() => {
    vi.unstubAllGlobals();
    flushAutomergeStorageWrites();
    resetAutomergeStorageProjections('root');
    configureAutomergeStoragePort(null);
});

describe('kneadStore pending rebase over a peer change', () => {
    it('keeps a pending clip added locally while a peer adds another clip', () => {
        const document = createDocumentPort({ knead: kneadSlot(baselineState()) });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        kneadStore.hydrate();

        const state = readKnead();
        kneadStore.set({ ...state, clips: { ...state.clips, local: clipState('local') } });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        document.applyPeerChange((draft) => {
            const slot = draft.knead as { clips: Record<string, KneadClipState> };
            slot.clips.peer = clipState('peer');
        });
        kneadStore.hydrate({ keepLocalRuntimeState: true });

        expect(Object.keys(readKnead().clips).sort()).toEqual(['clip-a', 'clip-b', 'local', 'peer']);

        flushAutomergeStorageWrites();
        expect(Object.keys(document.readSlot().clips).sort()).toEqual(['clip-a', 'clip-b', 'local', 'peer']);
    });

    it('keeps a pending contour added locally while a peer changes another contour', () => {
        const document = createDocumentPort({ knead: kneadSlot(baselineState()) });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        kneadStore.hydrate();

        const state = readKnead();
        kneadStore.set({
            ...state,
            contours: { ...state.contours, local: contourState(220) },
        });

        document.applyPeerChange((draft) => {
            const slot = draft.knead as { contours: Record<string, PitchContour> };
            const peerContour = slot.contours['clip-b'];
            if (!peerContour) {
                throw new Error('Expected clip-b contour');
            }
            peerContour.sample_rate = 44100;
        });
        kneadStore.hydrate({ keepLocalRuntimeState: true });

        expect(Object.keys(readKnead().contours).sort()).toEqual(['clip-a', 'clip-b', 'local']);
        expect(readKnead().contours['clip-b']?.sample_rate).toBe(44100);

        flushAutomergeStorageWrites();
        expect(Object.keys(document.readSlot().contours).sort()).toEqual(['clip-a', 'clip-b', 'local']);
        expect(document.readSlot().contours['clip-b']?.sample_rate).toBe(44100);
    });
});

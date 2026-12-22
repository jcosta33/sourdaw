import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { defaultKneadState, kneadStore, type NoteBlob } from '#/modules/Knead/stores';
import { kneadClipOperations } from '#/modules/Knead/useCases';

import { useKneadEditorAnalysis } from '../useKneadEditorAnalysis';

type AnalysisRun = {
    onStart: () => void;
    onProgress: (progress: number) => void;
    finish: () => void;
};

const engine = vi.hoisted(() => ({ runs: [] as AnalysisRun[] }));

const contour = {
    points: [],
    sample_rate: 48_000,
    hop_size: 256,
    algorithm: 'test',
};

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    analyzePitchForClip: ({ onStart, onProgress }: Pick<AnalysisRun, 'onStart' | 'onProgress'>) =>
        new Promise((resolve) => {
            engine.runs.push({ onStart, onProgress, finish: () => resolve({ status: 'analyzed', contour }) });
        }),
}));

const fakeDoc: Record<string, unknown> = {};

const clipOperations = {
    updateAudio: () => true,
    updateState: () => true,
    findWriteRefusal: () => null,
    captureRootIdentity: () => 'test-root',
};

const editedNote: NoteBlob = {
    id: 'note-1',
    startTime: 0,
    endTime: 0.5,
    pitchCenterCents: 6100,
    originalPitchCenterCents: 6000,
    pitchCurveCents: [],
    voicedConfidence: 1,
    driftPercent: 0,
    vibratoDepthPercent: 0,
    vibratoRateHz: 0,
    formantShiftCents: 0,
    gainDb: 0,
    muted: false,
};

function seedClip(blobs: NoteBlob[], contours: Record<string, typeof contour>): void {
    kneadStore.set({
        ...defaultKneadState,
        contours,
        clips: {
            'clip-1': {
                clipId: 'clip-1',
                blobs,
                retuneSpeedMs: 25,
                toleranceCents: 25,
                toleranceTimeMs: 30,
                humanizePercent: 40,
                formantPreserve: true,
            },
        },
    });
}

function renderAnalysis(initialSource: string) {
    return renderHook(
        ({ audioBufferId }: { audioBufferId: string }) => {
            const state = useStore(kneadStore, defaultKneadState);
            useKneadEditorAnalysis({
                hasKnead: true,
                kneadState: state.clips['clip-1'],
                contour: state.contours['clip-1'],
                clipId: 'clip-1',
                audioBufferId,
                fileId: undefined,
            });
        },
        { initialProps: { audioBufferId: initialSource } }
    );
}

function run(index: number): AnalysisRun {
    const started = engine.runs[index];
    if (!started) {
        throw new Error(`expected analysis run ${index + 1} to have started`);
    }
    return started;
}

describe('useKneadEditorAnalysis', () => {
    beforeEach(() => {
        configureAutomergeStoragePort({
            getDoc: () => fakeDoc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(fakeDoc);
            },
        });
        kneadClipOperations.configure(clipOperations);
        engine.runs.length = 0;
    });

    afterEach(() => {
        configureAutomergeStoragePort(null);
    });

    it('starts one analysis for a cleared clip and lands its contour', async () => {
        seedClip([], {});
        renderAnalysis('buffer-1');

        // The document write lands a frame later and hands the store new objects.
        act(() => {
            run(0).onStart();
            flushAutomergeStorageWrites();
        });
        act(() => {
            run(0).onProgress(0.5);
            flushAutomergeStorageWrites();
        });

        expect(engine.runs).toHaveLength(1);
        await act(async () => {
            run(0).finish();
            await Promise.resolve();
        });
        expect(kneadStore.value?.contours['clip-1']).toEqual(contour);
        expect(engine.runs).toHaveLength(1);
    });

    it('starts a second analysis when the audio source changes during a run', () => {
        seedClip([], {});
        const hook = renderAnalysis('buffer-1');
        act(() => run(0).onStart());

        hook.rerender({ audioBufferId: 'buffer-2' });

        expect(engine.runs).toHaveLength(2);
    });

    it('starts no analysis for an edited clip that has its contour', () => {
        seedClip([editedNote], { 'clip-1': contour });

        renderAnalysis('buffer-1');

        expect(engine.runs).toHaveLength(0);
    });
});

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
    finishNoBuffer: () => void;
    fail: (error: Error) => void;
};

const engine = vi.hoisted(() => ({ runs: [] as AnalysisRun[] }));

const contour = {
    points: [],
    sample_rate: 48_000,
    hop_size: 256,
    algorithm: 'test',
};

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    analyzePitchForClip: ({ onStart, onProgress }: Pick<AnalysisRun, 'onStart' | 'onProgress'>) =>
        new Promise((resolve, reject) => {
            engine.runs.push({
                onStart,
                onProgress,
                finish: () => resolve({ status: 'analyzed', contour }),
                finishNoBuffer: () => resolve({ status: 'no-buffer' }),
                fail: (error) => reject(error),
            });
        }),
}));

const fakeDoc: Record<string, unknown> = {};

let currentRootIdentity = 'test-root';

const clipOperations = {
    updateAudio: () => true,
    updateState: () => true,
    captureRootIdentity: () => currentRootIdentity,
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

function renderAnalysis(initialSource: string | undefined) {
    return renderHook(
        ({ audioBufferId }: { audioBufferId: string | undefined }) => {
            const state = useStore(kneadStore, defaultKneadState);
            return useKneadEditorAnalysis({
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
        currentRootIdentity = 'test-root';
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

    it('reports failed status without looping and retries on demand', async () => {
        seedClip([], {});
        const hook = renderAnalysis('buffer-1');

        expect(hook.result.current.analysisStatus).toBe('running');

        await act(async () => {
            run(0).fail(new Error('decode failed'));
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(hook.result.current.analysisStatus).toBe('failed');
        expect(engine.runs).toHaveLength(1);

        act(() => {
            hook.result.current.retryAnalysis();
        });

        expect(engine.runs).toHaveLength(2);
        expect(hook.result.current.analysisStatus).toBe('running');

        await act(async () => {
            run(1).finish();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(kneadStore.value?.contours['clip-1']).toEqual(contour);
        expect(hook.result.current.analysisStatus).toBe('idle');
    });

    it('reports no-buffer status without looping and allows manual retry', async () => {
        seedClip([], {});
        const hook = renderAnalysis(undefined);

        await act(async () => {
            run(0).finishNoBuffer();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(hook.result.current.analysisStatus).toBe('no-buffer');
        expect(engine.runs).toHaveLength(1);

        act(() => {
            hook.result.current.retryAnalysis();
        });

        expect(engine.runs).toHaveLength(2);
        expect(hook.result.current.analysisStatus).toBe('running');
    });

    it('reports failed when an analyzed result is dropped before reaching the store', async () => {
        currentRootIdentity = 'root-1';
        seedClip([], {});
        const hook = renderAnalysis('buffer-1');

        currentRootIdentity = 'root-2';
        await act(async () => {
            run(0).finish();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(kneadStore.value?.contours['clip-1']).toBeUndefined();
        expect(hook.result.current.analysisStatus).toBe('failed');
    });

    it('automatically retries when audio arrives after an earlier failure', async () => {
        seedClip([], {});
        const hook = renderAnalysis(undefined);

        await act(async () => {
            run(0).finishNoBuffer();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(hook.result.current.analysisStatus).toBe('no-buffer');
        expect(engine.runs).toHaveLength(1);

        hook.rerender({ audioBufferId: 'buffer-arrived' });

        expect(engine.runs).toHaveLength(2);
        expect(hook.result.current.analysisStatus).toBe('running');

        await act(async () => {
            run(1).finish();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(kneadStore.value?.contours['clip-1']).toEqual(contour);
        expect(hook.result.current.analysisStatus).toBe('idle');
    });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { crumbsRecordingOwners, type CrumbsRecordingOwner } from '../../stores/crumbsRecordingStore';
import { crumbsStore, ensureInstance, setActiveSample, setLoading, setTune } from '../../stores/crumbsStore';
import { configureCrumbsSampleProjectAccess } from '../configureCrumbsSampleProjectAccess';
import { loadSampleFromPath } from '../loadSample';
import { detectAndApplyLoopPoints } from '../smartLoopPoints';

import type { SampleMeta } from '../../models/CrumbsTypes';

const result = { start_frame: 100, end_frame: 5000, crossfade_length: 64, quality: 0.9 };
const sample: SampleMeta = {
    sampleId: 9,
    sampleRate: 48000,
    channels: 1,
    frameCount: 10000,
    durationSecs: 10000 / 48000,
    detectedRoot: 60,
    detectedBpm: null,
    category: 'tonal',
    filePath: '/a.wav',
    fileName: 'a.wav',
};

function recordingOwner(): CrumbsRecordingOwner {
    return {
        active: true,
        latest: {
            instance_id: 'inst1',
            instance_incarnation: '1',
            take_id: '0',
            revision: '0',
            phase: 'idle',
            first_input: null,
            failure: null,
        },
        buffered: null,
        request: null,
        setup: Promise.resolve(),
        reconciling: null,
        unlisten: null,
    };
}

describe('smart loop native response', () => {
    const invoke = vi.fn();
    let owner: number | null;
    let dispose: () => void;
    beforeEach(() => {
        vi.useFakeTimers();
        crumbsStore.set({});
        ensureInstance('inst1');
        setActiveSample('inst1', sample);
        crumbsRecordingOwners.set('inst1', recordingOwner());
        owner = 1;
        dispose = configureCrumbsSampleProjectAccess(() => owner);
        invoke.mockReset();
        invoke.mockImplementation((command: string) =>
            Promise.resolve(command === 'detect_smart_loop_points' ? result : undefined)
        );
        (window as unknown as Record<string, unknown>).sourdaw = { invoke };
    });
    afterEach(() => {
        crumbsRecordingOwners.delete('inst1');
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
        dispose();
        crumbsStore.set({});
        delete (window as unknown as Record<string, unknown>).sourdaw;
    });
    it('applies the native wire response through the real bridge', async () => {
        await detectAndApplyLoopPoints('inst1');
        vi.runAllTimers();
        expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'forward', loopStart: 100, loopEnd: 5000 });
        expect(invoke.mock.calls).toEqual([
            ['detect_smart_loop_points', ['inst1', 9]],
            ['set_crumbs_param', ['inst1', 'loopMode', 1]],
            ['set_crumbs_param', ['inst1', 'loopStart', 100]],
            ['set_crumbs_param', ['inst1', 'loopEnd', 5000]],
            ['set_crumbs_param', ['inst1', 'loopCrossfade', 64]],
        ]);
    });
    it('accepts a loop beginning at frame zero', async () => {
        invoke.mockResolvedValueOnce({ ...result, start_frame: 0 });
        await detectAndApplyLoopPoints('inst1');
        vi.runAllTimers();
        expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'forward', loopStart: 0, loopEnd: 5000 });
        expect(invoke).toHaveBeenCalledWith('set_crumbs_param', ['inst1', 'loopCrossfade', 64]);
        expect(invoke).toHaveBeenCalledTimes(5);
    });
    it.each(['sample', 'owner', 'registration', 'loading'] as const)(
        'rejects a delayed response after %s changes',
        async (change) => {
            const deferred = Promise.withResolvers<typeof result>();
            invoke.mockReturnValueOnce(deferred.promise);
            const pending = detectAndApplyLoopPoints('inst1');
            switch (change) {
                case 'sample':
                    setActiveSample('inst1', { ...sample, filePath: '/b.wav' });
                    break;
                case 'owner':
                    owner = 2;
                    break;
                case 'registration':
                    dispose();
                    dispose = configureCrumbsSampleProjectAccess(() => 1);
                    break;
                case 'loading':
                    setLoading('inst1', true);
                    break;
            }
            deferred.resolve(result);
            await pending;
            vi.runAllTimers();
            expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'off', loopStart: 0, loopEnd: 1 });
            expect(invoke).toHaveBeenCalledTimes(1);
        }
    );
    it('rejects detection after an intervening sample load fails', async () => {
        const detection = Promise.withResolvers<typeof result>();
        const load = Promise.withResolvers<never>();
        invoke.mockReturnValueOnce(detection.promise).mockReturnValueOnce(load.promise);
        const pending = detectAndApplyLoopPoints('inst1');
        const activeSample = crumbsStore.value?.inst1?.activeSample;
        const loading = loadSampleFromPath('inst1', '/bad.wav');
        expect(crumbsStore.value?.inst1?.isLoading).toBe(true);

        load.reject(new Error('decode failed'));
        await expect(loading).rejects.toThrow('decode failed');
        expect(crumbsStore.value?.inst1?.isLoading).toBe(false);
        expect(crumbsStore.value?.inst1?.activeSample).toBe(activeSample);

        detection.resolve(result);
        await pending;
        vi.runAllTimers();
        expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'off', loopStart: 0, loopEnd: 1 });
        expect(invoke.mock.calls.map(([command]) => command)).toEqual(['detect_smart_loop_points', 'load_sample']);
    });

    it('accepts a delayed response after an unrelated knob change', async () => {
        const deferred = Promise.withResolvers<typeof result>();
        invoke.mockReturnValueOnce(deferred.promise);
        const pending = detectAndApplyLoopPoints('inst1');
        setTune('inst1', 7);
        deferred.resolve(result);
        await pending;
        vi.runAllTimers();
        expect(crumbsStore.value?.inst1).toMatchObject({ tune: 7, loopStart: 100, loopEnd: 5000 });
        expect(invoke).toHaveBeenCalledTimes(5);
    });
    it.each([null, { ...result, end_frame: 'bad' }, { ...result, start_frame: 6000 }, { ...result, quality: NaN }])(
        'leaves state and engine untouched for an empty or invalid response',
        async (reply) => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            invoke.mockResolvedValueOnce(reply);
            await detectAndApplyLoopPoints('inst1');
            vi.runAllTimers();
            expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'off', loopStart: 0, loopEnd: 1 });
            expect(invoke).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledTimes(reply === null ? 0 : 1);
        }
    );
    it('does not apply bounds beyond the active sample', async () => {
        invoke.mockResolvedValueOnce({ ...result, end_frame: 10001 });
        await detectAndApplyLoopPoints('inst1');
        vi.runAllTimers();
        expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'off', loopStart: 0, loopEnd: 1 });
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('rejects a crossfade longer than the sample', async () => {
        invoke.mockResolvedValueOnce({ ...result, crossfade_length: 10001 });
        await detectAndApplyLoopPoints('inst1');
        vi.runAllTimers();
        expect(crumbsStore.value?.inst1).toMatchObject({ loopMode: 'off', loopStart: 0, loopEnd: 1 });
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('does not dispatch while a sample load is pending', async () => {
        setLoading('inst1', true);
        await detectAndApplyLoopPoints('inst1');
        vi.runAllTimers();
        expect(invoke).not.toHaveBeenCalled();
    });
});

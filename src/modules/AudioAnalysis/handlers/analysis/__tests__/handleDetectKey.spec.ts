import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleDetectKey } from '../handleDetectKey';

type TestTrackState = {
    tracks: Array<{ clips: Array<{ id: string; audioBufferId?: string }> }>;
};

const mocks = vi.hoisted(() => {
    const trackStore: { value: TestTrackState } = { value: { tracks: [] } };
    return {
        detectKey: vi.fn(),
        project: vi.fn(() => 'initial'),
        trackStore,
        notifyUser: vi.fn(),
    };
});

vi.mock('#/modules/CrdtDocument/useCases', () => ({ captureProjectIdentity: mocks.project }));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: mocks.trackStore,
}));

vi.mock('../../../useCases/detectKeyAsync', () => ({
    detectKeyAsync: mocks.detectKey,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

describe('handleDetectKey', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.trackStore.value = { tracks: [] };
    });

    it('should bail out if the clip cannot be found', async () => {
        mocks.trackStore.value = { tracks: [] };

        await handleDetectKey.execute({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(mocks.detectKey).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('should bail out if the clip has no audioBufferId', async () => {
        mocks.trackStore.value = {
            tracks: [{ clips: [{ id: 'c1' }] }],
        };

        await handleDetectKey.execute({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(mocks.detectKey).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('should detect key and notify the user', async () => {
        mocks.trackStore.value = {
            tracks: [{ clips: [{ id: 'c1', audioBufferId: 'buf1' }] }],
        };
        mocks.detectKey.mockReturnValue({ detected: true, key: 'C', mode: 'major', confidence: 0.856 });

        await handleDetectKey.execute({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(mocks.detectKey).toHaveBeenCalledWith('buf1', expect.any(AbortSignal));
        expect(mocks.notifyUser).toHaveBeenCalledWith('Detected key: C major (86% confidence)');
    });

    it('should surface the runner-up when the detector reports a close call', async () => {
        mocks.trackStore.value = {
            tracks: [{ clips: [{ id: 'c1', audioBufferId: 'buf1' }] }],
        };
        mocks.detectKey.mockReturnValue({
            detected: true,
            key: 'A',
            mode: 'minor',
            confidence: 0.788,
            alternative: { key: 'C', mode: 'major' },
        });

        await handleDetectKey.execute({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Detected key: A minor (79% confidence), close call with C major'
        );
    });

    it('should state that there is no key rather than name one when the material is atonal', async () => {
        mocks.trackStore.value = {
            tracks: [{ clips: [{ id: 'c1', audioBufferId: 'buf1' }] }],
        };
        mocks.detectKey.mockReturnValue({ detected: false });

        await handleDetectKey.execute({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(mocks.notifyUser).toHaveBeenCalledWith('No key detected: the audio is atonal or broadband');
    });

    it('should notify the user if key cannot be detected', async () => {
        mocks.trackStore.value = {
            tracks: [{ clips: [{ id: 'c1', audioBufferId: 'buf1' }] }],
        };
        mocks.detectKey.mockReturnValue(null);

        await handleDetectKey.execute({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(mocks.notifyUser).toHaveBeenCalledWith('Could not detect key: no audio to analyse');
    });

    it('should provide a description', () => {
        const description = handleDetectKey.describe({ type: 'detectKey', payload: { clipId: 'c1' } });

        expect(description.label).toBe('Detect key from audio');
    });

    it('should not be undoable', () => {
        expect(handleDetectKey.undoable).toBe(false);
    });
});

describe('asynchronous Detect Key', () => {
    const action = { type: 'detectKey', payload: { clipId: 'c1' } } as const;
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.project.mockReturnValue('initial');
        mocks.trackStore.value = { tracks: [{ clips: [{ id: 'c1', audioBufferId: 'buf1' }] }] };
    });
    it.each(['delete', 'replace audio', 'replace project'])('discards an old result after %s', async (change) => {
        const pending = Promise.withResolvers<null>();
        mocks.detectKey.mockReturnValueOnce(pending.promise);
        const run = handleDetectKey.execute(action);
        if (change === 'delete') {
            mocks.trackStore.value = { tracks: [] };
        }
        if (change === 'replace audio') {
            mocks.trackStore.value = { tracks: [{ clips: [{ id: 'c1', audioBufferId: 'buf2' }] }] };
        }
        if (change === 'replace project') {
            mocks.project.mockReturnValue('next');
        }
        pending.resolve(null);
        await run;
        expect(mocks.detectKey).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
    it('aborts the previous request and only publishes the newer result', async () => {
        const pending = Promise.withResolvers<null>();
        mocks.detectKey.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ detected: false });
        const run = handleDetectKey.execute(action);
        await handleDetectKey.execute(action);
        pending.resolve(null);
        await run;
        expect(mocks.detectKey).toHaveBeenNthCalledWith(1, 'buf1', expect.objectContaining({ aborted: true }));
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith('No key detected: the audio is atonal or broadband');
    });
    it('reports a worker failure separately from silence', async () => {
        mocks.detectKey.mockRejectedValueOnce(new Error('worker unavailable'));
        await handleDetectKey.execute(action);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringMatching(/analyse/), 'error');
    });
});

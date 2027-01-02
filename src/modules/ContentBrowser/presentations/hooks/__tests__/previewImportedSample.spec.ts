import { beforeEach, describe, expect, it, vi } from 'vitest';

import { previewImportedSample } from '../previewImportedSample';

const mocks = vi.hoisted(() => ({ read: vi.fn(), decode: vi.fn(), notify: vi.fn() }));
vi.mock('#/modules/SampleLibrary/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/SampleLibrary/useCases')>()),
    importedSampleLibrary: () => ({ read: mocks.read }),
}));
vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    decodeAudioFileBuffer: mocks.decode,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

beforeEach(() => vi.resetAllMocks());

function createPreview() {
    const request = {
        isCurrent: () => true,
        play: vi.fn(),
        playFile: vi.fn(),
        stop: vi.fn(),
        signal: new AbortController().signal,
    };
    return { request, preview: { library: { begin: () => request } } };
}

describe('imported preview', () => {
    it('does not start an original whose intent is superseded during decode', async () => {
        let finish!: (buffer: { duration: number }) => void;
        const decoding = new Promise<{ duration: number }>((resolve) => {
            finish = resolve;
        });
        mocks.read.mockResolvedValue(new File(['source'], 'kick.wav'));
        mocks.decode.mockReturnValue(decoding);
        const { request, preview } = createPreview();
        let current = true;
        request.isCurrent = vi.fn(() => current);
        previewImportedSample('imported:123', 'kick', preview);
        await vi.waitFor(() => expect(mocks.decode).toHaveBeenCalledOnce());
        current = false;
        finish({ duration: 1 });
        await vi.waitFor(() => expect(request.isCurrent).toHaveBeenCalledTimes(2));
        expect(request.play).not.toHaveBeenCalled();
    });
    it('plays the stored source through the admitted intent', async () => {
        const file = new File(['source'], 'kick.wav');
        const buffer = { duration: 1 };
        mocks.read.mockResolvedValue(file);
        mocks.decode.mockResolvedValue(buffer);
        const { request, preview } = createPreview();

        expect(previewImportedSample('imported:123', 'kick', preview)).toBe(true);
        await vi.waitFor(() => expect(request.play).toHaveBeenCalledWith('imported:123', buffer));
        expect(mocks.read).toHaveBeenCalledWith('imported:123');
        expect(request.playFile).not.toHaveBeenCalled();
    });

    it('reports a missing source without playing a fallback', async () => {
        mocks.read.mockResolvedValue(null);
        const { request, preview } = createPreview();

        previewImportedSample('imported:123', 'kick', preview);
        await vi.waitFor(() =>
            expect(mocks.notify).toHaveBeenCalledWith('Could not find "kick" in your imported library.', 'error')
        );
        expect(request.play).not.toHaveBeenCalled();
        expect(request.playFile).not.toHaveBeenCalled();
    });
});

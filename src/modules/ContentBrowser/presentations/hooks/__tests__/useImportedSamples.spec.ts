import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useImportedSamples } from '../useImportedSamples';

const mocks = vi.hoisted(() => ({
    list: vi.fn(),
    importFile: vi.fn(),
    remove: vi.fn(),
    decode: vi.fn(),
    confirm: vi.fn(),
    notify: vi.fn(),
}));
vi.mock('#/modules/SampleLibrary/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/SampleLibrary/useCases')>()),
    importedSampleLibrary: () => ({ list: mocks.list, import: mocks.importFile, remove: mocks.remove }),
}));
vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    decodeAudioFileBuffer: mocks.decode,
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirm }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notify }));

const row = { id: 'imported:123', filename: 'kick.wav', durationSeconds: 1.25 };
beforeEach(() => {
    vi.resetAllMocks();
    mocks.list.mockResolvedValue({ rows: [row], unreadableCount: 0 });
    mocks.confirm.mockResolvedValue(true);
});

describe('imported library binding', () => {
    it('keeps healthy entries removable when other entries are unreadable', async () => {
        mocks.list.mockResolvedValue({ rows: [row], unreadableCount: 1 });
        mocks.remove.mockResolvedValue(undefined);
        const { result } = renderHook(() => useImportedSamples());
        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(result.current.unreadableCount).toBe(1);
        const sample = result.current.samples[0];
        if (!sample) {
            throw new Error('Expected healthy sample');
        }
        await act(async () => {
            await result.current.remove(sample);
        });
        expect(result.current.samples).toEqual([]);
        expect(mocks.remove).toHaveBeenCalledWith(row.id);
    });
    it('restores the durable row and hides it only after deletion commits', async () => {
        let finish!: () => void;
        mocks.remove.mockReturnValue(
            new Promise<void>((resolve) => {
                finish = resolve;
            })
        );
        const { result } = renderHook(() => useImportedSamples());
        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(result.current.samples).toEqual([
            expect.objectContaining({ id: row.id, name: 'kick', duration: '0:01' }),
        ]);
        const sample = result.current.samples[0];
        if (!sample) {
            throw new Error('Expected restored sample');
        }
        let removal!: Promise<void>;
        act(() => {
            removal = result.current.remove(sample);
        });
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(row.id));
        expect(result.current.samples).toHaveLength(1);
        await act(async () => {
            finish();
            await removal;
        });
        expect(result.current.samples).toEqual([]);
    });

    it('reports a failed restore rather than an empty successful library', async () => {
        mocks.list.mockRejectedValue(new Error('unavailable'));
        const { result } = renderHook(() => useImportedSamples());
        await waitFor(() => expect(result.current.status).toBe('failed'));
        expect(result.current.samples).toEqual([]);
        await act(async () => {
            await result.current.importFiles([new File(['audio'], 'new.wav', { type: 'audio/wav' })]);
        });
        expect(mocks.notify).toHaveBeenCalledWith(
            'Imported samples could not be read. Reload before importing.',
            'error'
        );
        expect(mocks.decode).not.toHaveBeenCalled();
    });

    it('does not show a new row when storage refuses the import', async () => {
        mocks.decode.mockResolvedValue({ duration: 1.25 });
        mocks.importFile.mockRejectedValue(new Error('quota'));
        const { result } = renderHook(() => useImportedSamples());
        await waitFor(() => expect(result.current.status).toBe('ready'));
        const file = new File(['audio'], 'new.wav', { type: 'audio/wav' });
        await act(async () => {
            await result.current.importFiles([file]);
        });
        expect(result.current.samples.map((sample) => sample.id)).toEqual([row.id]);
        expect(mocks.notify).toHaveBeenCalledWith('Could not save "new.wav" to your imported library.', 'error');
    });
});

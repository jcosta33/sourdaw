import { beforeEach, describe, expect, it, vi } from 'vitest';

import { importExternalMediaFile } from '../importExternalMediaFile';

const mocks = vi.hoisted(() => ({
    readExternalFile: vi.fn<(filePath: string) => Promise<File>>(),
    importAudioFile:
        vi.fn<(file: File, options: { shouldContinue: () => boolean }) => Promise<'completed' | 'superseded'>>(),
    importMidiFile:
        vi.fn<(file: File, options: { shouldContinue: () => boolean }) => Promise<'completed' | 'superseded'>>(),
    newProject: vi.fn<() => Promise<boolean>>(),
    isCurrent: vi.fn<() => boolean>(),
    projectInitialized: true,
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
    loggerError: vi.fn<(error: Error) => void>(),
}));

vi.mock('../../repositories/readExternalFile', () => ({
    readExternalFile: mocks.readExternalFile,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    importAudioFile: mocks.importAudioFile,
    importMidiFile: mocks.importMidiFile,
}));

vi.mock('#/modules/Project/stores', () => ({
    projectStore: {
        get value() {
            return { initialized: mocks.projectInitialized };
        },
    },
}));

vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: () => ({ isCurrent: mocks.isCurrent }),
    newProject: mocks.newProject,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        error: mocks.loggerError,
    },
}));

describe('importExternalMediaFile', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectInitialized = true;
        mocks.isCurrent.mockReturnValue(true);
        mocks.newProject.mockResolvedValue(true);
        mocks.importAudioFile.mockResolvedValue('completed');
        mocks.importMidiFile.mockResolvedValue('completed');
    });

    it('imports an external audio file directly into an already-initialized project', async () => {
        const audioFile = new File(['RIFF'], 'drum-loop.wav');
        mocks.readExternalFile.mockResolvedValueOnce(audioFile);

        await expect(importExternalMediaFile('audio', '/audio/drum-loop.wav')).resolves.toBe(true);

        expect(mocks.readExternalFile).toHaveBeenCalledWith('/audio/drum-loop.wav');
        expect(mocks.newProject).not.toHaveBeenCalled();
        expect(mocks.importAudioFile).toHaveBeenCalledWith(audioFile, { shouldContinue: mocks.isCurrent });
        expect(mocks.importMidiFile).not.toHaveBeenCalled();
    });

    it('imports an external MIDI file directly into an already-initialized project', async () => {
        const midiFile = new File(['MThd'], 'chords.MIDI');
        mocks.readExternalFile.mockResolvedValueOnce(midiFile);

        await expect(importExternalMediaFile('midi', '/midi/chords.MIDI')).resolves.toBe(true);

        expect(mocks.readExternalFile).toHaveBeenCalledWith('/midi/chords.MIDI');
        expect(mocks.newProject).not.toHaveBeenCalled();
        expect(mocks.importMidiFile).toHaveBeenCalledWith(midiFile, { shouldContinue: mocks.isCurrent });
        expect(mocks.importAudioFile).not.toHaveBeenCalled();
    });

    it('initializes a new project first when opened onto an uninitialized Launch Screen', async () => {
        mocks.projectInitialized = false;
        const audioFile = new File(['OggS'], 'pad.opus');
        mocks.readExternalFile.mockResolvedValueOnce(audioFile);

        await expect(importExternalMediaFile('audio', '/audio/pad.opus')).resolves.toBe(true);

        expect(mocks.newProject).toHaveBeenCalledTimes(1);
        const newProjectOrder = mocks.newProject.mock.invocationCallOrder[0];
        const importAudioOrder = mocks.importAudioFile.mock.invocationCallOrder[0];
        if (newProjectOrder === undefined || importAudioOrder === undefined) {
            throw new Error('Expected newProject and importAudioFile calls');
        }
        expect(newProjectOrder).toBeLessThan(importAudioOrder);
        expect(mocks.importAudioFile).toHaveBeenCalledWith(audioFile, { shouldContinue: mocks.isCurrent });
    });

    it('returns false without importing when initializing a launch project fails', async () => {
        mocks.projectInitialized = false;
        mocks.newProject.mockResolvedValueOnce(false);
        mocks.readExternalFile.mockResolvedValueOnce(new File(['MThd'], 'lead.mid'));

        await expect(importExternalMediaFile('midi', '/midi/lead.mid')).resolves.toBe(false);

        expect(mocks.importMidiFile).not.toHaveBeenCalled();
    });

    it('rejects mismatched extensions without reading from disk', async () => {
        await expect(importExternalMediaFile('audio', '/notes/readme.txt')).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith('Unsupported audio file format', 'error');

        await expect(importExternalMediaFile('midi', '/audio/kick.wav')).resolves.toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith('Unsupported MIDI file format', 'error');

        expect(mocks.readExternalFile).not.toHaveBeenCalled();
    });

    it('notifies and returns false when reading the granted external media file fails', async () => {
        mocks.readExternalFile.mockRejectedValueOnce(new Error('read denied'));

        await expect(importExternalMediaFile('audio', '/audio/locked.wav')).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read audio file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledTimes(1);
        expect(mocks.newProject).not.toHaveBeenCalled();
        expect(mocks.importAudioFile).not.toHaveBeenCalled();
    });

    it('returns false when importing an external audio file is superseded', async () => {
        mocks.readExternalFile.mockResolvedValueOnce(new File(['RIFF'], 'kick.wav'));
        mocks.importAudioFile.mockResolvedValueOnce('superseded');

        await expect(importExternalMediaFile('audio', '/audio/kick.wav')).resolves.toBe(false);
    });

    it('notifies, logs, and returns false when importing an external audio file throws', async () => {
        mocks.readExternalFile.mockResolvedValueOnce(new File(['RIFF'], 'kick.wav'));
        mocks.importAudioFile.mockRejectedValueOnce(new Error('decode crashed'));

        await expect(importExternalMediaFile('audio', '/audio/kick.wav')).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to import audio file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledTimes(1);
    });
});

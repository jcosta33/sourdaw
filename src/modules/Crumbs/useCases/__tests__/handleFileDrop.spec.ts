import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { beginCrumbsSampleLoad } from '../../stores/sampleLoadGate';

import { configureCrumbsSampleProjectAccess } from '../configureCrumbsSampleProjectAccess';
import { handleCrumbsFileDrop } from '../handleFileDrop';

const mocks = vi.hoisted(() => ({
    isCrumbsNativeAvailable: vi.fn<() => boolean>(),
    getDroppedCrumbsFilePath: vi.fn<(input: { file: File }) => Promise<string | null>>(),
    loadSampleFromPath: vi.fn<typeof import('../loadSample').loadSampleFromPath>(),
    switchCrumbsMode:
        vi.fn<(instanceId: string, mode: import('../../models/CrumbsTypes').CrumbsMode) => Promise<void>>(),
    logger: { warn: vi.fn<() => void>() },
}));

vi.mock('../../repositories/is-crumbs-native-available', () => ({
    isCrumbsNativeAvailable: mocks.isCrumbsNativeAvailable,
}));

vi.mock('../../repositories/get-dropped-crumbs-file-path', () => ({
    getDroppedCrumbsFilePath: mocks.getDroppedCrumbsFilePath,
}));

vi.mock('../loadSample', () => ({
    loadSampleFromPath: mocks.loadSampleFromPath,
}));

vi.mock('../setCrumbsMode', () => ({
    switchCrumbsMode: mocks.switchCrumbsMode,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mocks.logger,
}));

function createDropEvent(file: File): DragEvent {
    const event = new Event('drop') as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
    return event;
}

describe('handleCrumbsFileDrop', () => {
    let disposeAccess: () => void;
    beforeEach(() => {
        vi.clearAllMocks();
        disposeAccess = configureCrumbsSampleProjectAccess(() => 1);
    });
    afterEach(() => disposeAccess());

    it('should not load and should warn when native Crumbs file drops are unavailable', async () => {
        mocks.isCrumbsNativeAvailable.mockReturnValue(false);

        const file = new File([], 'clip.wav', { type: 'audio/wav' });
        const readBytes = vi.spyOn(file, 'arrayBuffer');
        const event = createDropEvent(file);

        await handleCrumbsFileDrop('instance-1', event);

        expect(mocks.getDroppedCrumbsFilePath).not.toHaveBeenCalled();
        expect(mocks.loadSampleFromPath).not.toHaveBeenCalled();
        expect(readBytes).not.toHaveBeenCalled();
        expect(mocks.logger.warn).toHaveBeenCalled();
    });

    it('does not load or promote a staged drop after its project owner changes', async () => {
        let owner = 1;
        const disposeAccess = configureCrumbsSampleProjectAccess(() => owner);
        try {
            const staging = Promise.withResolvers<string | null>();
            mocks.isCrumbsNativeAvailable.mockReturnValue(true);
            mocks.getDroppedCrumbsFilePath.mockReturnValue(staging.promise);
            mocks.loadSampleFromPath.mockResolvedValue(undefined);
            mocks.switchCrumbsMode.mockResolvedValue(undefined);

            const pending = handleCrumbsFileDrop('instance-1', createDropEvent(new File([], 'a.wav')));
            expect(mocks.getDroppedCrumbsFilePath).toHaveBeenCalledOnce();
            owner = 2;
            staging.resolve('/a.wav');
            await pending;

            expect(mocks.loadSampleFromPath).not.toHaveBeenCalled();
            expect(mocks.switchCrumbsMode).not.toHaveBeenCalled();
        } finally {
            disposeAccess();
        }
    });

    it('does not promote a load after its project owner changes', async () => {
        let owner = 1;
        const disposeOwner = configureCrumbsSampleProjectAccess(() => owner);
        try {
            const loading = Promise.withResolvers<Awaited<ReturnType<typeof mocks.loadSampleFromPath>>>();
            const entered = Promise.withResolvers<void>();
            mocks.isCrumbsNativeAvailable.mockReturnValue(true);
            mocks.getDroppedCrumbsFilePath.mockResolvedValue('/a.wav');
            mocks.loadSampleFromPath.mockImplementation(() => {
                entered.resolve();
                return loading.promise;
            });

            const pending = handleCrumbsFileDrop('instance-1', createDropEvent(new File([], 'a.wav')));
            await entered.promise;
            owner = 2;
            loading.resolve(() => 'loop');
            await pending;

            expect(mocks.loadSampleFromPath).toHaveBeenCalledWith('instance-1', '/a.wav');
            expect(mocks.switchCrumbsMode).not.toHaveBeenCalled();
        } finally {
            disposeOwner();
        }
    });

    it('does not report a decode failure after a newer sample load starts', async () => {
        const decode = Promise.withResolvers<Awaited<ReturnType<typeof mocks.loadSampleFromPath>>>();
        const started = Promise.withResolvers<void>();
        mocks.isCrumbsNativeAvailable.mockReturnValue(true);
        mocks.getDroppedCrumbsFilePath.mockResolvedValue('/bad.wav');
        mocks.loadSampleFromPath.mockImplementation((instanceId) => {
            beginCrumbsSampleLoad(instanceId);
            started.resolve();
            return decode.promise;
        });

        const drop = handleCrumbsFileDrop('instance-1', createDropEvent(new File([], 'bad.wav')));
        await started.promise;
        beginCrumbsSampleLoad('instance-1');
        decode.reject(new Error('Invalid WAV header'));

        await expect(drop).resolves.toBeUndefined();
        expect(mocks.switchCrumbsMode).not.toHaveBeenCalled();
    });

    it('should load the desktop path and switch to the suggested mode', async () => {
        mocks.isCrumbsNativeAvailable.mockReturnValue(true);
        mocks.getDroppedCrumbsFilePath.mockResolvedValue('/Users/me/Loops/clip.wav');
        mocks.loadSampleFromPath.mockResolvedValue(() => 'loop');
        mocks.switchCrumbsMode.mockResolvedValue(undefined);

        const file = new File([], 'clip.wav', { type: 'audio/wav' });
        const event = createDropEvent(file);

        await handleCrumbsFileDrop('instance-1', event);

        expect(mocks.getDroppedCrumbsFilePath).toHaveBeenCalledWith({ file });
        expect(mocks.loadSampleFromPath).toHaveBeenCalledWith('instance-1', '/Users/me/Loops/clip.wav');
        expect(mocks.switchCrumbsMode).toHaveBeenCalledWith('instance-1', 'slice');
        expect(mocks.logger.warn).not.toHaveBeenCalled();
    });

    it('should load the copied IPC temp path for dropped files without a desktop path', async () => {
        mocks.isCrumbsNativeAvailable.mockReturnValue(true);
        mocks.getDroppedCrumbsFilePath.mockResolvedValue('crumbs-drops/drop-1/clip.wav');
        mocks.loadSampleFromPath.mockResolvedValue(() => 'percussive');
        mocks.switchCrumbsMode.mockResolvedValue(undefined);

        const file = new File([new Uint8Array([1, 2, 3])], 'clip.wav', { type: 'audio/wav' });
        const event = createDropEvent(file);

        await handleCrumbsFileDrop('instance-1', event);

        expect(mocks.getDroppedCrumbsFilePath).toHaveBeenCalledWith({ file });
        expect(mocks.loadSampleFromPath).toHaveBeenCalledWith('instance-1', 'crumbs-drops/drop-1/clip.wav');
        expect(mocks.loadSampleFromPath).not.toHaveBeenCalledWith('instance-1', 'clip.wav');
        expect(mocks.switchCrumbsMode).toHaveBeenCalledWith('instance-1', 'drum');
    });
});

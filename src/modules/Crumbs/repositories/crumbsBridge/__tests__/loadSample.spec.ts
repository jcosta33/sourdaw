import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { crumbsRecordingOwners, type CrumbsRecordingOwner } from '../../../stores/crumbsRecordingStore';
import { loadSample } from '../loadSample';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), snapshot: vi.fn() }));
vi.mock('../getCrumbsRecordingState', () => ({ getCrumbsRecordingState: mocks.snapshot }));
vi.mock('#/utils/desktopBridge', () => ({ isDesktopRuntime: () => true, desktopInvoke: mocks.invoke }));

function owner(): CrumbsRecordingOwner {
    return {
        active: true,
        latest: {
            instance_id: 'device',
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

describe('loadSample ownership', () => {
    beforeEach(() => {
        mocks.invoke.mockReset();
        mocks.snapshot.mockReset();
        crumbsRecordingOwners.clear();
    });
    afterEach(() => crumbsRecordingOwners.clear());

    it('passes the current native incarnation', async () => {
        crumbsRecordingOwners.set('device', owner());
        mocks.invoke.mockResolvedValue({ sampleId: 1 });
        await expect(loadSample('device', '/a.wav')).resolves.toEqual({ sampleId: 1 });
        expect(mocks.invoke).toHaveBeenCalledWith('load_sample', {
            instanceId: 'device',
            filePath: '/a.wav',
            expectedIncarnation: '1',
        });
    });

    it('loads with an authoritative snapshot when setup left no event snapshot', async () => {
        const current = owner();
        const snapshot = current.latest;
        current.latest = null;
        crumbsRecordingOwners.set('device', current);
        mocks.snapshot.mockResolvedValue(snapshot);
        mocks.invoke.mockResolvedValue({ sampleId: 1 });
        await expect(loadSample('device', '/a.wav')).resolves.toEqual({ sampleId: 1 });
        expect(mocks.snapshot).toHaveBeenCalledWith('device');
        expect(mocks.invoke).toHaveBeenCalledWith('load_sample', {
            instanceId: 'device',
            filePath: '/a.wav',
            expectedIncarnation: '1',
        });
    });

    it('refuses a retired owner during the authoritative lookup', async () => {
        const current = owner();
        const snapshot = current.latest;
        current.latest = null;
        crumbsRecordingOwners.set('device', current);
        let finish!: (value: unknown) => void;
        mocks.snapshot.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            })
        );
        const result = loadSample('device', '/a.wav');
        await vi.waitFor(() => expect(mocks.snapshot).toHaveBeenCalled());
        crumbsRecordingOwners.set('device', owner());
        finish(snapshot);
        await expect(result).rejects.toThrow('no longer current');
        expect(mocks.invoke).not.toHaveBeenCalled();
    });

    it('uses a newer event snapshot received during the lookup', async () => {
        const current = owner();
        const snapshot = current.latest;
        current.latest = null;
        crumbsRecordingOwners.set('device', current);
        let finish!: (value: unknown) => void;
        mocks.snapshot.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            })
        );
        mocks.invoke.mockResolvedValue({ sampleId: 1 });
        const result = loadSample('device', '/a.wav');
        await vi.waitFor(() => expect(mocks.snapshot).toHaveBeenCalled());
        current.latest = { ...snapshot!, instance_incarnation: '2' };
        finish(snapshot);
        await expect(result).resolves.toEqual({ sampleId: 1 });
        expect(mocks.invoke).toHaveBeenCalledWith('load_sample', {
            instanceId: 'device',
            filePath: '/a.wav',
            expectedIncarnation: '2',
        });
    });

    it('refuses a retired owner while setup is pending', async () => {
        const original = owner();
        let finish!: () => void;
        original.setup = new Promise<void>((resolve) => {
            finish = resolve;
        });
        crumbsRecordingOwners.set('device', original);
        const result = loadSample('device', '/a.wav');
        crumbsRecordingOwners.set('device', owner());
        finish();
        await expect(result).rejects.toThrow('no longer current');
        expect(mocks.invoke).not.toHaveBeenCalled();
    });

    it('refuses a result returned after owner replacement', async () => {
        crumbsRecordingOwners.set('device', owner());
        let finish!: (value: unknown) => void;
        mocks.invoke.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            })
        );
        const result = loadSample('device', '/a.wav');
        await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalled());
        crumbsRecordingOwners.set('device', owner());
        finish({ sampleId: 1 });
        await expect(result).rejects.toThrow('no longer current');
    });
});

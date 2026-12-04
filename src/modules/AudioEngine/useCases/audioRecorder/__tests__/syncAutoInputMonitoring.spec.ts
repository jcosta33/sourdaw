import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { batchStoreUpdates } from '#/infra/store/createStore';

import { setInputMonitoringProjectAccess } from '../../../stores/inputMonitoringProjectAccess';
import { reconcileAutoInputMonitoring } from '../reconcileAutoInputMonitoring';
import { stopInputMonitoring } from '../stopInputMonitoring';
import { suspendAutoInputMonitoring } from '../suspendAutoInputMonitoring';
import { syncAutoInputMonitoring } from '../syncAutoInputMonitoring';

import type { Store } from '#/infra/store/types';

type TestTrack = {
    id: string;
    kind: 'audio' | 'midi' | 'bus';
    armed: boolean;
    inputMonitoring: 'auto' | 'on' | 'off';
    inputId: string | null;
};

type TestTransport = { isPlaying: boolean; isRecording: boolean };

const harness = vi.hoisted(() => ({
    monitored: new Map<string, string | null>(),
    startInputMonitoring: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
}));

vi.mock('../startInputMonitoring', () => ({ startInputMonitoring: harness.startInputMonitoring }));
vi.mock('../stopTrackInputMonitoring', () => ({ stopTrackInputMonitoring: harness.stopTrackInputMonitoring }));
vi.mock('../../../repositories/audioRecorder/isTrackInputMonitored', () => ({
    isTrackInputMonitored: (trackId: string, inputId: string | null) =>
        harness.monitored.has(trackId) && harness.monitored.get(trackId) === inputId,
}));

const stores = vi.hoisted(() => ({
    trackStore: null as unknown as Store<{ tracks: TestTrack[] }>,
    transportStore: null as unknown as Store<TestTransport>,
}));

// Only the track store is replaced; the rest of the Arrangement barrel stays
// real, so no stub of it can decide which track kinds the owner admits.
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const { createStore: create } = await import('#/infra/store/createStore');
    stores.trackStore = create<{ tracks: TestTrack[] }>();
    return {
        ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
        trackStore: stores.trackStore,
    };
});

vi.mock('#/modules/Transport/stores', async (importOriginal) => {
    const { createStore: create } = await import('#/infra/store/createStore');
    stores.transportStore = create<TestTransport>();
    return {
        ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
        transportStore: stores.transportStore,
        defaultTransportState: { isPlaying: false, isRecording: false },
    };
});

function audioTrack(overrides: Partial<TestTrack> = {}): TestTrack {
    return { id: 'track-1', kind: 'audio', armed: true, inputMonitoring: 'auto', inputId: 'input-1', ...overrides };
}

function setTracks(...tracks: TestTrack[]): void {
    stores.trackStore.set({ tracks });
}

function setTransport(state: TestTransport): void {
    stores.transportStore.set(state);
}

/**
 * Lets every promise reaction already queued run, which is when the owner
 * learns the outcome of an open. A timer fires only after the microtask queue
 * has drained, so this waits for completion rather than counting turns.
 */
function drainSettledOpens(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

describe('syncAutoInputMonitoring', () => {
    let unsubscribe: () => void;

    beforeEach(() => {
        // Committed project truth holds none of the harness tracks.
        setInputMonitoringProjectAccess({
            captureRootIdentity: () => 'root',
            hasTrack: () => false,
            readTrack: () => null,
            subscribe: () => () => undefined,
        });
        harness.monitored.clear();
        harness.startInputMonitoring.mockReset();
        harness.stopTrackInputMonitoring.mockReset();
        harness.startInputMonitoring.mockImplementation((trackId: string, inputId: string | null) => {
            harness.monitored.set(trackId, inputId);
            return Promise.resolve(true);
        });
        harness.stopTrackInputMonitoring.mockImplementation((trackId: string) => {
            harness.monitored.delete(trackId);
        });
        setTracks();
        setTransport({ isPlaying: false, isRecording: false });
        unsubscribe = syncAutoInputMonitoring();
    });

    afterEach(() => {
        // The owner's open requests outlive a test; removing every track releases them.
        setTracks();
        unsubscribe();
    });

    it('opens the edge for an armed Auto track while the transport is stopped', () => {
        setTracks(audioTrack());

        expect(harness.startInputMonitoring).toHaveBeenCalledWith('track-1', 'input-1');
        expect(harness.monitored.has('track-1')).toBe(true);
    });

    it('closes the edge when an armed Auto track is disarmed', () => {
        setTracks(audioTrack());

        setTracks(audioTrack({ armed: false }));

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('keeps no edge for a disarmed Auto track', () => {
        setTracks(audioTrack({ armed: false }));

        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('closes the edge for playback without recording', () => {
        setTracks(audioTrack());

        setTransport({ isPlaying: true, isRecording: false });

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('closes the edge when recording stops while playback continues', () => {
        setTracks(audioTrack());
        setTransport({ isPlaying: true, isRecording: true });
        expect(harness.monitored.has('track-1')).toBe(true);

        setTransport({ isPlaying: true, isRecording: false });

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('reopens the edge when the transport stops after a recorded take', () => {
        setTracks(audioTrack());
        setTransport({ isPlaying: true, isRecording: true });
        setTransport({ isPlaying: true, isRecording: false });
        expect(harness.monitored.has('track-1')).toBe(false);

        setTransport({ isPlaying: false, isRecording: false });

        expect(harness.monitored.has('track-1')).toBe(true);
    });

    it('opens the edge for record-while-rolling the moment recording engages', () => {
        setTracks(audioTrack());
        setTransport({ isPlaying: true, isRecording: false });
        expect(harness.monitored.has('track-1')).toBe(false);

        setTransport({ isPlaying: true, isRecording: true });

        expect(harness.monitored.has('track-1')).toBe(true);
    });

    it('follows a monitoring mode change from On back to Auto while disarmed', () => {
        setTracks(audioTrack({ inputMonitoring: 'on', armed: false }));
        harness.monitored.set('track-1', 'input-1');
        harness.stopTrackInputMonitoring.mockClear();

        setTracks(audioTrack({ inputMonitoring: 'auto', armed: false }));

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('never touches an On track', () => {
        setTracks(audioTrack({ inputMonitoring: 'on' }));
        harness.monitored.set('track-1', 'input-1');

        setTransport({ isPlaying: true, isRecording: false });
        setTracks(audioTrack({ inputMonitoring: 'on', armed: false }));

        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
        expect(harness.monitored.has('track-1')).toBe(true);
    });

    it('never touches an Off track', () => {
        setTracks(audioTrack({ inputMonitoring: 'off' }));

        setTransport({ isPlaying: false, isRecording: true });

        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
    });

    it.each(['midi', 'bus'] as const)('never opens the microphone for an armed %s track', (kind) => {
        setTracks(audioTrack({ kind }));
        setTransport({ isPlaying: true, isRecording: true });
        setTransport({ isPlaying: false, isRecording: false });

        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('does not reopen an edge that is already open', () => {
        setTracks(audioTrack());
        harness.startInputMonitoring.mockClear();

        setTracks(audioTrack());
        setTransport({ isPlaying: false, isRecording: false });

        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
    });

    it('does not retry a refused open until the edge has been closed in between', async () => {
        harness.startInputMonitoring.mockImplementation(() => Promise.resolve(false));
        setTracks(audioTrack());
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(1);

        setTransport({ isPlaying: false, isRecording: false });
        setTracks(audioTrack());
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(1);

        setTransport({ isPlaying: true, isRecording: false });
        setTransport({ isPlaying: false, isRecording: false });
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(2);
    });

    it('opens the edge for a track id and input a previous project had refused once a project load has run', async () => {
        harness.startInputMonitoring.mockImplementation(() => Promise.resolve(false));
        setTracks(audioTrack());
        await drainSettledOpens();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(1);
        harness.startInputMonitoring.mockClear();

        // A load resets the graph, then the CRDT reset publishes the track store
        // as empty outside any batch, and only later does one batch hydrate the
        // incoming tracks. The empty publication lets the removed-track sweep
        // forget the refusal, so the new project's same track and input open.
        stopInputMonitoring();
        harness.monitored.clear();
        setTracks();
        batchStoreUpdates(() => {
            setTracks(audioTrack());
        });

        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1', 'input-1');
    });

    it('releases an edge kept through a store-only On when a graph repair reopens it and a store-only Off follows', () => {
        setTracks(audioTrack());
        expect(harness.monitored.get('track-1')).toBe('input-1');

        setTracks(audioTrack({ inputMonitoring: 'on' }));
        // The repair resets the graph, settles Auto through the owner, then
        // starts the On tracks again, the order rearmInputMonitoring takes.
        stopInputMonitoring();
        harness.monitored.clear();
        reconcileAutoInputMonitoring();
        harness.monitored.set('track-1', 'input-1');
        harness.stopTrackInputMonitoring.mockClear();

        setTracks(audioTrack({ inputMonitoring: 'off' }));

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('still withholds a refused open from a republication of the track that never publishes it absent', async () => {
        harness.startInputMonitoring.mockImplementation(() => Promise.resolve(false));
        setTracks(audioTrack());
        await drainSettledOpens();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(1);
        harness.startInputMonitoring.mockClear();

        batchStoreUpdates(() => {
            stores.trackStore.set({ tracks: [] });
            setTracks(audioTrack());
        });

        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
    });

    it('retries a refused open once the track has passed through On and back to Auto', async () => {
        harness.startInputMonitoring.mockImplementation(() => Promise.resolve(false));
        setTracks(audioTrack());
        await drainSettledOpens();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(1);

        setTracks(audioTrack({ inputMonitoring: 'on' }));
        setTracks(audioTrack());

        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(2);
    });

    it('closes the edge of an Auto track removed from the project', () => {
        setTracks(audioTrack());

        setTracks();

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('closes an edge adopted from On when the track is deleted after switching to Auto', () => {
        setTracks(audioTrack({ inputMonitoring: 'on' }));
        harness.monitored.set('track-1', 'input-1');

        setTracks(audioTrack({ inputMonitoring: 'auto' }));
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();

        setTracks();

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('reopens an edge adopted from On after a graph reset released it', () => {
        setTracks(audioTrack({ inputMonitoring: 'on' }));
        harness.monitored.set('track-1', 'input-1');
        setTracks(audioTrack({ inputMonitoring: 'auto' }));
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();

        // resetGraph releases every capture, then rearms through the owner.
        harness.monitored.clear();
        reconcileAutoInputMonitoring();

        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1', 'input-1');
        expect(harness.monitored.get('track-1')).toBe('input-1');
    });

    it('releases an edge adopted from On when a store-only write passes the track through On to Off', () => {
        setTracks(audioTrack({ inputMonitoring: 'on' }));
        harness.monitored.set('track-1', 'input-1');
        setTracks(audioTrack({ inputMonitoring: 'auto' }));

        setTracks(audioTrack({ inputMonitoring: 'on' }));
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
        setTracks(audioTrack({ inputMonitoring: 'off' }));

        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1');
        expect(harness.monitored.has('track-1')).toBe(false);
    });

    it('opens nothing until every overlapping hold has been released', () => {
        const releaseFirst = suspendAutoInputMonitoring();
        const releaseSecond = suspendAutoInputMonitoring();

        setTracks(audioTrack());
        releaseFirst();
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();

        releaseSecond();
        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1', 'input-1');
    });

    it('closes an edge that should close while held, and opens none', () => {
        setTracks(audioTrack());
        harness.startInputMonitoring.mockClear();
        const release = suspendAutoInputMonitoring();

        setTracks(audioTrack({ armed: false }));
        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledWith('track-1');
        setTracks(audioTrack({ armed: true }));
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();

        release();
        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1', 'input-1');
    });

    it('re-establishes an edge a graph reset released when reconciled again', () => {
        setTracks(audioTrack());
        harness.monitored.clear();
        harness.startInputMonitoring.mockClear();

        reconcileAutoInputMonitoring();

        expect(harness.startInputMonitoring).toHaveBeenCalledWith('track-1', 'input-1');
    });

    it('settles the state held at subscription time before any further publication', () => {
        unsubscribe();
        setTracks();
        harness.monitored.clear();
        harness.startInputMonitoring.mockClear();
        setTracks(audioTrack());
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();

        unsubscribe = syncAutoInputMonitoring();

        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith('track-1', 'input-1');
        expect(harness.monitored.has('track-1')).toBe(true);
    });

    it('stops reacting once unsubscribed', () => {
        setTracks(audioTrack());
        unsubscribe();
        harness.stopTrackInputMonitoring.mockClear();

        setTransport({ isPlaying: true, isRecording: false });

        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
        unsubscribe = syncAutoInputMonitoring();
    });
});

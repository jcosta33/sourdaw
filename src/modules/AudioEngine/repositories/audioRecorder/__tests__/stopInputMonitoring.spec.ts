import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { startInputMonitoring } from '../inputMonitoring';
import { inputMonitoringSession } from '../inputMonitoringSession';
import { stopInputMonitoring } from '../stopInputMonitoring';

type MockMediaStreamTrack = {
    stop: Mock<() => void>;
};

type MockMediaStream = {
    id?: string;
    getTracks: Mock<() => MockMediaStreamTrack[]>;
};

type MockMediaStreamAudioSourceNode = {
    connect: Mock<(destination: unknown) => void>;
    disconnect: Mock<() => void>;
};

type MockTrackStrip = {
    gainNode: unknown;
};

type GetUserMedia = (constraints: MediaStreamConstraints) => Promise<MockMediaStream>;
type CreateMediaStreamSource = (stream: MockMediaStream) => MockMediaStreamAudioSourceNode;
type EnsureTrackStrip = (trackId: string) => MockTrackStrip;

const getUserMedia = vi.hoisted(() => vi.fn<GetUserMedia>());
const createMediaStreamSource = vi.hoisted(() => vi.fn<CreateMediaStreamSource>());
const ensureTrackStrip = vi.hoisted(() => vi.fn<EnsureTrackStrip>());
const originalMediaDevices = globalThis.navigator.mediaDevices;

const audioEngine = {
    context: {
        createMediaStreamSource,
    },
    ensureTrackStrip,
} as unknown as AudioEngine;

beforeEach(() => {
    fillAudioEngineToken(audioEngine);
});

function createMockTrack(): MockMediaStreamTrack {
    return { stop: vi.fn<() => void>() };
}

function createMockStream(tracks: MockMediaStreamTrack[] = [], id?: string): MockMediaStream {
    return { id, getTracks: vi.fn(() => tracks) };
}

function createMockSourceNode(): MockMediaStreamAudioSourceNode {
    return {
        connect: vi.fn<(destination: unknown) => void>(),
        disconnect: vi.fn<() => void>(),
    };
}

function createMockStrip(gainNode: unknown = {}): MockTrackStrip {
    return { gainNode };
}

/** The exact deviceId the request named, or undefined for the default device. */
function requestedDeviceId(constraints: MediaStreamConstraints): string | undefined {
    const audio = constraints.audio;
    if (typeof audio !== 'object' || audio.deviceId === undefined) {
        return undefined;
    }
    const deviceId = audio.deviceId;
    if (typeof deviceId !== 'object' || !('exact' in deviceId)) {
        return undefined;
    }
    return typeof deviceId.exact === 'string' ? deviceId.exact : undefined;
}

describe('stopInputMonitoring', () => {
    beforeEach(() => {
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: { getUserMedia },
            configurable: true,
        });

        stopInputMonitoring();

        getUserMedia.mockReset();
        createMediaStreamSource.mockReset();
        ensureTrackStrip.mockReset();
    });

    afterEach(() => {
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: originalMediaDevices,
            configurable: true,
        });
    });

    it('should stop monitoring and disconnect nodes', async () => {
        const mockTrack = createMockTrack();
        const mockStream = createMockStream([mockTrack]);
        const mockSourceNode = createMockSourceNode();
        const mockStrip = createMockStrip();

        getUserMedia.mockResolvedValue(mockStream);
        createMediaStreamSource.mockReturnValue(mockSourceNode);
        ensureTrackStrip.mockReturnValue(mockStrip);

        await startInputMonitoring('t1');

        stopInputMonitoring();

        expect(mockSourceNode.disconnect).toHaveBeenCalled();
        expect(mockTrack.stop).toHaveBeenCalled();
    });

    it('terminally tears down other captures and pending grants even when a source refuses disconnect', async () => {
        const firstTrack = createMockTrack();
        const secondTrack = createMockTrack();
        const firstSource = createMockSourceNode();
        const secondSource = createMockSourceNode();
        getUserMedia
            .mockResolvedValueOnce(createMockStream([firstTrack]))
            .mockResolvedValueOnce(createMockStream([secondTrack]));
        createMediaStreamSource.mockReturnValueOnce(firstSource).mockReturnValueOnce(secondSource);
        ensureTrackStrip.mockReturnValue(createMockStrip());
        await startInputMonitoring('a', 'input-1');
        await startInputMonitoring('b', 'input-2');
        const pending = Promise.withResolvers<MockMediaStream>();
        getUserMedia.mockReturnValueOnce(pending.promise);
        const opening = startInputMonitoring('c', 'input-3');
        firstSource.disconnect.mockImplementation(() => {
            throw new Error('Source disconnect refused');
        });
        const lateTrack = createMockTrack();
        try {
            expect(() => stopInputMonitoring()).toThrow();
            expect(inputMonitoringSession.captures.size).toBe(0);
            expect(inputMonitoringSession.trackKeys.size).toBe(0);
            expect(inputMonitoringSession.pendingRequests.size).toBe(0);
            expect(firstTrack.stop).toHaveBeenCalledOnce();
            expect(secondTrack.stop).toHaveBeenCalledOnce();
            expect(firstSource.disconnect).toHaveBeenCalledWith();
        } finally {
            firstSource.disconnect.mockReset();
            pending.resolve(createMockStream([lateTrack]));
        }
        expect(await opening).toBe(false);
        expect(lateTrack.stop).toHaveBeenCalledOnce();
        expect(createMediaStreamSource).toHaveBeenCalledTimes(2);
        expect(() => stopInputMonitoring()).not.toThrow();
    });

    it('should reset the session so a later start creates a new monitor source', async () => {
        const firstMockTrack = createMockTrack();
        const firstMockStream = createMockStream([firstMockTrack]);
        const secondMockStream = createMockStream();
        const firstMockSourceNode = createMockSourceNode();
        const secondMockSourceNode = createMockSourceNode();
        const firstMockStrip = createMockStrip({ id: 'gain-1' });
        const secondMockStrip = createMockStrip({ id: 'gain-2' });

        getUserMedia.mockResolvedValueOnce(firstMockStream).mockResolvedValueOnce(secondMockStream);
        createMediaStreamSource.mockReturnValueOnce(firstMockSourceNode).mockReturnValueOnce(secondMockSourceNode);
        ensureTrackStrip.mockReturnValueOnce(firstMockStrip).mockReturnValueOnce(secondMockStrip);

        await startInputMonitoring('t1');
        stopInputMonitoring();
        await startInputMonitoring('t2');

        // The first source released its per-track edge, then the capture-wide
        // disconnect — and the device track stopped exactly once.
        expect(firstMockSourceNode.disconnect).toHaveBeenCalledWith(firstMockStrip.gainNode);
        expect(firstMockSourceNode.disconnect).toHaveBeenCalledWith();
        expect(firstMockTrack.stop).toHaveBeenCalledTimes(1);
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(createMediaStreamSource).toHaveBeenNthCalledWith(2, secondMockStream);
        expect(secondMockSourceNode.connect).toHaveBeenCalledWith(secondMockStrip.gainNode);
    });

    it('clears every session map so a later engine inherits no monitoring', async () => {
        const mockTrack = createMockTrack();
        const mockStream = createMockStream([mockTrack]);
        const mockSourceNode = createMockSourceNode();
        const mockStrip = createMockStrip();

        getUserMedia.mockResolvedValue(mockStream);
        createMediaStreamSource.mockReturnValue(mockSourceNode);
        ensureTrackStrip.mockReturnValue(mockStrip);

        await startInputMonitoring('t1', 'input-1');

        stopInputMonitoring();

        expect(inputMonitoringSession.captures.size).toBe(0);
        expect(inputMonitoringSession.trackKeys.size).toBe(0);
        expect(inputMonitoringSession.pendingRequests.size).toBe(0);
        expect(mockTrack.stop).toHaveBeenCalledTimes(1);
        expect(mockSourceNode.disconnect).toHaveBeenCalledWith(mockStrip.gainNode);

        // A repeated teardown over the emptied session releases nothing again.
        expect(() => stopInputMonitoring()).not.toThrow();
        expect(mockTrack.stop).toHaveBeenCalledTimes(1);
    });

    it('releases a grant that settles after teardown and attaches no edge', async () => {
        const pendingGrant = Promise.withResolvers<MockMediaStream>();
        getUserMedia.mockReturnValueOnce(pendingGrant.promise);

        const starting = startInputMonitoring('t1', 'input-1');
        expect(inputMonitoringSession.pendingRequests.size).toBe(1);

        stopInputMonitoring();
        expect(inputMonitoringSession.pendingRequests.size).toBe(0);

        const lateTrack = createMockTrack();
        pendingGrant.resolve(createMockStream([lateTrack], 'stream-late'));

        expect(await starting).toBe(false);
        expect(lateTrack.stop).toHaveBeenCalledTimes(1);
        expect(createMediaStreamSource).not.toHaveBeenCalled();
        expect(inputMonitoringSession.captures.size).toBe(0);
        expect(inputMonitoringSession.trackKeys.size).toBe(0);
        expect(inputMonitoringSession.pendingRequests.size).toBe(0);
    });
});

describe('stopInputMonitoring on keyed captures', () => {
    beforeEach(() => {
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: { getUserMedia },
            configurable: true,
        });

        stopInputMonitoring();

        getUserMedia.mockReset();
        createMediaStreamSource.mockReset();
        ensureTrackStrip.mockReset();
    });

    afterEach(() => {
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: originalMediaDevices,
            configurable: true,
        });
    });

    it('releases every keyed capture and orphans an unresolved grant so it never attaches afterwards', async () => {
        let grantInputOne!: (stream: MockMediaStream) => void;
        getUserMedia.mockImplementationOnce(
            () =>
                new Promise<MockMediaStream>((resolve) => {
                    grantInputOne = resolve;
                })
        );
        const trackStopInputTwo = createMockTrack();
        const streamInputOne = createMockStream([], 'stream-input-1');
        const streamInputTwo = createMockStream([trackStopInputTwo], 'stream-input-2');
        getUserMedia.mockImplementation((constraints) =>
            Promise.resolve(requestedDeviceId(constraints) === 'input-1' ? streamInputOne : streamInputTwo)
        );
        const sourceInputOne = createMockSourceNode();
        const sourceInputTwo = createMockSourceNode();
        createMediaStreamSource.mockImplementation((stream) =>
            stream === streamInputOne ? sourceInputOne : sourceInputTwo
        );
        const gainInputOne = { id: 'gain-input-1' };
        const gainInputTwo = { id: 'gain-input-2' };
        ensureTrackStrip.mockImplementation((trackId) =>
            createMockStrip(trackId === 'a' ? gainInputOne : gainInputTwo)
        );

        const startingInputOne = startInputMonitoring('a', 'input-1');
        await startInputMonitoring('b', 'input-2');

        stopInputMonitoring();

        // Both keyed captures released: their own edge, then the capture-wide disconnect, once each.
        expect(sourceInputTwo.disconnect).toHaveBeenCalledWith(gainInputTwo);
        expect(sourceInputTwo.disconnect).toHaveBeenCalledWith();
        expect(trackStopInputTwo.stop).toHaveBeenCalledTimes(1);
        expect(createMediaStreamSource).toHaveBeenCalledTimes(1);

        // The orphaned grant settles after teardown: one stop, no source, no edge.
        const lateTrackStop = createMockTrack();
        const lateStream = createMockStream([lateTrackStop], 'stream-input-1');
        sourceInputOne.disconnect.mockClear();
        grantInputOne(lateStream);

        expect(await startingInputOne).toBe(false);
        expect(createMediaStreamSource).toHaveBeenCalledTimes(1);
        expect(lateTrackStop.stop).toHaveBeenCalledTimes(1);
        expect(sourceInputOne.connect).not.toHaveBeenCalled();
        expect(sourceInputOne.disconnect).not.toHaveBeenCalled();
    });

    it('lets a start after teardown acquire its own request for the same key', async () => {
        const orphanGrant = Promise.withResolvers<MockMediaStream>();
        getUserMedia.mockReturnValueOnce(orphanGrant.promise);

        void startInputMonitoring('a', 'input-1');
        expect(inputMonitoringSession.pendingRequests.size).toBe(1);

        stopInputMonitoring();

        const freshTrack = createMockTrack();
        const freshStream = createMockStream([freshTrack], 'stream-fresh');
        const freshSource = createMockSourceNode();
        const freshGain = { id: 'gain-fresh' };
        getUserMedia.mockResolvedValueOnce(freshStream);
        createMediaStreamSource.mockReturnValueOnce(freshSource);
        ensureTrackStrip.mockReturnValueOnce(createMockStrip(freshGain));

        await startInputMonitoring('a', 'input-1');

        // The teardown dropped the orphaned request, so this start minted its own
        // acquisition rather than adopting a grant the session no longer owns.
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(createMediaStreamSource).toHaveBeenCalledTimes(1);
        expect(freshSource.connect).toHaveBeenCalledWith(freshGain);
        expect(inputMonitoringSession.captures.get('input-1')?.monitorEdges.get('a')?.destination).toBe(freshGain);

        const orphanTrack = createMockTrack();
        orphanGrant.resolve(createMockStream([orphanTrack], 'stream-orphan'));
        await Promise.resolve();

        // The orphan releases instead of attaching to the live capture.
        expect(orphanTrack.stop).toHaveBeenCalledTimes(1);
        expect(createMediaStreamSource).toHaveBeenCalledTimes(1);
        expect(inputMonitoringSession.captures.get('input-1')?.monitorEdges.get('a')?.destination).toBe(freshGain);
    });
});

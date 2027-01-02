import { afterEach, describe, expect, it, vi } from 'vitest';

import { activeSessions, type RecordingSession } from '../../../repositories/audioRecorder/recordingSession';
import { describeAudioContextDiagnostic } from '../../engineAccess/describeAudioContextDiagnostic';
import { getRecordingSessionDiagnostics } from '../getRecordingSessionDiagnostics';

class FakeAudioContext {
    state: AudioContextState;
    currentTime: number;
    sampleRate: number;
    baseLatency: number;
    outputLatency: number;

    constructor(init: {
        state: AudioContextState;
        currentTime: number;
        sampleRate: number;
        baseLatency: number;
        outputLatency: number;
    }) {
        this.state = init.state;
        this.currentTime = init.currentTime;
        this.sampleRate = init.sampleRate;
        this.baseLatency = init.baseLatency;
        this.outputLatency = init.outputLatency;
    }
}

function makeSession(overrides: Partial<RecordingSession> & Pick<RecordingSession, 'trackId'>): RecordingSession {
    return {
        mediaStream: { id: 'stream-1' } as unknown as MediaStream,
        sourceNode: null,
        recordingNode: null,
        recordingWorker: { postMessage() {} } as unknown as Worker,
        captureSampleRate: 48_000,
        channelCount: 1,
        status: 'recording',
        onTerminal: () => {},
        stopFlushTimer: null,
        producerStopFrameCount: null,
        tempFile: 'tmp-take.opfs',
        ...overrides,
    };
}

describe('getRecordingSessionDiagnostics', () => {
    const initialEntries = Array.from(activeSessions.entries());

    afterEach(() => {
        activeSessions.clear();
        for (const [trackId, session] of initialEntries) {
            activeSessions.set(trackId, session);
        }
        vi.unstubAllGlobals();
    });

    it('returns an empty array when no recording sessions are active', () => {
        activeSessions.clear();
        vi.stubGlobal('AudioContext', FakeAudioContext);

        expect(getRecordingSessionDiagnostics()).toEqual([]);
    });

    it('assigns shared vs distinct context ids, rejects non-AudioContext values, and omits runtime handles', () => {
        activeSessions.clear();
        vi.stubGlobal('AudioContext', FakeAudioContext);

        const primaryContext = new FakeAudioContext({
            state: 'running',
            currentTime: 4.5,
            sampleRate: 48_000,
            baseLatency: 0.005,
            outputLatency: 0.01,
        });
        const secondaryContext = new FakeAudioContext({
            state: 'suspended',
            currentTime: 0.25,
            sampleRate: 44_100,
            baseLatency: 0.008,
            outputLatency: 0.012,
        });
        const impostorContext = {
            state: 'running',
            currentTime: 9,
            sampleRate: 96_000,
            baseLatency: 0.001,
            outputLatency: 0.002,
        };

        activeSessions.set(
            'track-a',
            makeSession({
                trackId: 'track-a',
                status: 'recording',
                captureSampleRate: 48_000,
                producerStopFrameCount: 2048,
                recordingNode: { context: primaryContext } as unknown as AudioWorkletNode,
                sourceNode: { context: primaryContext } as unknown as MediaStreamAudioSourceNode,
                manualStop: {
                    context: primaryContext as unknown as AudioContext,
                    hasBrowserClock: () => true,
                },
            })
        );
        activeSessions.set(
            'track-b',
            makeSession({
                trackId: 'track-b',
                status: 'stopping',
                captureSampleRate: 44_100,
                producerStopFrameCount: null,
                recordingNode: { context: secondaryContext } as unknown as AudioWorkletNode,
                sourceNode: { context: impostorContext } as unknown as MediaStreamAudioSourceNode,
            })
        );
        activeSessions.set(
            'track-c',
            makeSession({
                trackId: 'track-c',
                status: 'starting',
                captureSampleRate: 48_000,
                producerStopFrameCount: 0,
                recordingNode: null,
                sourceNode: null,
            })
        );

        const expectedPrimaryId = describeAudioContextDiagnostic(primaryContext)?.id;
        const expectedSecondaryId = describeAudioContextDiagnostic(secondaryContext)?.id;
        expect(expectedPrimaryId).toBeDefined();
        expect(expectedSecondaryId).toBeDefined();
        expect(expectedSecondaryId).not.toBe(expectedPrimaryId);

        const snapshots = getRecordingSessionDiagnostics();

        expect(snapshots).toEqual([
            {
                trackId: 'track-a',
                status: 'recording',
                captureSampleRate: 48_000,
                producerStopFrameCount: 2048,
                recordingNodeContext: {
                    id: expectedPrimaryId,
                    state: 'running',
                    currentTime: 4.5,
                    sampleRate: 48_000,
                    baseLatency: 0.005,
                    outputLatency: 0.01,
                },
                sourceNodeContext: {
                    id: expectedPrimaryId,
                    state: 'running',
                    currentTime: 4.5,
                    sampleRate: 48_000,
                    baseLatency: 0.005,
                    outputLatency: 0.01,
                },
            },
            {
                trackId: 'track-b',
                status: 'stopping',
                captureSampleRate: 44_100,
                producerStopFrameCount: null,
                recordingNodeContext: {
                    id: expectedSecondaryId,
                    state: 'suspended',
                    currentTime: 0.25,
                    sampleRate: 44_100,
                    baseLatency: 0.008,
                    outputLatency: 0.012,
                },
                sourceNodeContext: null,
            },
            {
                trackId: 'track-c',
                status: 'starting',
                captureSampleRate: 48_000,
                producerStopFrameCount: 0,
                recordingNodeContext: null,
                sourceNodeContext: null,
            },
        ]);

        for (const snapshot of snapshots) {
            expect(Object.keys(snapshot).sort()).toEqual([
                'captureSampleRate',
                'producerStopFrameCount',
                'recordingNodeContext',
                'sourceNodeContext',
                'status',
                'trackId',
            ]);
            expect('recordingNode' in snapshot).toBe(false);
            expect('sourceNode' in snapshot).toBe(false);
            expect('mediaStream' in snapshot).toBe(false);
            expect('recordingWorker' in snapshot).toBe(false);
            expect('onTerminal' in snapshot).toBe(false);
            expect('manualStop' in snapshot).toBe(false);
        }
    });

    it('caps returned sessions at 16 by default and honors custom limits including 0', () => {
        activeSessions.clear();
        vi.stubGlobal('AudioContext', FakeAudioContext);

        for (let i = 0; i < 20; i += 1) {
            activeSessions.set(`track-${i}`, makeSession({ trackId: `track-${i}` }));
        }

        const defaultResult = getRecordingSessionDiagnostics();
        expect(defaultResult).toHaveLength(16);
        expect(defaultResult[0]?.trackId).toBe('track-0');
        expect(defaultResult[15]?.trackId).toBe('track-15');

        expect(getRecordingSessionDiagnostics(3).map((item) => item.trackId)).toEqual([
            'track-0',
            'track-1',
            'track-2',
        ]);
        expect(getRecordingSessionDiagnostics(0)).toEqual([]);
        expect(getRecordingSessionDiagnostics(-1)).toEqual([]);
        expect(getRecordingSessionDiagnostics(2.9).map((item) => item.trackId)).toEqual(['track-0', 'track-1']);
        expect(getRecordingSessionDiagnostics(Number.NaN)).toHaveLength(16);
    });
});

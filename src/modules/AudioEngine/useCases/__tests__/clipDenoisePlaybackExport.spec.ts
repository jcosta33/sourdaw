import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type Clip, type Track } from '#/modules/Arrangement/stores';

import { type OfflinePpqEndpointProjector } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { projectLiveGraphProgramme } from '../livePlayback/projectLiveGraphProgramme';
import { captureOfflineAudioBuffers } from '../offlineRender/captureOfflineAudioBuffers';

const SAMPLE_RATE = 48_000;
const TEMPO = 120;
const SECONDS_PER_BEAT = 60 / TEMPO;

const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * SECONDS_PER_BEAT * sampleRate);
    const endSamples = Math.round(endPpq * SECONDS_PER_BEAT * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

function makeFakeBuffer(marker: number): AudioBuffer {
    const data = new Float32Array([marker, marker / 2, -marker / 2, -marker]);
    return {
        duration: 2,
        length: data.length,
        sampleRate: SAMPLE_RATE,
        numberOfChannels: 1,
        getChannelData: () => data,
        copyFromChannel: (dest, _ch, off = 0) => dest.set(data.subarray(off, off + dest.length)),
        copyToChannel: (src, _ch, off = 0) => data.set(src, off),
    };
}

function makeTrack(clip: Clip): Track {
    return {
        id: 'track-1',
        name: 'Lead',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#44aa88',
        clips: [clip],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function makeClip(overrides: Partial<Clip>): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Vocal',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#44aa88',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function readProgrammeBufferIds(track: Track, buffers: ReadonlyMap<string, AudioBuffer>): string[] {
    const programme = projectLiveGraphProgramme({
        stripTracks: [track],
        attachedInstanceIds: new Set(),
        sampleRate: SAMPLE_RATE,
        defaultTempo: TEMPO,
        changes: [],
        projectPpqEndpoints,
        resolveTempoAtBeat: () => TEMPO,
        readBuffer: (id) => buffers.get(id),
        compensationDelaySeconds: () => 0,
        loopRegion: null,
    });
    return (programme.playbacksByStripId.get(track.id) ?? []).map((playback) => playback.source.sourceId);
}

describe('clip denoise A/B active buffer in live playback and offline export', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', function ({ numberOfChannels = 1, length, sampleRate }: AudioBufferOptions) {
            const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
            return {
                duration: length / sampleRate,
                length,
                sampleRate,
                numberOfChannels,
                getChannelData: (ch: number) => channels[ch]!,
                copyFromChannel: (dest: Float32Array, ch: number, off = 0) =>
                    dest.set(channels[ch]!.subarray(off, off + dest.length)),
                copyToChannel: (src: Float32Array, ch: number, off = 0) => channels[ch]!.set(src, off),
            };
        });
    });

    it('switches both live playback and offline export buffer capture when audioBufferId toggles A/B', () => {
        const originalId = 'orig-buf';
        const denoisedId = 'orig-buf-denoised-1';
        const buffers = new Map<string, AudioBuffer>([
            [originalId, makeFakeBuffer(0.8)],
            [denoisedId, makeFakeBuffer(0.2)],
        ]);
        const sources = { get: (id: string) => buffers.get(id) };

        const denoisedTrack = makeTrack(
            makeClip({
                audioBufferId: denoisedId,
                originalAudioBufferId: originalId,
                denoisedAudioBufferId: denoisedId,
            })
        );
        expect(readProgrammeBufferIds(denoisedTrack, buffers)).toEqual([denoisedId]);
        expect([...captureOfflineAudioBuffers([denoisedTrack], sources).keys()]).toEqual([denoisedId]);

        const originalTrack = makeTrack(
            makeClip({
                audioBufferId: originalId,
                originalAudioBufferId: originalId,
                denoisedAudioBufferId: denoisedId,
            })
        );
        expect(readProgrammeBufferIds(originalTrack, buffers)).toEqual([originalId]);
        expect([...captureOfflineAudioBuffers([originalTrack], sources).keys()]).toEqual([originalId]);
    });
});

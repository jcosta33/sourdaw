import { describe, expect, it } from 'vitest';

import {
    computeRecoverableFrameCount,
    isRecoverableTakeExpired,
    parseRecordingCrswapId,
    parseRecordingMetaId,
    parseRecordingTakeMetadata,
    parseRecordingTempId,
    RECORDING_LOCK_PREFIX,
    RECORDING_META_FILE_SUFFIX,
    RECORDING_ORPHAN_EXPIRY_MS,
    RECORDING_TEMP_FILE_PREFIX,
    RECORDING_TEMP_FILE_SUFFIX,
    recordingLockName,
    recordingMetaFileName,
    recordingPcmFileName,
} from '../RecordingRecovery';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES, WAV_HEADER_BYTES } from '../RecordingWavLimits';

function makeValidMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        version: 1,
        takeId: 'take-123',
        tempFile: 'rec-tmp-take-123.pcm',
        projectId: 'project-1',
        trackId: 'track-1',
        trackName: 'Lead Vocal',
        startBeat: 8,
        sampleRate: 48_000,
        channelCount: 1,
        latencySeconds: 0.012,
        startedAtMs: 1_700_000_000_000,
        source: 'arrangement',
        ...overrides,
    };
}

describe('RecordingRecovery', () => {
    it('builds canonical file and lock names from take ids', () => {
        expect(RECORDING_TEMP_FILE_PREFIX).toBe('rec-tmp-');
        expect(RECORDING_TEMP_FILE_SUFFIX).toBe('.pcm');
        expect(RECORDING_META_FILE_SUFFIX).toBe('.meta.json');
        expect(RECORDING_LOCK_PREFIX).toBe('sourdaw:recording-take:');
        expect(RECORDING_ORPHAN_EXPIRY_MS).toBe(7 * 24 * 60 * 60 * 1000);

        expect(recordingPcmFileName('abc')).toBe('rec-tmp-abc.pcm');
        expect(recordingMetaFileName('abc')).toBe('rec-tmp-abc.meta.json');
        expect(recordingLockName('abc')).toBe('sourdaw:recording-take:abc');
    });

    it('parses only exact temp, crswap, and metadata file names', () => {
        expect(parseRecordingTempId('rec-tmp-abc-123.pcm')).toBe('abc-123');
        expect(parseRecordingTempId('rec-tmp-.pcm')).toBeNull();
        expect(parseRecordingTempId('rec-tmp-abc.pcm.crswap')).toBeNull();
        expect(parseRecordingTempId('rec-tmp-abc.meta.json')).toBeNull();

        expect(parseRecordingCrswapId('rec-tmp-abc-123.pcm.crswap')).toBe('abc-123');
        expect(parseRecordingCrswapId('rec-tmp-.pcm.crswap')).toBeNull();
        expect(parseRecordingCrswapId('rec-tmp-abc-123.pcm')).toBeNull();

        expect(parseRecordingMetaId('rec-tmp-abc-123.meta.json')).toBe('abc-123');
        expect(parseRecordingMetaId('rec-tmp-.meta.json')).toBeNull();
        expect(parseRecordingMetaId('rec-tmp-abc-123.pcm')).toBeNull();
    });

    it('computes whole recoverable frames, rounding down truncated trailing bytes and clamping RIFF ceiling', () => {
        expect(computeRecoverableFrameCount(0, 1)).toBe(0);
        expect(computeRecoverableFrameCount(WAV_HEADER_BYTES, 1)).toBe(0);
        expect(computeRecoverableFrameCount(WAV_HEADER_BYTES + 3, 1)).toBe(0);
        expect(computeRecoverableFrameCount(WAV_HEADER_BYTES + 7, 2)).toBe(0);
        expect(computeRecoverableFrameCount(WAV_HEADER_BYTES + 11, 1)).toBe(2);
        expect(computeRecoverableFrameCount(WAV_HEADER_BYTES + 23, 2)).toBe(2);
        expect(computeRecoverableFrameCount(Number.NaN, 1)).toBe(0);

        const oversizedBytes = WAV_HEADER_BYTES + (MAX_MONO_FLOAT32_RIFF_SAMPLES + 100) * 4;
        expect(computeRecoverableFrameCount(oversizedBytes, 1)).toBe(MAX_MONO_FLOAT32_RIFF_SAMPLES);
        expect(computeRecoverableFrameCount(oversizedBytes, 2)).toBe(Math.floor(MAX_MONO_FLOAT32_RIFF_SAMPLES / 2));
    });

    it('checks orphan expiration against the 7-day window', () => {
        const start = 1_000_000;
        expect(isRecoverableTakeExpired(start, start + RECORDING_ORPHAN_EXPIRY_MS - 1)).toBe(false);
        expect(isRecoverableTakeExpired(start, start + RECORDING_ORPHAN_EXPIRY_MS)).toBe(true);
        expect(isRecoverableTakeExpired(Number.NaN, start)).toBe(true);
    });

    it('accepts valid arrangement and loopStation metadata while stripping unknown keys', () => {
        const arrangement = parseRecordingTakeMetadata(makeValidMetadata({ extra: 'ignored' }));
        expect(arrangement).toEqual({
            version: 1,
            takeId: 'take-123',
            tempFile: 'rec-tmp-take-123.pcm',
            projectId: 'project-1',
            trackId: 'track-1',
            trackName: 'Lead Vocal',
            startBeat: 8,
            sampleRate: 48_000,
            channelCount: 1,
            latencySeconds: 0.012,
            startedAtMs: 1_700_000_000_000,
            source: 'arrangement',
        });

        const loopStation = parseRecordingTakeMetadata(
            makeValidMetadata({
                projectId: null,
                trackName: null,
                channelCount: 2,
                startBeat: -0.5,
                latencySeconds: 0,
                source: 'loopStation',
            })
        );
        expect(loopStation).toMatchObject({
            projectId: null,
            trackName: null,
            channelCount: 2,
            startBeat: -0.5,
            source: 'loopStation',
        });
    });

    it.each([
        ['null', null],
        ['array', []],
        ['wrong version', makeValidMetadata({ version: 2 })],
        ['empty takeId', makeValidMetadata({ takeId: '', tempFile: 'rec-tmp-.pcm' })],
        ['mismatched tempFile', makeValidMetadata({ tempFile: 'rec-tmp-other.pcm' })],
        ['empty projectId', makeValidMetadata({ projectId: '' })],
        ['empty trackId', makeValidMetadata({ trackId: '' })],
        ['non-string trackName', makeValidMetadata({ trackName: 42 })],
        ['NaN startBeat', makeValidMetadata({ startBeat: Number.NaN })],
        ['zero sampleRate', makeValidMetadata({ sampleRate: 0 })],
        ['fractional sampleRate', makeValidMetadata({ sampleRate: 48_000.5 })],
        ['invalid channelCount', makeValidMetadata({ channelCount: 4 })],
        ['negative latencySeconds', makeValidMetadata({ latencySeconds: -0.001 })],
        ['negative startedAtMs', makeValidMetadata({ startedAtMs: -1 })],
        ['unknown source', makeValidMetadata({ source: 'import' })],
    ])('rejects invalid metadata: %s', (_label, candidate) => {
        expect(parseRecordingTakeMetadata(candidate)).toBeNull();
    });
});

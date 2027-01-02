import { describe, expect, it } from 'vitest';

import {
    describeAudioInputChannelMode,
    formatAudioInputSelection,
    parseAudioInputSelection,
} from '../AudioInputSelection';

describe('AudioInputSelection', () => {
    it('parses empty and nullish inputs as default stereo', () => {
        expect(parseAudioInputSelection(null)).toEqual({ deviceId: null, channelMode: 'stereo' });
        expect(parseAudioInputSelection(undefined)).toEqual({ deviceId: null, channelMode: 'stereo' });
        expect(parseAudioInputSelection('')).toEqual({ deviceId: null, channelMode: 'stereo' });
    });

    it('parses legacy bare device ids as stereo', () => {
        expect(parseAudioInputSelection('dev-123')).toEqual({ deviceId: 'dev-123', channelMode: 'stereo' });
        expect(parseAudioInputSelection('sourdaw-input:v1:unknown:dev-123')).toEqual({
            deviceId: 'sourdaw-input:v1:unknown:dev-123',
            channelMode: 'stereo',
        });
    });

    it('parses versioned mono channel selections for named and default devices', () => {
        expect(parseAudioInputSelection('sourdaw-input:v1:mono-1:dev-123')).toEqual({
            deviceId: 'dev-123',
            channelMode: 'mono-1',
        });
        expect(parseAudioInputSelection('sourdaw-input:v1:mono-2:dev-123')).toEqual({
            deviceId: 'dev-123',
            channelMode: 'mono-2',
        });
        expect(parseAudioInputSelection('sourdaw-input:v1:mono-1:')).toEqual({
            deviceId: null,
            channelMode: 'mono-1',
        });
        expect(parseAudioInputSelection('sourdaw-input:v1:mono-2:')).toEqual({
            deviceId: null,
            channelMode: 'mono-2',
        });
    });

    it('formats stereo selections backwards-compatibly and round-trips mono selections', () => {
        expect(formatAudioInputSelection(null, 'stereo')).toBeNull();
        expect(formatAudioInputSelection('dev-123', 'stereo')).toBe('dev-123');
        expect(formatAudioInputSelection(null, 'mono-1')).toBe('sourdaw-input:v1:mono-1:');
        expect(formatAudioInputSelection('dev-123', 'mono-2')).toBe('sourdaw-input:v1:mono-2:dev-123');

        expect(parseAudioInputSelection(formatAudioInputSelection('dev-123', 'mono-1'))).toEqual({
            deviceId: 'dev-123',
            channelMode: 'mono-1',
        });
        expect(parseAudioInputSelection(formatAudioInputSelection(null, 'mono-2'))).toEqual({
            deviceId: null,
            channelMode: 'mono-2',
        });
    });

    it('describes each channel mode', () => {
        expect(describeAudioInputChannelMode('stereo')).toBe('Stereo (1/2)');
        expect(describeAudioInputChannelMode('mono-1')).toBe('Mono (Ch 1)');
        expect(describeAudioInputChannelMode('mono-2')).toBe('Mono (Ch 2)');
    });
});

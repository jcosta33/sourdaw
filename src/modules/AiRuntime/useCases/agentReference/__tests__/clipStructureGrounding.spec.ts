import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

function track(id: string, name: string, kind: string, clips: ProjectContextClip[]): ProjectContextTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: clips.length,
        deviceCount: 0,
        clips,
        devices: [],
        sends: [],
    };
}

const hook: ProjectContextClip = {
    id: 'clip-hook',
    name: 'Hook',
    type: 'midi',
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 4,
};
const drumBeat: ProjectContextClip = {
    id: 'clip-drum-beat',
    name: 'Drum Beat',
    type: 'audio',
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 0,
};
const verse: ProjectContextClip = {
    id: 'clip-verse',
    name: 'Verse',
    type: 'audio',
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 0,
};

function context(selectedClipId: string | null): ProjectContext {
    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 0,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 0,
        metronomeEnabled: false,
        metronomeVolume: 0,
        masterGain: 1,
        tracks: [
            track('track-lead', 'Lead', 'midi', [hook]),
            track('track-keys', 'Keys', 'midi', []),
            track('track-vocals', 'Vocals', 'audio', [verse]),
            { ...track('track-pads', 'Pads', 'audio', []), frozen: true },
            track('track-drums', 'Drums', 'audio', [drumBeat]),
            { ...track('track-beats', 'Beats', 'audio', []), frozen: true },
            track('master', 'Master', 'master', []),
        ],
        selectedTrackId: null,
        selectedClipId,
        selectedClipIds: selectedClipId ? [selectedClipId] : [],
        activeView: 'arrange',
        playheadPosition: 0,
    };
}

function ground(name: string, args: Record<string, unknown>, prompt: string, selectedClipId: string | null = null) {
    return bridgeGroundedLlmToolCalls({
        calls: [{ name, arguments: args }],
        prompt,
        context: context(selectedClipId),
        markerSignatures: [],
        sectionSignatures: [],
    });
}

describe('clip structure commands grounded from their documented prompts', () => {
    const instance = { sourceClipId: 'clip-hook', targetTrackId: 'track-keys', startBeat: 16 };
    const instanceAction = { type: 'createPatternInstance', payload: instance };

    const PROMPT = 'make a pattern instance of Hook onto the Keys track at beat 16';

    it('binds the start beat the prompt states', () => {
        const result = ground('createPatternInstance', instance, PROMPT);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([instanceAction]);
    });

    it('refuses a pattern instance whose prompt states no beat', () => {
        const result = ground('createPatternInstance', instance, 'make a pattern instance of Hook onto the Keys track');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it('refuses a pattern instance at a beat the prompt does not state', () => {
        const result = ground('createPatternInstance', { ...instance, startBeat: 32 }, PROMPT);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it.each([
        [
            'a pattern instance prompt naming another track',
            'createPatternInstance',
            { ...instance, targetTrackId: 'track-lead' },
            PROMPT,
        ],
        [
            'a reverse prompt naming Verse with the id of Hook',
            'reverseClip',
            { clipId: 'clip-hook' },
            'reverse the Verse clip',
        ],
        [
            'a detach prompt naming Hook with the id of Verse',
            'detachPatternInstance',
            { clipId: 'clip-verse' },
            'detach pattern instance Hook',
        ],
    ])('refuses %s', (_name, callName, args, prompt) => {
        const result = ground(callName, args, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it('grounds detaching a pattern instance named in the prompt', () => {
        const result = ground('detachPatternInstance', { clipId: 'clip-hook' }, 'detach pattern instance Hook');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'detachPatternInstance', payload: { clipId: 'clip-hook' } }]);
    });

    it.each([
        ['reverse this clip', 'clip-verse'],
        ['reverse the selected clip', 'clip-verse'],
        ['reverse the Verse clip', null],
    ])('grounds "%s" to the audio clip', (prompt, selectedClipId) => {
        const result = ground('reverseClip', { clipId: 'clip-verse' }, prompt, selectedClipId);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'reverseClip', payload: { clipId: 'clip-verse' } }]);
    });

    it('grounds unfreezing a frozen track named in the prompt', () => {
        const result = ground('unfreezeTrack', { trackId: 'track-pads' }, 'unfreeze the Pads track');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'unfreezeTrack', payload: { trackId: 'track-pads' } }]);
    });

    it.each([
        ['reverse the Drum Beat clip', 'reverseClip', { clipId: 'clip-drum-beat' }],
        ['unfreeze the Beats track', 'unfreezeTrack', { trackId: 'track-beats' }],
    ])('grounds "%s", whose object name holds a time word', (prompt, name, args) => {
        const result = ground(name, args, prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: name, payload: args }]);
    });
});

function cannotHonour(phrase: string, label: string): string {
    return `The request states "${phrase}", ${label}, which this command cannot honour`;
}

function startBeatOnly(phrase: string, label: string): string {
    return `${cannotHonour(phrase, label)}; startBeat takes only a beat position`;
}

describe('clip structure commands refuse a time phrase they cannot honour', () => {
    const atBeatTwo = { sourceClipId: 'clip-hook', targetTrackId: 'track-keys', startBeat: 2 };
    const hookClip = { clipId: 'clip-hook' };
    const padsTrack = { trackId: 'track-pads' };

    it.each([
        [
            'make a pattern instance of Hook onto the Keys track at bar 3 beat 2',
            'createPatternInstance',
            atBeatTwo,
            startBeatOnly('bar 3', 'a bar position'),
        ],
        [
            'make a pattern instance of Hook onto the Keys track at beat 2 of bar 3',
            'createPatternInstance',
            atBeatTwo,
            startBeatOnly('bar 3', 'a bar position'),
        ],
        [
            'make a pattern instance of Hook onto the Keys track from beat 2 to beat 4',
            'createPatternInstance',
            atBeatTwo,
            startBeatOnly('beat 2 to beat 4', 'a range of beats'),
        ],
        [
            'make a pattern instance of Hook onto the Keys track at beat 2 after 3 seconds',
            'createPatternInstance',
            atBeatTwo,
            startBeatOnly('3 seconds', 'a clock time'),
        ],
        [
            'detach pattern instance Hook from bar 5 to bar 8',
            'detachPatternInstance',
            hookClip,
            cannotHonour('bar 5 to bar 8', 'a range of bars'),
        ],
        [
            'detach pattern instance Hook for the chorus only',
            'detachPatternInstance',
            hookClip,
            cannotHonour('chorus', 'a section or marker'),
        ],
        [
            'detach pattern instance Hook for two bars',
            'detachPatternInstance',
            hookClip,
            cannotHonour('two bars', 'a time phrase in words'),
        ],
        [
            'unfreeze the Pads track from bar 5 to bar 8',
            'unfreezeTrack',
            padsTrack,
            cannotHonour('bar 5 to bar 8', 'a range of bars'),
        ],
        ['unfreeze the Pads track after bar 8', 'unfreezeTrack', padsTrack, cannotHonour('bar 8', 'a bar position')],
        [
            'unfreeze the Pads track for the chorus only',
            'unfreezeTrack',
            padsTrack,
            cannotHonour('chorus', 'a section or marker'),
        ],
        [
            'unfreeze the Pads track for a couple of bars',
            'unfreezeTrack',
            padsTrack,
            cannotHonour('bars', 'a time phrase in words'),
        ],
        ['unfreeze the Pads track for 500 ms', 'unfreezeTrack', padsTrack, cannotHonour('500 ms', 'a clock time')],
    ])('refuses "%s" naming the phrase', (prompt, name, args, reason) => {
        const result = ground(name, args, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason }]);
    });

    it.each([
        ['reverse the selected clip from bar 5 to bar 8', 'bar 5 to bar 8', 'a range of bars'],
        ['reverse the selected clip after bar 8', 'bar 8', 'a bar position'],
        ['reverse the selected clip in the chorus', 'chorus', 'a section or marker'],
        ['reverse the selected clip from bar five to bar eight', 'bar', 'a time phrase in words'],
        ['reverse the last two bars of the selected clip', 'two bars', 'a time phrase in words'],
        ['reverse the second half of the selected clip', 'second half', 'a time phrase in words'],
        ['reverse the selected clip from the downbeat', 'downbeat', 'a time phrase in words'],
        ['reverse the last 2 seconds of the selected clip', '2 seconds', 'a clock time'],
    ])('refuses "%s" on the selected audio clip naming the phrase', (prompt, phrase, label) => {
        const result = ground('reverseClip', { clipId: 'clip-verse' }, prompt, 'clip-verse');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'reverseClip', reason: cannotHonour(phrase, label) }]);
    });
});

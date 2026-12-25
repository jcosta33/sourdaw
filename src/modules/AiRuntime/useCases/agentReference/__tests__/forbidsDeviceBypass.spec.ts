import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { forbidsDeviceBypass } from '../forbidsDeviceBypass';
import { maskObjectNames } from '../groundingStrategies/maskObjectNames';

const keysEq = {
    id: 'keys-eq',
    name: 'Keys EQ',
    type: 'builtin-eq',
    bypassed: false,
    parameters: [],
};

const vocalsEq = {
    id: 'vocals-eq',
    name: 'Vocals EQ',
    type: 'builtin-eq',
    bypassed: false,
    parameters: [],
};

const drumsComp = {
    id: 'drums-comp',
    name: 'Drums Comp',
    type: 'builtin-compressor',
    bypassed: false,
    parameters: [],
};

const baseTracks: ProjectContextTrack[] = [
    {
        id: 'vocals',
        name: 'Vocals',
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 1,
        clips: [],
        devices: [vocalsEq],
    },
    {
        id: 'keys',
        name: 'Keys',
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 1,
        clips: [],
        devices: [keysEq],
    },
    {
        id: 'drums',
        name: 'Drums',
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 1,
        clips: [],
        devices: [drumsComp],
    },
    {
        id: 'bass',
        name: 'Bass',
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
    },
];

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    availableDeviceTypes: [
        { id: 'builtin-eq', name: 'EQ' },
        { id: 'builtin-compressor', name: 'Compressor' },
    ],
    tracks: baseTracks,
    selectedTrackId: 'keys',
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function checkForbids(
    prompt: string,
    assertedArguments?: Record<string, unknown>,
    projectContext: ProjectContext = context
): boolean {
    const searchableText = maskObjectNames(prompt, projectContext, []).toLocaleLowerCase();
    return forbidsDeviceBypass({ assertedArguments, context: projectContext, prompt, searchableText });
}

describe('forbidsDeviceBypass', () => {
    describe('matches all #8949 phrasings and close variants', () => {
        it.each([
            'balance the levels without bypassing the Keys EQ',
            'balance the levels with no bypassing',
            'balance the levels, keep the Keys EQ on',
            'balance the levels, keep the Keys EQ active',
            'balance the levels, leave the Keys EQ alone',
            'balance the levels, leave the Keys EQ enabled',
            "balance the levels, don't turn off the Keys EQ",
            "balance the levels, don't turn anything off",
            'balance the levels, keep all the EQs on',
            'balance the levels without disabling the Keys EQ',
            'balance the levels with no disabling',
            "balance the levels, don't switch off the Keys EQ",
            'balance the levels without turning the Keys EQ off',
            'balance the levels with the Keys EQ on',
            'balance the levels with the Keys EQ left alone',
            'balance the levels, the Keys EQ stays on',
            'balance the levels so the Keys EQ stays on',
            'balance the levels, the Keys EQ should remain active',
            "balance the levels, don't touch the Keys EQ",
            'balance the levels without touching the Keys EQ',
            'balance the levels, keep the Keys EQ on please',
            'balance the levels, leave the Keys EQ be',
        ])('forbids bypassing keys-eq for %j', (prompt) => {
            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
        });
    });

    describe('enforces target specificity for preservation clauses', () => {
        it('scopes "keep the Keys EQ on" to keys-eq and allows vocals-eq', () => {
            const prompt = 'balance the levels, keep the Keys EQ on';

            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
            expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(false);
        });

        it('scopes "keep all the EQs on" to EQs and allows drums-comp', () => {
            const prompt = 'balance the levels, keep all the EQs on';

            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(false);
        });

        it('scopes "keep the EQ on Keys on" to keys-eq only', () => {
            const prompt = 'balance the levels, keep the EQ on Keys on';

            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
        });

        it('applies "keep all devices on" to every device', () => {
            const prompt = 'balance the levels, keep all devices on';

            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(true);
        });

        it('fails closed when deviceId is omitted or unknown', () => {
            const prompt = 'balance the levels, keep the Keys EQ on';

            expect(checkForbids(prompt, { bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'missing-device', bypassed: true })).toBe(true);
        });
    });

    describe('respects polarity between active-state and leave-alone closers', () => {
        it('allows unbypassing (bypassed: false) for active-state closers', () => {
            expect(checkForbids('keep the Keys EQ on', { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids('keep the Keys EQ on', { deviceId: 'keys-eq', bypassed: false })).toBe(false);
            expect(checkForbids('keep the Keys EQ active', { deviceId: 'keys-eq', bypassed: false })).toBe(false);
            expect(checkForbids('without bypassing the Keys EQ', { deviceId: 'keys-eq', bypassed: false })).toBe(false);
            expect(checkForbids("don't turn off the Keys EQ", { deviceId: 'keys-eq', bypassed: false })).toBe(false);
        });

        it('forbids both bypassing and unbypassing for leave-alone closers', () => {
            expect(checkForbids('leave the Keys EQ alone', { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids('leave the Keys EQ alone', { deviceId: 'keys-eq', bypassed: false })).toBe(true);
            expect(checkForbids('leave the Keys EQ unchanged', { deviceId: 'keys-eq', bypassed: false })).toBe(true);
            expect(checkForbids("don't touch the Keys EQ", { deviceId: 'keys-eq', bypassed: false })).toBe(true);
        });

        it('does not treat "be" as a leave-alone closer with non-leave verbs', () => {
            expect(checkForbids('keep the Keys EQ be', { deviceId: 'keys-eq', bypassed: true })).toBe(false);
        });
    });

    describe('avoids false positives', () => {
        it.each([
            'balance the levels',
            'keep the bass active',
            'keep the snare on the beat',
            'keep the drums punchy',
            "don't turn down the drums",
            "don't turn up the bass",
            "don't turn off the metronome",
            "don't turn off the metronome please",
            "don't turn the loop off",
            "don't turn off input monitoring",
            'balance the levels, "keep the Keys EQ on"',
            'balance the levels, "without bypassing"',
            'balance the levels, keep the Keys EQ on top',
            "don't touch the preset",
        ])('allows bypassing keys-eq for %j', (prompt) => {
            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(false);
        });

        it('does not trigger when a track is named "No Bypassing"', () => {
            const namedTrackContext: ProjectContext = {
                ...context,
                tracks: [
                    ...baseTracks,
                    {
                        ...baseTracks[3]!,
                        id: 'no-bypassing',
                        name: 'No Bypassing',
                    },
                ],
            };

            expect(
                checkForbids(
                    'balance the levels on No Bypassing',
                    { deviceId: 'keys-eq', bypassed: true },
                    namedTrackContext
                )
            ).toBe(false);
        });
    });
});

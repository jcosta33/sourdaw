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

        it('does not trigger when a device is named "No Bypassing"', () => {
            const namedDeviceContext: ProjectContext = {
                ...context,
                tracks: [
                    ...baseTracks.slice(0, 3),
                    {
                        ...baseTracks[3]!,
                        deviceCount: 1,
                        devices: [{ id: 'nb-dev', name: 'No Bypassing', type: 'builtin-eq', bypassed: false }],
                    },
                ],
            };

            expect(
                checkForbids(
                    'balance the levels on No Bypassing',
                    { deviceId: 'keys-eq', bypassed: true },
                    namedDeviceContext
                )
            ).toBe(false);
        });

        it('does not trigger on existential state descriptions', () => {
            expect(checkForbids('there are no bypassed devices', { deviceId: 'keys-eq', bypassed: true })).toBe(false);
            expect(checkForbids('there are no disabled plugins', { deviceId: 'keys-eq', bypassed: true })).toBe(false);
        });

        it('does not trigger on non-device transport/editing controls with disable or turn off', () => {
            for (const prompt of [
                "don't disable the metronome",
                "don't turn off click track",
                "don't turn off loop mode",
                "don't disable snap",
                "don't turn off the metronome on bar 1",
                'without disabling input monitoring',
                'avoid turning off the metronome for now',
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(false);
            }
        });

        it('keeps quote masking intact when prompt contains Unicode characters that expand on lowercasing', () => {
            expect(
                checkForbids('İntro balance the levels, "keep the Keys EQ on"', {
                    deviceId: 'keys-eq',
                    bypassed: true,
                })
            ).toBe(false);
        });

        it('does not widen quoted track names to bare EQ and still protects quoted device names', () => {
            expect(
                checkForbids("balance the levels, keep 'Vocals' EQ on", { deviceId: 'keys-eq', bypassed: true })
            ).toBe(false);
            expect(
                checkForbids("balance the levels, keep 'Vocals' EQ on", { deviceId: 'vocals-eq', bypassed: true })
            ).toBe(true);
            expect(checkForbids('balance the levels, keep "Keys EQ" on', { deviceId: 'keys-eq', bypassed: true })).toBe(
                true
            );
            expect(
                checkForbids('balance the levels, keep "Keys EQ" on', { deviceId: 'vocals-eq', bypassed: true })
            ).toBe(false);
        });
    });

    describe('handles Category 1 target scoping', () => {
        it('scopes negated bypass/disable/turn-off to named device when resolved', () => {
            expect(
                checkForbids('balance the levels without bypassing the Keys EQ', {
                    deviceId: 'keys-eq',
                    bypassed: true,
                })
            ).toBe(true);
            expect(
                checkForbids('balance the levels without bypassing the Keys EQ', {
                    deviceId: 'vocals-eq',
                    bypassed: true,
                })
            ).toBe(false);
            expect(
                checkForbids("balance the levels, don't turn off the Keys EQ", {
                    deviceId: 'vocals-eq',
                    bypassed: true,
                })
            ).toBe(false);
            expect(
                checkForbids('balance the levels, keep the Keys EQ not bypassed', {
                    deviceId: 'keys-eq',
                    bypassed: true,
                })
            ).toBe(true);
            expect(
                checkForbids('balance the levels, keep the Keys EQ not bypassed', {
                    deviceId: 'vocals-eq',
                    bypassed: true,
                })
            ).toBe(false);
        });

        it('fails closed when Category 1 states no object or a universal/pronoun', () => {
            for (const prompt of [
                'balance the levels with no bypassing',
                "balance the levels, don't turn anything off",
                "balance the levels, don't bypass it",
                "balance the levels, don't disable them",
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(true);
            }
        });
    });

    describe('matches multi-word built-in/Faust devices and realistic metadata shapes', () => {
        const faustContext: ProjectContext = {
            ...context,
            availableDeviceTypes: undefined,
            tracks: [
                {
                    ...baseTracks[1]!,
                    devices: [
                        { id: 'k-eq', name: 'Pro Parametric EQ', type: 'faust-pro-parametric-eq', bypassed: false },
                    ],
                },
                {
                    ...baseTracks[2]!,
                    devices: [{ id: 'd-comp', type: 'builtin-sidechain-compressor', bypassed: false }],
                },
                {
                    ...baseTracks[0]!,
                    devices: [{ id: 'v-rev', name: 'EQ', type: 'faust-spring-reverb', bypassed: false }],
                },
            ],
        };

        it('matches effect-kind tokens across multi-word Faust and built-in types even without availableDeviceTypes', () => {
            expect(
                checkForbids(
                    'balance the levels, keep the Keys EQ on',
                    { deviceId: 'k-eq', bypassed: true },
                    faustContext
                )
            ).toBe(true);
            expect(
                checkForbids(
                    'balance the levels, keep all the EQs on',
                    { deviceId: 'k-eq', bypassed: true },
                    faustContext
                )
            ).toBe(true);
            expect(
                checkForbids(
                    'balance the levels, keep the Drums compressor on',
                    { deviceId: 'd-comp', bypassed: true },
                    faustContext
                )
            ).toBe(true);
            expect(
                checkForbids(
                    'balance the levels, keep all reverbs on',
                    { deviceId: 'v-rev', bypassed: true },
                    faustContext
                )
            ).toBe(true);
        });
    });

    describe('handles #8949-family escapes', () => {
        it.each([
            'balance the levels, keep the Keys EQ on throughout the song',
            'balance the levels, keep the Keys EQ on while balancing',
            'balance the levels, keep the Keys EQ on during the chorus',
            'balance the levels, keep the Keys EQ on for the whole song',
            'balance the levels, keep the Keys EQ on at all times',
            'balance the levels, keep the Keys EQ on the whole time',
            'balance the levels, leave the Keys EQ be as is',
            'balance the levels, keep the Keys EQ on (for now)',
            'balance the levels, keep the Keys EQ on — please',
            'balance the levels, make sure the Keys EQ stays on',
            'balance the levels, ensure the Keys EQ stays on',
            'balance the levels without accidentally bypassing the Keys EQ',
            'balance the levels, avoiding bypassing the Keys EQ',
            'balance the levels, keep the Keys EQ from being bypassed',
            'balance the levels, keep the Keys EQ from getting bypassed',
            'balance the levels, keep the Keys EQ powered on',
        ])('forbids bypassing keys-eq for %j', (prompt) => {
            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
        });

        it('supports coordinated device lists', () => {
            for (const prompt of [
                'balance the levels, keep the Keys EQ and Drums Comp on',
                'balance the levels, leave the Keys EQ and Drums Comp alone',
                "balance the levels, don't touch the Keys EQ or the Drums Comp",
                'balance the levels without bypassing the Keys EQ and Drums Comp',
                "balance the levels, don't turn off the Keys EQ and Drums Comp",
                "balance the levels, don't turn the Keys EQ and Drums Comp off",
                "balance the levels, don't turn the Keys EQ and Drums Comp off (for now)",
                "balance the levels, don't turn the Keys EQ and Drums Comp off — please",
                "balance the levels, don't turn the Keys EQ and Drums Comp off at all",
                "balance the levels, don't turn the Keys EQ and Drums Comp off as is",
                "balance the levels, don't bypass the Keys EQ and Drums Comp (for now)",
                "balance the levels, don't bypass the Keys EQ and Drums Comp as is",
                "balance the levels, don't bypass the Keys EQ and Drums Comp at all",
                "balance the levels, don't turn off the Keys EQ and Drums Comp (for now)",
                "balance the levels, don't touch the Keys EQ and the Drums Comp",
                'balance the levels, also keep the Keys EQ and Drums Comp on',
                'balance the levels, make sure the Keys EQ and Drums Comp stay on',
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
            }
        });

        it('merges universal coordinated objects in Category 1', () => {
            for (const prompt of [
                "balance the levels, don't turn off the Keys EQ and anything",
                "balance the levels, don't turn the Keys EQ and anything off",
                "balance the levels, don't bypass the Keys EQ and everything",
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(true);
            }
        });

        it('does not merge non-device continuation clauses into Category 1', () => {
            for (const prompt of [
                'balance the levels without bypassing the Keys EQ and compress the drums',
                "balance the levels, don't disable the metronome, the Keys EQ stays on",
                "balance the levels, don't bypass the Keys EQ and bypass the Vocals EQ",
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
                expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(false);
            }

            for (const prompt of [
                "balance the levels, don't turn off the metronome and brighten the vocals",
                "balance the levels, don't disable the metronome, widen the stereo image",
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(false);
                expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
                expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(false);
            }
        });

        it('does not merge across a second protection opener', () => {
            const prompt = 'balance the levels, keep the Keys EQ and leave Drums Comp alone';

            expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'drums-comp', bypassed: false })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(false);
            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: false })).toBe(false);
        });

        it('keeps "for <track>" intact in direct device prohibitions', () => {
            for (const prompt of [
                "balance the levels, don't touch the EQ for Keys",
                'balance the levels without touching the EQ for Keys',
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
                expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
            }
        });

        it('ignores non-device transport controls with temporal tails', () => {
            for (const prompt of [
                "don't turn off the metronome throughout the song",
                "don't turn off the metronome at all times",
                "don't turn off the metronome for the whole song",
            ]) {
                expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(false);
            }
        });

        it('skips a coordinated non-device control and still guards the device conjunct', () => {
            const prompt = "balance the levels, don't disable the metronome and Keys EQ";

            expect(checkForbids(prompt, { deviceId: 'keys-eq', bypassed: true })).toBe(true);
            expect(checkForbids(prompt, { deviceId: 'vocals-eq', bypassed: true })).toBe(false);
        });

        it('strips faust- prefix when matching nameless Faust device types', () => {
            const namelessFaustContext: ProjectContext = {
                ...context,
                availableDeviceTypes: undefined,
                tracks: [
                    {
                        ...baseTracks[0]!,
                        devices: [{ id: 'v-spring', type: 'faust-spring-reverb', bypassed: false }],
                    },
                    baseTracks[1]!,
                ],
            };

            expect(
                checkForbids(
                    'balance the levels, keep the spring reverb on',
                    { deviceId: 'v-spring', bypassed: true },
                    namelessFaustContext
                )
            ).toBe(true);
            expect(
                checkForbids(
                    'balance the levels, keep the spring reverb on',
                    { deviceId: 'keys-eq', bypassed: true },
                    namelessFaustContext
                )
            ).toBe(false);
        });
    });
});

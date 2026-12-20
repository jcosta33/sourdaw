import { describe, expect, it } from 'vitest';

import { nextUp } from '#/helpers/__tests__/floatSteps';
import { getBuiltinPlugins } from '#/modules/Arrangement/useCases';
import { acceptsSidechainInput } from '#/modules/AudioEngine/useCases';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeDeviceToolCall, deviceActionNames, deviceStrategyRegistry } from '../deviceStrategy';
import { bridgeRoutingToolCall, routingActionNames, routingStrategyRegistry } from '../routingStrategy';
import { bridgeTrackToolCall, trackActionNames, trackStrategyRegistry } from '../trackStrategy';

const projectContext: ProjectContext = {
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
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
    tracks: [
        {
            id: 'track-vox',
            name: 'Vox',
            kind: 'audio',
            muted: false,
            soloed: false,
            soloSafe: false,
            armed: false,
            gain: 1,
            pan: 0,
            automationMode: 'read',
            clipCount: 0,
            deviceCount: 0,
            clips: [],
            devices: [],
        },
    ],
};

const folderContext: ProjectContext = {
    ...projectContext,
    tracks: [...projectContext.tracks, { ...projectContext.tracks[0]!, id: 'track-drums-folder', kind: 'folder' }],
};

const foreignCall = { name: 'addMarker', arguments: { beat: 0, name: 'Intro' } };

describe('trackStrategy', () => {
    it('registers exactly the exported track action names', () => {
        expect(new Set(trackStrategyRegistry.keys())).toEqual(new Set(trackActionNames));
    });

    it('returns null for a name owned by another family', () => {
        expect(bridgeTrackToolCall({ call: foreignCall, context: projectContext, index: 0 })).toBeNull();
    });

    it('reproduces the addTrack rejection reason for an unsupported kind', () => {
        expect(
            bridgeTrackToolCall({
                call: { name: 'addTrack', arguments: { name: 'New Bus', kind: 'bus' } },
                context: projectContext,
                index: 2,
            })
        ).toEqual({
            index: 2,
            name: 'addTrack',
            reason: 'Expected an optional safe name and one of audio, midi, or folder',
        });
    });

    it('leaves a nameless track for the owner to name and still refuses an unsafe or non-string name', () => {
        expect(
            bridgeTrackToolCall({
                call: { name: 'addTrack', arguments: { kind: 'midi' } },
                context: projectContext,
                index: 0,
            })
        ).toEqual({ type: 'addTrack', payload: { kind: 'midi', select: false } });
        for (const name of [42, '', '<b>Lead</b>']) {
            expect(
                bridgeTrackToolCall({
                    call: { name: 'addTrack', arguments: { name, kind: 'midi' } },
                    context: projectContext,
                    index: 1,
                })
            ).toEqual({
                index: 1,
                name: 'addTrack',
                reason: 'Expected an optional safe name and one of audio, midi, or folder',
            });
        }
    });

    describe('display edits', () => {
        const bridge = (name: string, args: Record<string, unknown>, context = folderContext) =>
            bridgeTrackToolCall({ call: { name, arguments: args }, context, index: 0 });

        it('bridges fold and height to their payloads', () => {
            expect(bridge('foldTrack', { trackId: 'track-drums-folder', folded: true })).toEqual({
                type: 'foldTrack',
                payload: { trackId: 'track-drums-folder', folded: true },
            });
            expect(bridge('setTrackHeight', { trackId: 'track-vox', height: 120 })).toEqual({
                type: 'setTrackHeight',
                payload: { trackId: 'track-vox', height: 120 },
            });
        });

        it('bridges hide and show to their payloads', () => {
            expect(bridge('hideTrack', { trackId: 'track-vox', hidden: true })).toEqual({
                type: 'hideTrack',
                payload: { trackId: 'track-vox', hidden: true },
            });
            expect(bridge('hideTrack', { trackId: 'track-drums-folder', hidden: false })).toEqual({
                type: 'hideTrack',
                payload: { trackId: 'track-drums-folder', hidden: false },
            });
        });

        const masterContext: ProjectContext = {
            ...folderContext,
            tracks: [...folderContext.tracks, { ...folderContext.tracks[0]!, id: 'master', kind: 'master' }],
        };

        it('bridges disable and enable to their payloads', () => {
            expect(bridge('disableTrack', { trackId: 'track-vox', disabled: true })).toEqual({
                type: 'disableTrack',
                payload: { trackId: 'track-vox', disabled: true },
            });
            expect(bridge('disableTrack', { trackId: 'track-drums-folder', disabled: false })).toEqual({
                type: 'disableTrack',
                payload: { trackId: 'track-drums-folder', disabled: false },
            });
        });

        it('bridges notes to their payload, including empty notes and notes of exactly the limit', () => {
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: 'Re-record the bridge' })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: 'Re-record the bridge' },
            });
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: '' })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: '' },
            });
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: 'x'.repeat(2000) })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: 'x'.repeat(2000) },
            });
        });

        it('rejects disabling the master track', () => {
            expect(bridge('disableTrack', { trackId: 'master', disabled: true }, masterContext)).toEqual({
                index: 0,
                name: 'disableTrack',
                reason: 'Expected an available non-master trackId and boolean disabled value',
            });
        });

        const FOLD_REASON = 'Expected an available folder trackId and boolean folded value';
        const HIDE_REASON = 'Expected an available trackId and boolean hidden value';
        const HEIGHT_REASON = 'Expected an available trackId and a height from 30 through 300';
        const DISABLE_REASON = 'Expected an available non-master trackId and boolean disabled value';
        const NOTES_REASON = 'Expected an available trackId and notes text of at most 2000 characters';

        it.each([
            ['disableTrack', { trackId: 'ghost', disabled: true }, DISABLE_REASON],
            ['disableTrack', { trackId: 'track-vox', disabled: 'yes' }, DISABLE_REASON],
            ['disableTrack', { trackId: 'track-vox' }, DISABLE_REASON],
            ['setTrackNotes', { trackId: 'ghost', notes: 'x' }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: 5 }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox' }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: 'x'.repeat(2001) }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: 'x', expectedNotes: 'y' }, NOTES_REASON],
            ['hideTrack', { trackId: 'ghost', hidden: true }, HIDE_REASON],
            ['hideTrack', { trackId: 'track-vox', hidden: 'yes' }, HIDE_REASON],
            ['hideTrack', { trackId: 'track-vox' }, HIDE_REASON],
            ['hideTrack', { trackId: 'track-vox', hidden: true, expectedHidden: false }, HIDE_REASON],
            ['foldTrack', { trackId: 'track-vox', folded: true }, FOLD_REASON],
            ['foldTrack', { trackId: 'ghost', folded: true }, FOLD_REASON],
            ['foldTrack', { trackId: 'track-drums-folder', folded: 'yes' }, FOLD_REASON],
            ['foldTrack', { trackId: 'track-drums-folder', folded: true, extra: 1 }, FOLD_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: 29 }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: 301 }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'ghost', height: 100 }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: Number.NaN }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: '100' }, HEIGHT_REASON],
        ])('rejects %s with %j', (name, args, reason) => {
            expect(bridge(name, args)).toEqual({ index: 0, name, reason });
        });
    });
});

describe('routingStrategy', () => {
    it('registers exactly the exported routing action names', () => {
        expect(new Set(routingStrategyRegistry.keys())).toEqual(new Set(routingActionNames));
    });

    it('returns null for a name owned by another family', () => {
        expect(
            bridgeRoutingToolCall({
                acceptsSidechainInput,
                call: foreignCall,
                context: projectContext,
                index: 0,
                sidechainRouteDeviceAdmissions: [],
            })
        ).toBeNull();
    });

    it('reproduces the createBus rejection reason for an empty name', () => {
        expect(
            bridgeRoutingToolCall({
                acceptsSidechainInput,
                call: { name: 'createBus', arguments: { name: '' } },
                context: projectContext,
                index: 4,
                sidechainRouteDeviceAdmissions: [],
            })
        ).toEqual({
            index: 4,
            name: 'createBus',
            reason: 'Expected only a non-empty bus name no longer than 120 characters without framing or control characters',
        });
    });
});

describe('deviceStrategy', () => {
    it('registers exactly the exported device action names', () => {
        expect(new Set(deviceStrategyRegistry.keys())).toEqual(new Set(deviceActionNames));
    });

    it('returns null for a name owned by another family', () => {
        expect(
            bridgeDeviceToolCall({ call: foreignCall, context: projectContext, index: 0, sectionSignatures: [] })
        ).toBeNull();
    });

    it('reproduces the removeDevice rejection reason for a missing deviceId', () => {
        expect(
            bridgeDeviceToolCall({
                call: { name: 'removeDevice', arguments: { deviceId: 'missing-device' } },
                context: projectContext,
                index: 6,
                sectionSignatures: [],
            })
        ).toEqual({
            index: 6,
            name: 'removeDevice',
            reason: 'Expected one existing deviceId',
        });
    });
});

// ── Untested-guard pins (issue #4110) ───────────────────────────────────
//
// Each case crosses exactly one guard: the rejected input differs from an
// accepted twin only in the guarded property, and the exact rejection text the
// branch emits is asserted. Weakening or removing any guard turns its twin
// green and leaves the rejecting case red.

const guardContext: ProjectContext = {
    ...projectContext,
    availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
    tracks: [
        {
            ...projectContext.tracks[0]!,
            id: 'track-vox',
            name: 'Vox',
            sends: [{ busId: 'bus-drums', level: 0.5, preFader: false }],
            devices: [
                {
                    id: 'device-vox-eq',
                    name: 'Vox EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameters: [
                        { id: 'mix', name: 'Mix', type: 'float', value: 0.5, minValue: 0, maxValue: 1, unit: '%' },
                    ],
                },
            ],
        },
        { ...projectContext.tracks[0]!, id: 'bus-drums', name: 'Drum Bus', kind: 'bus' },
        { ...projectContext.tracks[0]!, id: 'bus-empty', name: 'Empty Bus', kind: 'bus' },
        { ...projectContext.tracks[0]!, id: 'master', name: 'Master', kind: 'master' },
        {
            ...projectContext.tracks[0]!,
            id: 'track-gtr',
            name: 'Guitar',
            devices: [
                { id: 'device-gtr-comp', name: 'Compressor', type: 'builtin-sidechain-compressor', bypassed: false },
            ],
        },
        {
            ...projectContext.tracks[0]!,
            id: 'track-frozen',
            name: 'Frozen Print',
            frozen: true,
            devices: [
                {
                    id: 'device-frozen-eq',
                    name: 'Frozen EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameters: [
                        { id: 'mix', name: 'Mix', type: 'float', value: 0.5, minValue: 0, maxValue: 1, unit: '%' },
                    ],
                },
            ],
        },
    ],
};

const bridgeCall = (name: string, args: Record<string, unknown>, index = 0): unknown => {
    const track = bridgeTrackToolCall({ call: { name, arguments: args }, context: guardContext, index });
    if (track !== null) {
        return track;
    }
    const routing = bridgeRoutingToolCall({
        acceptsSidechainInput,
        call: { name, arguments: args },
        context: guardContext,
        index,
        sidechainRouteDeviceAdmissions: [],
    });
    if (routing !== null) {
        return routing;
    }
    return bridgeDeviceToolCall({
        call: { name, arguments: args },
        context: guardContext,
        index,
        sectionSignatures: [],
    });
};

describe('track, routing, and device strategy guards (issue #4110)', () => {
    const expectAccepted = (name: string, args: Record<string, unknown>, expected: unknown) => {
        expect(bridgeCall(name, args)).toEqual(expected);
    };

    const expectRejected = (name: string, args: Record<string, unknown>, reason: string, index = 0) => {
        expect(bridgeCall(name, args, index)).toEqual({ index, name, reason });
    };

    it('setTrackGain rejects a negative gain while accepting the zero lower bound', () => {
        expectAccepted(
            'setTrackGain',
            { trackId: 'track-vox', gain: 0 },
            {
                type: 'setTrackGain',
                payload: { trackId: 'track-vox', gain: 0 },
            }
        );
        expectRejected(
            'setTrackGain',
            { trackId: 'track-vox', gain: -0.01 },
            `Expected an available trackId and finite gain from 0 through ${String(FADER_MAX_GAIN)}`
        );
    });

    it('setTrackGain names the level law reason for a level outside the fader range', () => {
        const ceilingReason = "9.5 dB is above this control's ceiling of 6.0 dB";
        const name = 'setTrackGain';
        expect(bridgeCall(name, { trackId: 'track-vox', gainDb: 9.5 })).toEqual({
            index: 0,
            name,
            reason: ceilingReason,
        });
        expect(bridgeCall(name, { trackId: 'track-vox', gain: 3 })).toEqual({ index: 0, name, reason: ceilingReason });
        expect(bridgeCall(name, { trackId: 'track-vox', gainDb: -70 })).toEqual({
            index: 0,
            name,
            reason: "-70.0 dB is below this control's floor of -60.0 dB",
        });
        expect(bridgeCall(name, { trackId: 'missing', gainDb: 9.5 })).toEqual({
            index: 0,
            name,
            reason: ceilingReason,
        });
    });

    it('setTrackGain names the ceiling for a linear gain one ulp above the fader maximum', () => {
        const name = 'setTrackGain';
        expect(bridgeCall(name, { trackId: 'track-vox', gain: nextUp(FADER_MAX_GAIN) })).toEqual({
            index: 0,
            name,
            reason: "A level just above this control's ceiling of 6.0 dB",
        });
    });

    it('setTrackGain keeps the generic text for a malformed call with an in-range or absent level', () => {
        const name = 'setTrackGain';
        const reason = `Expected an available trackId and finite gain from 0 through ${String(FADER_MAX_GAIN)}`;
        expect(bridgeCall(name, { trackId: 'missing', gainDb: -6 })).toEqual({ index: 0, name, reason });
        expect(bridgeCall(name, { trackId: 'track-vox' })).toEqual({ index: 0, name, reason });
        expect(bridgeCall(name, { trackId: 'track-vox', gain: 0.5, gainDb: 20 })).toEqual({ index: 0, name, reason });
        expect(bridgeCall(name, { trackId: 'missing', gain: FADER_MAX_GAIN })).toEqual({ index: 0, name, reason });
        // A relative change has no level to start from on a missing track; resolved from unity it
        // would read as a 12 dB ceiling refusal that blames the level for a missing track.
        expect(bridgeCall(name, { trackId: 'missing', deltaDb: 12 })).toEqual({ index: 0, name, reason });
        expect(bridgeCall(name, { trackId: 'track-vox', gainDb: -6 })).toEqual({
            type: 'setTrackGain',
            payload: expect.objectContaining({ trackId: 'track-vox' }),
        });
    });

    it('setTrackPan rejects an above-50 pan while accepting the 50 upper bound', () => {
        expectAccepted(
            'setTrackPan',
            { trackId: 'track-vox', pan: 50 },
            {
                type: 'setTrackPan',
                payload: { trackId: 'track-vox', pan: 50 },
            }
        );
        expectRejected(
            'setTrackPan',
            { trackId: 'track-vox', pan: 51 },
            'Expected an available trackId and finite pan from -50 through 50'
        );
    });

    it('renameTrack rejects unexpected keys while accepting the exact-argument rename of an existing track', () => {
        expectAccepted(
            'renameTrack',
            { trackId: 'track-vox', name: 'Voice' },
            {
                type: 'renameTrack',
                payload: { trackId: 'track-vox', name: 'Voice' },
            }
        );
        expectRejected(
            'renameTrack',
            { trackId: 'track-vox', name: 'Voice', select: true },
            'Expected an available trackId and name'
        );
    });

    it('setSend rejects unexpected keys while accepting the exact-argument send update', () => {
        expectAccepted(
            'setSend',
            { trackId: 'track-vox', busId: 'bus-drums', level: 0.25 },
            {
                type: 'setSend',
                payload: {
                    trackId: 'track-vox',
                    busId: 'bus-drums',
                    level: 0.25,
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            }
        );
        expectRejected(
            'setSend',
            { trackId: 'track-vox', busId: 'bus-drums', level: 0.25, preFader: true },
            'Expected an available source track, distinct bus track, and finite level from 0 through 1'
        );
    });

    it('setSend rejects a level above 1 while accepting the 1 upper bound', () => {
        expectAccepted(
            'setSend',
            { trackId: 'track-vox', busId: 'bus-drums', level: 1 },
            {
                type: 'setSend',
                payload: {
                    trackId: 'track-vox',
                    busId: 'bus-drums',
                    level: 1,
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            }
        );
        expectRejected(
            'setSend',
            { trackId: 'track-vox', busId: 'bus-drums', level: 1.01 },
            "0.1 dB is above this control's ceiling of 0.0 dB"
        );
    });

    it('setSend and addSend name the level law reason for a level outside the send range', () => {
        const rows = [
            [
                'setSend',
                { trackId: 'track-vox', busId: 'bus-drums', levelDb: 3 },
                "3.0 dB is above this control's ceiling of 0.0 dB",
            ],
            [
                'addSend',
                { trackId: 'track-vox', busId: 'bus-empty', levelDb: 3 },
                "3.0 dB is above this control's ceiling of 0.0 dB",
            ],
            [
                'setSend',
                { trackId: 'track-vox', busId: 'bus-drums', levelDb: -70 },
                "-70.0 dB is below this control's floor of -60.0 dB",
            ],
        ] as const;
        const results = rows.map(([name, args]) => bridgeCall(name, args));
        expect(results).toEqual(rows.map(([name, , reason]) => ({ index: 0, name, reason })));
    });

    it('keeps the generic send text when the level is in range or absent', () => {
        const setSendReason =
            'Expected an available source track, distinct bus track, and finite level from 0 through 1';
        const addSendReason =
            'Expected an available source, a distinct bus without an existing send, and a finite level from 0 through 1';
        const results = [
            bridgeCall('setSend', { trackId: 'track-vox', busId: 'bus-drums', levelDb: -6, preFader: true }),
            bridgeCall('setSend', { trackId: 'track-vox', busId: 'bus-drums' }),
            bridgeCall('addSend', { trackId: 'track-vox', busId: 'master', levelDb: -6 }),
        ];
        expect(results).toEqual([
            { index: 0, name: 'setSend', reason: setSendReason },
            { index: 0, name: 'setSend', reason: setSendReason },
            { index: 0, name: 'addSend', reason: addSendReason },
        ]);
    });

    it('addSend treats a master target as non-bus while accepting a distinct bus', () => {
        expectAccepted(
            'addSend',
            { trackId: 'track-vox', busId: 'bus-empty', level: 0.5 },
            {
                type: 'addSend',
                payload: { trackId: 'track-vox', busId: 'bus-empty', level: 0.5, expectedAbsent: true },
            }
        );
        expectRejected(
            'addSend',
            { trackId: 'track-vox', busId: 'master', level: 0.5 },
            'Expected an available source, a distinct bus without an existing send, and a finite level from 0 through 1'
        );
    });

    it('addSidechainRoute rejects a self route while accepting two distinct routable tracks', () => {
        expectAccepted(
            'addSidechainRoute',
            { sourceTrackId: 'track-vox', targetTrackId: 'track-gtr' },
            {
                type: 'addSidechainRoute',
                // The track's single supported sidechain device is auto-selected;
                // the payload omits the id when the provider named none.
                payload: { sourceTrackId: 'track-vox', targetTrackId: 'track-gtr' },
            }
        );
        expectRejected(
            'addSidechainRoute',
            { sourceTrackId: 'track-vox', targetTrackId: 'track-vox' },
            'Expected two distinct routable source and target tracks'
        );
    });

    it('addDevice rejects unexpected keys while accepting the exact-argument device add', () => {
        expectAccepted(
            'addDevice',
            { trackId: 'track-vox', deviceType: 'builtin-eq' },
            {
                type: 'addDevice',
                payload: { trackId: 'track-vox', deviceType: 'builtin-eq' },
            }
        );
        expectRejected(
            'addDevice',
            { trackId: 'track-vox', deviceType: 'builtin-eq', afterDeviceId: 'device-nope' },
            'Expected a non-frozen device-capable track, one platform-available built-in device type, and an optional anchor device on that track'
        );
    });

    it('addDevice rejects a frozen track while accepting the same call on a thawed track', () => {
        expectRejected(
            'addDevice',
            { trackId: 'track-frozen', deviceType: 'builtin-eq' },
            'Expected a non-frozen device-capable track, one platform-available built-in device type, and an optional anchor device on that track'
        );
    });

    it('removeDevice rejects unexpected keys while accepting the exact-argument removal', () => {
        expectAccepted(
            'removeDevice',
            { deviceId: 'device-vox-eq' },
            {
                type: 'removeDevice',
                payload: { deviceId: 'device-vox-eq' },
            }
        );
        expectRejected('removeDevice', { deviceId: 'device-vox-eq', force: true }, 'Expected one existing deviceId');
    });

    it('setDeviceParameter rejects unexpected keys while accepting the exact-argument parameter set', () => {
        expectAccepted(
            'setDeviceParameter',
            { deviceId: 'device-vox-eq', paramId: 'mix', value: 0.3 },
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'device-vox-eq',
                    paramId: 'mix',
                    value: 0.3,
                    valueUnit: '%',
                    expectedTrackId: 'track-vox',
                    expectedDeviceType: 'builtin-eq',
                    expectedDeviceIds: ['device-vox-eq'],
                    expectedValue: 0.5,
                    expectedTrackFrozen: false,
                },
            }
        );
        expectRejected(
            'setDeviceParameter',
            { deviceId: 'device-vox-eq', paramId: 'mix', value: 0.3, ramp: false },
            'Expected an available device parameter and finite value'
        );
    });

    it('setDeviceParameter refuses a drum kit write to the retired gain and names level, while accepting level', () => {
        const kitDescriptor = getBuiltinPlugins().find((plugin) => plugin.id === 'builtin-drum-kit');
        if (!kitDescriptor) {
            throw new Error('Expected the builtin-drum-kit descriptor');
        }
        const kitContext: ProjectContext = {
            ...projectContext,
            tracks: [
                {
                    ...projectContext.tracks[0]!,
                    id: 'track-drums',
                    name: 'Drums',
                    kind: 'midi',
                    devices: [
                        {
                            id: 'device-kit',
                            name: 'Drum Kit',
                            type: 'builtin-drum-kit',
                            bypassed: false,
                            parameters: kitDescriptor.parameters.map(
                                ({ id, name, type, value, minValue, maxValue, unit }) => ({
                                    id,
                                    name,
                                    type,
                                    value,
                                    minValue,
                                    maxValue,
                                    unit,
                                })
                            ),
                        },
                    ],
                },
            ],
        };
        const bridgeKitCall = (args: Record<string, unknown>) =>
            bridgeDeviceToolCall({
                call: { name: 'setDeviceParameter', arguments: args },
                context: kitContext,
                index: 0,
                sectionSignatures: [],
            });

        expect(bridgeKitCall({ deviceId: 'device-kit', paramId: 'gain', value: 0.5 })).toEqual({
            index: 0,
            name: 'setDeviceParameter',
            reason: 'Device builtin-drum-kit declares no parameter "gain"; its parameters are: kit, level',
        });
        expect(bridgeKitCall({ deviceId: 'device-kit', paramId: 'level', value: -6 })).toMatchObject({
            type: 'setDeviceParameter',
            payload: { deviceId: 'device-kit', paramId: 'level', value: -6, valueUnit: 'dB' },
        });
    });

    it('setDeviceParameter rejects a frozen-track device while accepting the same call on a thawed track', () => {
        expectRejected(
            'setDeviceParameter',
            { deviceId: 'device-frozen-eq', paramId: 'mix', value: 0.3 },
            'Expected a descriptor-backed parameter value within project bounds'
        );
    });

    it('bypassDevice rejects unexpected keys while accepting the exact-argument bypass', () => {
        expectAccepted(
            'bypassDevice',
            { deviceId: 'device-vox-eq', bypassed: true },
            {
                type: 'bypassDevice',
                payload: { deviceId: 'device-vox-eq', bypassed: true },
            }
        );
        expectRejected(
            'bypassDevice',
            { deviceId: 'device-vox-eq', bypassed: true, momentary: false },
            'Expected an available deviceId and boolean bypassed value'
        );
    });
});

import { describe, expect, it } from 'vitest';

import { nextUp } from '#/helpers/__tests__/floatSteps';
import { getBuiltinPlugins } from '#/modules/Arrangement/useCases';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { bridgeCall, projectContext } from '../../../__tests__/trackRoutingDeviceFixture';
import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeDeviceToolCall } from '../deviceStrategy';

describe('track, routing, and device strategy guards (issue #4110)', () => {
    it('setTrackGain rejects a negative gain while accepting the zero lower bound', () => {
        expect(bridgeCall('setTrackGain', { trackId: 'track-vox', gain: 0 })).toEqual({
            type: 'setTrackGain',
            payload: { trackId: 'track-vox', gain: 0 },
        });
        expect(bridgeCall('setTrackGain', { trackId: 'track-vox', gain: -0.01 })).toEqual({
            index: 0,
            name: 'setTrackGain',
            reason: `Expected an available trackId and finite gain from 0 through ${String(FADER_MAX_GAIN)}`,
        });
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
        expect(bridgeCall('setTrackPan', { trackId: 'track-vox', pan: 50 })).toEqual({
            type: 'setTrackPan',
            payload: { trackId: 'track-vox', pan: 50 },
        });
        expect(bridgeCall('setTrackPan', { trackId: 'track-vox', pan: 51 })).toEqual({
            index: 0,
            name: 'setTrackPan',
            reason: 'Expected an available trackId and finite pan from -50 through 50',
        });
    });

    it('renameTrack rejects unexpected keys while accepting the exact-argument rename of an existing track', () => {
        expect(bridgeCall('renameTrack', { trackId: 'track-vox', name: 'Voice' })).toEqual({
            type: 'renameTrack',
            payload: { trackId: 'track-vox', name: 'Voice' },
        });
        expect(bridgeCall('renameTrack', { trackId: 'track-vox', name: 'Voice', select: true })).toEqual({
            index: 0,
            name: 'renameTrack',
            reason: 'Expected an available trackId and name',
        });
    });

    it('setSend rejects unexpected keys while accepting the exact-argument send update', () => {
        expect(bridgeCall('setSend', { trackId: 'track-vox', busId: 'bus-drums', level: 0.25 })).toEqual({
            type: 'setSend',
            payload: {
                trackId: 'track-vox',
                busId: 'bus-drums',
                level: 0.25,
                expectedLevel: 0.5,
                expectedPreFader: false,
            },
        });
        expect(
            bridgeCall('setSend', { trackId: 'track-vox', busId: 'bus-drums', level: 0.25, preFader: true })
        ).toEqual({
            index: 0,
            name: 'setSend',
            reason: 'Expected an available source track, distinct bus track, and finite level from 0 through 1',
        });
    });

    it('setSend rejects a level above 1 while accepting the 1 upper bound', () => {
        expect(bridgeCall('setSend', { trackId: 'track-vox', busId: 'bus-drums', level: 1 })).toEqual({
            type: 'setSend',
            payload: {
                trackId: 'track-vox',
                busId: 'bus-drums',
                level: 1,
                expectedLevel: 0.5,
                expectedPreFader: false,
            },
        });
        expect(bridgeCall('setSend', { trackId: 'track-vox', busId: 'bus-drums', level: 1.01 })).toEqual({
            index: 0,
            name: 'setSend',
            reason: "0.1 dB is above this control's ceiling of 0.0 dB",
        });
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
        expect(bridgeCall('addSend', { trackId: 'track-vox', busId: 'bus-empty', level: 0.5 })).toEqual({
            type: 'addSend',
            payload: { trackId: 'track-vox', busId: 'bus-empty', level: 0.5, expectedAbsent: true },
        });
        expect(bridgeCall('addSend', { trackId: 'track-vox', busId: 'master', level: 0.5 })).toEqual({
            index: 0,
            name: 'addSend',
            reason: 'Expected an available source, a distinct bus without an existing send, and a finite level from 0 through 1',
        });
    });

    it('addSidechainRoute rejects a self route while accepting two distinct routable tracks', () => {
        expect(bridgeCall('addSidechainRoute', { sourceTrackId: 'track-vox', targetTrackId: 'track-gtr' })).toEqual({
            type: 'addSidechainRoute',
            // The track's single supported sidechain device is auto-selected;
            // the payload omits the id when the provider named none.
            payload: { sourceTrackId: 'track-vox', targetTrackId: 'track-gtr' },
        });
        expect(bridgeCall('addSidechainRoute', { sourceTrackId: 'track-vox', targetTrackId: 'track-vox' })).toEqual({
            index: 0,
            name: 'addSidechainRoute',
            reason: 'Expected two distinct routable source and target tracks',
        });
    });

    it('addDevice rejects unexpected keys while accepting the exact-argument device add', () => {
        expect(bridgeCall('addDevice', { trackId: 'track-vox', deviceType: 'builtin-eq' })).toEqual({
            type: 'addDevice',
            payload: { trackId: 'track-vox', deviceType: 'builtin-eq' },
        });
        expect(
            bridgeCall('addDevice', { trackId: 'track-vox', deviceType: 'builtin-eq', afterDeviceId: 'device-nope' })
        ).toEqual({
            index: 0,
            name: 'addDevice',
            reason: 'Expected a non-frozen device-capable track, one platform-available built-in device type, and an optional anchor device on that track',
        });
    });

    it('addDevice rejects a frozen track while accepting the same call on a thawed track', () => {
        expect(bridgeCall('addDevice', { trackId: 'track-frozen', deviceType: 'builtin-eq' })).toEqual({
            index: 0,
            name: 'addDevice',
            reason: 'Expected a non-frozen device-capable track, one platform-available built-in device type, and an optional anchor device on that track',
        });
    });

    it('removeDevice rejects unexpected keys while accepting the exact-argument removal', () => {
        expect(bridgeCall('removeDevice', { deviceId: 'device-vox-eq' })).toEqual({
            type: 'removeDevice',
            payload: { deviceId: 'device-vox-eq' },
        });
        expect(bridgeCall('removeDevice', { deviceId: 'device-vox-eq', force: true })).toEqual({
            index: 0,
            name: 'removeDevice',
            reason: 'Expected one existing deviceId',
        });
    });

    it('setDeviceParameter rejects unexpected keys while accepting the exact-argument parameter set', () => {
        expect(bridgeCall('setDeviceParameter', { deviceId: 'device-vox-eq', paramId: 'mix', value: 0.3 })).toEqual({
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
        });
        expect(
            bridgeCall('setDeviceParameter', { deviceId: 'device-vox-eq', paramId: 'mix', value: 0.3, ramp: false })
        ).toEqual({
            index: 0,
            name: 'setDeviceParameter',
            reason: 'Expected an available device parameter and finite value',
        });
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
        expect(bridgeCall('setDeviceParameter', { deviceId: 'device-frozen-eq', paramId: 'mix', value: 0.3 })).toEqual({
            index: 0,
            name: 'setDeviceParameter',
            reason: 'Expected a descriptor-backed parameter value within project bounds',
        });
    });

    it('bypassDevice rejects unexpected keys while accepting the exact-argument bypass', () => {
        expect(bridgeCall('bypassDevice', { deviceId: 'device-vox-eq', bypassed: true })).toEqual({
            type: 'bypassDevice',
            payload: { deviceId: 'device-vox-eq', bypassed: true },
        });
        expect(bridgeCall('bypassDevice', { deviceId: 'device-vox-eq', bypassed: true, momentary: false })).toEqual({
            index: 0,
            name: 'bypassDevice',
            reason: 'Expected an available deviceId and boolean bypassed value',
        });
    });
});

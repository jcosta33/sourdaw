import { describe, expect, it } from 'vitest';

import { CLIP_MAX_GAIN, dbToGain, gainToDb } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';

import { type Clip, createTrack, type Track } from '../../models/Track';
import { projectTrackAction, trackProjectionByActionType } from '../projectTrackAction';

type RestoredTrackClipState = Extract<AppAction, { type: 'restoreTrackClipStates' }>['payload']['replacement'][number];

const base: Track = {
    ...createTrack({ id: 't', kind: 'midi', name: 'T' }),
    sends: [{ busId: 'bus', level: 0.5, preFader: false }],
};

function clipAt(id: string, gain: number): Clip {
    return {
        id,
        trackId: 't',
        name: id,
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain,
        color: '#000000',
        locked: false,
        muted: false,
    };
}

function project(actions: readonly AppAction[]): Track {
    const track = structuredClone(base);
    for (const action of actions) {
        projectTrackAction(track, action);
    }
    return track;
}

function restoredClipState(trackId: string, kind: Track['kind']): RestoredTrackClipState {
    return {
        trackId,
        clips: [],
        trackFields: {
            kind,
            devices: [],
            frozen: false,
            freezeState: { status: 'unfrozen' },
            activeAlternativeId: 'alt-1',
            alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        },
        midiNotesByClipId: {},
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        clipSatellites: [],
        clipAutomationLanes: [],
    };
}

describe('projectTrackAction', () => {
    it('marks the projected track for exactly these actions', () => {
        const keep = trackProjectionByActionType.selectTrack;
        const markingEntries = Object.entries(trackProjectionByActionType).filter(([, entry]) => entry !== keep);
        const marking = markingEntries.map(([type]) => type).sort();
        expect(marking).toEqual(
            [
                'armTrack',
                'clearSolos',
                'discardDuplicatedClip',
                'discardDrawnClip',
                'lockClip',
                'muteClip',
                'nudgeClip',
                'removeClip',
                'renameClip',
                'restoreClip',
                'restoreTrack',
                'restoreTrackClipStates',
                'setClipColor',
                'setClipFade',
                'setClipFollowAction',
                'slipClipContent',
                'trimClipEnd',
                'trimClipStart',
                'setTrackGain',
                'setTrackVca',
                'renameTrack',
                'setTrackColor',
                'setTrackPan',
                'setAutomationMode',
                'muteTrack',
                'soloTrack',
                'setTrackOutput',
                'setMidiOutput',
                'clearMidiOutput',
                'restoreMidiOutput',
                'addSend',
                'setSend',
                'setClipGain',
                'removeSend',
                'hideTrack',
                'disableTrack',
                'restoreTrackDisabled',
                'setTrackNotes',
                'foldTrack',
                'setTrackHeight',
                'zoomTracksVertical',
                'restoreTrackHeights',
                'restoreTrackSoloStates',
                'freezeTrack',
                'unfreezeTrack',
                'restoreFreezeState',
                'addMidiFx',
                'removeMidiFx',
                'bypassMidiFx',
                'updateMidiFxParam',
            ].sort()
        );
    });

    it('projects each plain track field from its action', () => {
        const track = project([
            { type: 'renameTrack', payload: { trackId: 't', name: 'Lead' } },
            { type: 'setTrackColor', payload: { trackId: 't', color: '#123456' } },
            { type: 'setTrackPan', payload: { trackId: 't', pan: -0.25, expectedPan: 0 } },
            { type: 'setAutomationMode', payload: { trackId: 't', mode: 'write' } },
            { type: 'muteTrack', payload: { trackId: 't', muted: true, expectedMuted: false } },
            { type: 'soloTrack', payload: { trackId: 't', soloed: true } },
            { type: 'setTrackOutput', payload: { trackId: 't', outputId: 'out' } },
            { type: 'disableTrack', payload: { trackId: 't', disabled: true } },
            {
                type: 'restoreTrackDisabled',
                payload: { trackId: 't', expected: true, replacement: false },
            },
            { type: 'setTrackNotes', payload: { trackId: 't', notes: 'Re-record the bridge' } },
        ]);
        expect(track).toMatchObject({
            disabled: false,
            notes: 'Re-record the bridge',
            name: 'Lead',
            color: '#123456',
            pan: -0.25,
            automationMode: 'write',
            muted: true,
            soloed: true,
            outputId: 'out',
        });
    });

    it('projects MIDI output routing set, clear and restore actions', () => {
        expect(
            project([{ type: 'setMidiOutput', payload: { trackId: 't', destinationTrackId: 'destination' } }])
                .midiOutputTrackId
        ).toBe('destination');
        expect(project([{ type: 'clearMidiOutput', payload: { trackId: 't' } }]).midiOutputTrackId).toBeNull();
        expect(
            project([
                {
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't', expected: 'destination', replacement: 'previous-destination' },
                },
            ]).midiOutputTrackId
        ).toBe('previous-destination');
    });

    it('projects a freeze and an unfreeze onto the track', () => {
        const frozen = project([{ type: 'freezeTrack', payload: { trackId: 't' } }]);
        expect(frozen.frozen).toBe(true);
        const unfrozen = project([
            { type: 'freezeTrack', payload: { trackId: 't' } },
            { type: 'unfreezeTrack', payload: { trackId: 't' } },
        ]);
        expect(unfrozen.frozen).toBe(false);
    });

    it('projects a restoreFreezeState as the whole replacement freeze aggregate', () => {
        const replacement: Extract<AppAction, { type: 'restoreFreezeState' }>['payload']['replacement'] = {
            frozen: true,
            frozenBufferId: 'freeze-buffer-1',
            freezeState: {
                status: 'frozen',
                freezeId: 'freeze-1',
                frozenBufferId: 'freeze-buffer-1',
                sourceContentHash: 'hash-1',
                compensationSeconds: 0.125,
                renderSettings: {
                    sampleRate: 48000,
                    bitDepth: 32,
                    channelCount: 2,
                    tailLengthSeconds: 1.5,
                    bakeVersion: 1,
                },
                renderedAt: 1700000000000,
            },
        };
        const restored = project([
            {
                type: 'restoreFreezeState',
                payload: {
                    trackId: 't',
                    expected: { frozen: false, freezeState: { status: 'unfrozen' } },
                    replacement,
                },
            },
        ]);
        expect(restored.frozen).toBe(true);
        expect(restored.frozenBufferId).toBe('freeze-buffer-1');
        expect(restored.freezeState).toEqual(replacement.freezeState);
        expect(restored.freezeState.renderSettings).not.toBe(replacement.freezeState.renderSettings);
    });

    it('adds, adjusts and removes a send', () => {
        const added = project([
            { type: 'addSend', payload: { trackId: 't', busId: 'b2', level: 0.3, preFader: true } },
        ]);
        expect(added.sends).toEqual([
            { busId: 'bus', level: 0.5, preFader: false },
            { busId: 'b2', level: 0.3, preFader: true },
        ]);
        const adjusted = project([{ type: 'setSend', payload: { trackId: 't', busId: 'bus', level: 0.9 } }]);
        expect(adjusted.sends[0]?.level).toBe(0.9);
        const removed = project([{ type: 'removeSend', payload: { trackId: 't', busId: 'bus' } }]);
        expect(removed.sends).toEqual([]);
    });

    it('clamps a projected clip gain to the ceiling and the floor the writer holds', () => {
        const withClip: Track = { ...base, clips: [clipAt('clip-a', 0.5)] };
        const over = structuredClone(withClip);
        projectTrackAction(over, { type: 'setClipGain', payload: { clipId: 'clip-a', gain: 5 } });
        expect(over.clips[0]?.gain).toBe(CLIP_MAX_GAIN);
        const under = structuredClone(withClip);
        projectTrackAction(under, { type: 'setClipGain', payload: { clipId: 'clip-a', gain: -1 } });
        expect(under.clips[0]?.gain).toBe(0);
    });

    it('leaves the track alone when setClipGain names a clip the track does not hold', () => {
        const withClip: Track = { ...base, clips: [clipAt('clip-a', 0.5)] };
        const projected = structuredClone(withClip);
        projectTrackAction(projected, { type: 'setClipGain', payload: { clipId: 'elsewhere', gain: 1.5 } });
        expect(projected).toEqual(withClip);
    });

    it('measures a relative setSend from the send level the track holds', () => {
        const projected = project([{ type: 'setSend', payload: { trackId: 't', busId: 'bus', deltaDb: -6 } }]);
        expect(projected.sends[0]?.level).toBeCloseTo(dbToGain(gainToDb(0.5) - 6), 6);
    });

    it('measures a relative addSend from unity and defaults preFader to post-fader', () => {
        const projected = project([{ type: 'addSend', payload: { trackId: 't', busId: 'b2', deltaDb: -6 } }]);
        expect(projected.sends).toHaveLength(2);
        expect(projected.sends[1]?.busId).toBe('b2');
        expect(projected.sends[1]?.level).toBeCloseTo(dbToGain(-6), 6);
        expect(projected.sends[1]?.preFader).toBe(false);
    });

    it('leaves the sends alone when setSend names a bus the track has no send to', () => {
        const projected = project([{ type: 'setSend', payload: { trackId: 't', busId: 'absent', level: 0.9 } }]);
        expect(projected.sends).toEqual(base.sends);
    });

    it('sets a track gain and leaves an unrelated action alone', () => {
        expect(
            project([{ type: 'setTrackGain', payload: { trackId: 't', gain: 0.4, expectedGain: 0.8 } }]).gain
        ).toBeCloseTo(0.4);
        const untouched = project([{ type: 'selectTrack', payload: { trackId: 't' } }]);
        expect(untouched).toEqual(project([]));
    });

    it('adds, updates parameters, bypasses, restores, and removes midiFx on the matching track', () => {
        const added = project([
            { type: 'addMidiFx', payload: { trackId: 't', fxType: 'arp', name: 'Arpeggiator', fxId: 'fx-1' } },
            { type: 'updateMidiFxParam', payload: { trackId: 't', fxId: 'fx-1', paramId: 'rate', value: 0.5 } },
            { type: 'bypassMidiFx', payload: { trackId: 't', fxId: 'fx-1', bypassed: true } },
        ]);
        expect(added.midiFx).toEqual([
            { id: 'fx-1', name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.5 } },
        ]);

        const deletedParam = structuredClone(added);
        projectTrackAction(deletedParam, {
            type: 'updateMidiFxParam',
            payload: { trackId: 't', fxId: 'fx-1', paramId: 'rate', value: 0.5, deleteParameter: true },
        });
        expect(deletedParam.midiFx[0]?.parameterValues).toEqual({});

        const removed = structuredClone(added);
        projectTrackAction(removed, { type: 'removeMidiFx', payload: { trackId: 't', fxId: 'fx-1' } });
        expect(removed.midiFx).toEqual([]);

        const restored = structuredClone(removed);
        projectTrackAction(restored, {
            type: 'addMidiFx',
            payload: {
                trackId: 't',
                fxType: 'arp',
                restore: {
                    fx: {
                        id: 'fx-1',
                        name: 'Arpeggiator',
                        type: 'arp',
                        bypassed: true,
                        parameterValues: { rate: 0.5 },
                    },
                    atIndex: 0,
                },
            },
        });
        expect(restored.midiFx).toEqual(added.midiFx);

        const foreign = structuredClone(added);
        projectTrackAction(foreign, {
            type: 'bypassMidiFx',
            payload: { trackId: 'other-track', fxId: 'fx-1', bypassed: false },
        });
        expect(foreign.midiFx).toEqual(added.midiFx);
    });

    describe('removeClip', () => {
        const withClips: Track = {
            ...base,
            clips: [
                { ...clipAt('a', 0.8), startBeat: 0, endBeat: 4 },
                { ...clipAt('b', 0.8), startBeat: 4, endBeat: 8 },
                { ...clipAt('c', 0.8), startBeat: 2, endBeat: 3 },
            ],
        };

        function projectRemoval(payload: { clipId: string; ripple?: boolean }): Track {
            const track = structuredClone(withClips);
            projectTrackAction(track, { type: 'removeClip', payload });
            return track;
        }

        function placements(track: Track): [string, number, number][] {
            return track.clips.map((clip) => [clip.id, clip.startBeat, clip.endBeat]);
        }

        it('closes the gap a ripple removal leaves for the clips that start after it', () => {
            expect(placements(projectRemoval({ clipId: 'a', ripple: true }))).toEqual([
                ['b', 0, 4],
                ['c', 2, 3],
            ]);
        });

        it('drops the clip and leaves the others where they are without ripple', () => {
            expect(placements(projectRemoval({ clipId: 'a', ripple: false }))).toEqual([
                ['b', 4, 8],
                ['c', 2, 3],
            ]);
        });

        it('leaves the track alone when it does not hold the clip', () => {
            expect(projectRemoval({ clipId: 'absent', ripple: true })).toEqual(withClips);
        });
    });

    describe('restoreClip', () => {
        function createAudioClip(overrides: Partial<Clip>): Clip {
            return {
                ...clipAt('clip-id', 0.8),
                ...overrides,
            };
        }

        function createRestoreClipAction(
            overrides: Partial<Extract<AppAction, { type: 'restoreClip' }>['payload']> = {}
        ): Extract<AppAction, { type: 'restoreClip' }> {
            const removed = createAudioClip({ id: 'a', startBeat: 0, endBeat: 4 });
            return {
                type: 'restoreClip',
                payload: {
                    clipId: removed.id,
                    trackId: 't',
                    clipSnapshot: removed,
                    clipIndex: 0,
                    clipOrder: ['a', 'b'],
                    ripplePlan: null,
                    midiNotesSnapshot: null,
                    midiCcSnapshot: null,
                    midiPitchBendSnapshot: null,
                    retiredTakeLanes: [],
                    ...overrides,
                },
            };
        }

        it('restores a clip with ripplePlan, un-shifting neighbor clip bounds, loopOriginBeat, and audio source fields', () => {
            const removed = createAudioClip({ id: 'a', startBeat: 0, endBeat: 4 });
            const shiftedAfterRemoval = createAudioClip({
                id: 'b',
                startBeat: 0,
                endBeat: 4,
                loopOriginBeat: 0,
                audioOffsetSeconds: 1.5,
                audioLoopPassOriginBeat: 2,
            });
            const track: Track = { ...structuredClone(base), clips: [shiftedAfterRemoval] };
            const action = createRestoreClipAction({
                ripplePlan: {
                    removedClips: [removed],
                    shiftedClips: [{ clipId: 'b', origStartBeat: 4, origEndBeat: 8, automationDelta: -4 }],
                    clipSatellites: [],
                    clipAutomationLanes: [],
                },
            });

            projectTrackAction(track, action);

            expect(track.clips.map((clip) => clip.id)).toEqual(['a', 'b']);
            expect(track.clips[0]).toEqual(removed);
            expect(track.clips[1]).toMatchObject({
                id: 'b',
                startBeat: 4,
                endBeat: 8,
                loopOriginBeat: 4,
                audioOffsetSeconds: 1.5,
                audioLoopPassOriginBeat: 6,
            });
        });

        it('leaves projected.clips unchanged on wrong track, duplicate clip, or mismatched snapshot', () => {
            const existing = createAudioClip({ id: 'a', startBeat: 0, endBeat: 4 });
            const trackWithA: Track = { ...structuredClone(base), clips: [existing] };

            const wrongTrack = structuredClone(trackWithA);
            projectTrackAction(
                wrongTrack,
                createRestoreClipAction({
                    trackId: 'other-track',
                    clipId: 'b',
                    clipSnapshot: createAudioClip({ id: 'b', trackId: 'other-track' }),
                })
            );
            expect(wrongTrack.clips).toEqual([existing]);

            const duplicate = structuredClone(trackWithA);
            projectTrackAction(duplicate, createRestoreClipAction());
            expect(duplicate.clips).toEqual([existing]);

            const mismatchedSnapshot = structuredClone(trackWithA);
            projectTrackAction(
                mismatchedSnapshot,
                createRestoreClipAction({
                    clipId: 'b',
                    clipSnapshot: createAudioClip({ id: 'b', trackId: 'other-track' }),
                })
            );
            expect(mismatchedSnapshot.clips).toEqual([existing]);
        });
    });

    describe('restoreTrack', () => {
        function createRestoreTrackAction(
            overrides: Partial<Extract<AppAction, { type: 'restoreTrack' }>['payload']> = {}
        ): Extract<AppAction, { type: 'restoreTrack' }> {
            const restored = createTrack({ id: 'gone', kind: 'bus', name: 'Gone' });
            return {
                type: 'restoreTrack',
                payload: {
                    trackId: restored.id,
                    trackSnapshot: restored,
                    trackName: restored.name,
                    trackKind: restored.kind,
                    trackGain: restored.gain,
                    trackParentId: restored.parentId,
                    trackIndex: 1,
                    wasSelected: false,
                    routingPatches: [
                        {
                            trackId: 't',
                            expected: { midiOutputTrackId: null, outputId: 'master', sends: base.sends },
                            replacement: {
                                midiOutputTrackId: null,
                                outputId: 'gone',
                                sends: [{ busId: 'gone', level: 0.75, preFader: true }],
                            },
                        },
                    ],
                    automationLaneSnapshots: [],
                    clipSatellites: [],
                    midiNotesByClipId: {},
                    midiCcByClipId: {},
                    midiPitchBendByClipId: {},
                    takeLaneSnapshots: [],
                    sidechainRouteSnapshots: [],
                    ownedModulatorSnapshots: [],
                    incomingModulationMappingSnapshots: [],
                    ...overrides,
                },
            };
        }

        it('applies routingPatches onto the projected track and skips when batchRestoreTracks includes it', () => {
            const patched = project([createRestoreTrackAction()]);
            expect(patched.outputId).toBe('gone');
            expect(patched.sends).toEqual([{ busId: 'gone', level: 0.75, preFader: true }]);

            const skipped = project([
                createRestoreTrackAction({
                    batchRestoreTracks: [{ trackId: 't', trackIndex: 0 }],
                }),
            ]);
            expect(skipped.outputId).toBe('master');
            expect(skipped.sends).toEqual(base.sends);
        });

        it('leaves the projected MIDI route untouched when a legacy routing patch omits the field', () => {
            const routed = { ...base, midiOutputTrackId: 'preserved-destination' };
            projectTrackAction(
                routed,
                createRestoreTrackAction({
                    routingPatches: [
                        {
                            trackId: 't',
                            expected: { outputId: 'master', sends: base.sends },
                            replacement: {
                                outputId: 'gone',
                                sends: [{ busId: 'gone', level: 0.75, preFader: true }],
                            },
                        },
                    ],
                })
            );

            expect(routed.outputId).toBe('gone');
            expect(routed.midiOutputTrackId).toBe('preserved-destination');
        });

        it('clears the projected MIDI route when a routing patch carries an explicit null', () => {
            const routed = { ...base, midiOutputTrackId: 'cleared-destination' };
            projectTrackAction(
                routed,
                createRestoreTrackAction({
                    routingPatches: [
                        {
                            trackId: 't',
                            expected: {
                                outputId: 'master',
                                sends: base.sends,
                                midiOutputTrackId: 'cleared-destination',
                            },
                            replacement: { outputId: 'gone', sends: [], midiOutputTrackId: null },
                        },
                    ],
                })
            );

            expect(routed.midiOutputTrackId).toBeNull();
        });
    });

    it('projects the kind carried by a restored track clip state', () => {
        const track = project([
            {
                type: 'restoreTrackClipStates',
                payload: {
                    expected: [restoredClipState('t', 'midi')],
                    replacement: [restoredClipState('t', 'audio')],
                },
            },
        ]);

        expect(track.kind).toBe('audio');
    });

    it('projects routing patches carried by a restored track clip state', () => {
        const track = project([
            {
                type: 'restoreTrackClipStates',
                payload: {
                    expected: [restoredClipState('t', 'midi')],
                    replacement: [restoredClipState('t', 'midi')],
                    routingPatches: [
                        {
                            trackId: 't',
                            expected: { outputId: 'master', sends: [], midiOutputTrackId: null },
                            replacement: {
                                outputId: 'bus-9',
                                sends: [{ busId: 'bus-9', level: 0.25, preFader: true }],
                                midiOutputTrackId: 'dest',
                            },
                        },
                    ],
                },
            },
        ]);

        expect(track.outputId).toBe('bus-9');
        expect(track.sends).toEqual([{ busId: 'bus-9', level: 0.25, preFader: true }]);
        expect(track.midiOutputTrackId).toBe('dest');
    });
});

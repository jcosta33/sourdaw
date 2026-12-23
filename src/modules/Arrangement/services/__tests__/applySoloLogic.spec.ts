import { describe, expect, it } from 'vitest';

import { TrackDummy } from '../../__tests__/TrackDummy';
import { applySoloLogic } from '../applySoloLogic';

describe('applySoloLogic', () => {
    it('returns individual mute actions when no tracks are soloed', () => {
        const tracks = [
            TrackDummy.create({ id: 't1', muted: false, soloed: false }),
            TrackDummy.create({ id: 't2', muted: true, soloed: false }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['t1', 't2']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 't1', muted: false },
            { type: 'setMute', trackId: 't2', muted: true },
        ]);
    });

    it('keeps disabled tracks muted when no tracks are soloed', () => {
        const tracks = [
            TrackDummy.create({ id: 'a', disabled: true, muted: false }),
            TrackDummy.create({ id: 'b', disabled: false, muted: false }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['a', 'b']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 'a', muted: true },
            { type: 'setMute', trackId: 'b', muted: false },
        ]);
        expect(result.soloGatedTrackIds).toEqual(new Set(['a']));
    });

    it('keeps solo-safe and routed tracks audible in SIP mode', () => {
        const tracks = [
            TrackDummy.create({ id: 'bus', kind: 'bus', soloed: true }),
            TrackDummy.create({ id: 'src', outputId: 'bus' }),
            TrackDummy.create({ id: 'safe', soloSafe: true }),
            TrackDummy.create({ id: 'other' }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['bus', 'src', 'safe', 'other']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 'bus', muted: false },
            { type: 'setMute', trackId: 'src', muted: false },
            { type: 'setMute', trackId: 'safe', muted: false },
            { type: 'setMute', trackId: 'other', muted: true },
        ]);
    });

    it('terminates safely when routing contains a cycle', () => {
        const tracks = [
            TrackDummy.create({ id: 'solo', soloed: true }),
            TrackDummy.create({ id: 'a', outputId: 'b' }),
            TrackDummy.create({ id: 'b', outputId: 'a' }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['solo', 'a', 'b']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 'solo', muted: false },
            { type: 'setMute', trackId: 'a', muted: true },
            { type: 'setMute', trackId: 'b', muted: true },
        ]);
    });

    it('keeps disabled tracks muted across soloed, solo-safe, bus-routed, and PFL states', () => {
        const tracks = [
            TrackDummy.create({ id: 'bus', kind: 'bus', soloed: true }),
            TrackDummy.create({ id: 'disabled-routed', disabled: true, outputId: 'bus' }),
            TrackDummy.create({ id: 'disabled-safe', disabled: true, soloSafe: true }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['bus', 'disabled-routed', 'disabled-safe']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 'bus', muted: false },
            { type: 'setMute', trackId: 'disabled-routed', muted: true },
            { type: 'setMute', trackId: 'disabled-safe', muted: true },
        ]);
        expect(result.soloGatedTrackIds).toEqual(new Set(['disabled-routed', 'disabled-safe']));

        const unityHeldTrackIds = new Set(['a', 'disabled-safe', 'disabled-routed']);
        const pflTracks = [
            TrackDummy.create({ id: 'b', soloed: true }),
            TrackDummy.create({ id: 'bus', kind: 'bus', soloed: true }),
            TrackDummy.create({ id: 'a', disabled: true, soloed: true, gain: 0.4 }),
            TrackDummy.create({ id: 'disabled-safe', disabled: true, soloSafe: true, gain: 0.5 }),
            TrackDummy.create({ id: 'disabled-routed', disabled: true, outputId: 'bus', gain: 0.6 }),
        ];
        const pflResult = applySoloLogic({
            tracks: pflTracks,
            soloMode: 'pfl',
            unityHeldTrackIds,
            liveStripTrackIds: new Set(['b', 'bus', 'a', 'disabled-safe', 'disabled-routed']),
        });

        expect(pflResult.actions).toContainEqual({ type: 'setMute', trackId: 'a', muted: true });
        expect(pflResult.actions).toContainEqual({ type: 'setGain', trackId: 'a', gain: 0.4 });
        expect(pflResult.actions).toContainEqual({ type: 'setMute', trackId: 'disabled-safe', muted: true });
        expect(pflResult.actions).toContainEqual({ type: 'setGain', trackId: 'disabled-safe', gain: 0.5 });
        expect(pflResult.actions).toContainEqual({ type: 'setMute', trackId: 'disabled-routed', muted: true });
        expect(pflResult.actions).toContainEqual({ type: 'setGain', trackId: 'disabled-routed', gain: 0.6 });
        expect(pflResult.unityHeldTrackIds.has('a')).toBe(false);
        expect(pflResult.unityHeldTrackIds.has('disabled-safe')).toBe(false);
        expect(pflResult.unityHeldTrackIds.has('disabled-routed')).toBe(false);
        expect(pflResult.soloGatedTrackIds).toEqual(new Set(['a', 'disabled-safe', 'disabled-routed']));
    });

    it('ignores solo state on disabled tracks and disabled routing buses', () => {
        const tracks = [
            TrackDummy.create({ id: 'a', disabled: true, soloed: true }),
            TrackDummy.create({ id: 'b', disabled: false, muted: false }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['a', 'b']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 'a', muted: true },
            { type: 'setMute', trackId: 'b', muted: false },
        ]);
        expect(result.soloGatedTrackIds).toEqual(new Set(['a']));

        const busTracks = [
            TrackDummy.create({ id: 'live-solo', soloed: true }),
            TrackDummy.create({ id: 'disabled-bus', kind: 'bus', disabled: true, soloed: true }),
            TrackDummy.create({ id: 'feeder', outputId: 'disabled-bus' }),
        ];
        const busResult = applySoloLogic({
            tracks: busTracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['live-solo', 'disabled-bus', 'feeder']),
        });
        expect(busResult.actions).toContainEqual({ type: 'setMute', trackId: 'feeder', muted: true });
    });

    it('holds and restores PFL gains without mutating the input state', () => {
        const unityHeldTrackIds = new Set<string>();
        const soloedTracks = [
            TrackDummy.create({ id: 't1', gain: 0.5, soloed: true }),
            TrackDummy.create({ id: 't2', gain: 0.8, muted: true }),
        ];

        const soloedResult = applySoloLogic({
            tracks: soloedTracks,
            soloMode: 'pfl',
            unityHeldTrackIds,
            liveStripTrackIds: new Set(['t1', 't2']),
        });

        expect(soloedResult.actions).toEqual([
            { type: 'setGain', trackId: 't1', gain: 1.0 },
            { type: 'setMute', trackId: 't1', muted: false },
            { type: 'setMute', trackId: 't2', muted: true },
        ]);
        expect(unityHeldTrackIds).toEqual(new Set());
        expect(soloedResult.unityHeldTrackIds).toEqual(new Set(['t1']));

        const clearedResult = applySoloLogic({
            tracks: soloedTracks.map((track) => ({ ...track, soloed: false })),
            soloMode: 'pfl',
            unityHeldTrackIds: soloedResult.unityHeldTrackIds,
            liveStripTrackIds: new Set(['t1', 't2']),
        });

        expect(clearedResult.actions).toEqual([
            { type: 'setGain', trackId: 't1', gain: 0.5 },
            { type: 'setMute', trackId: 't1', muted: false },
            { type: 'setMute', trackId: 't2', muted: true },
        ]);
        expect(clearedResult.unityHeldTrackIds).toEqual(new Set());
    });

    describe('kit pads', () => {
        const liveIds = new Set(['kit', 'pad-a', 'pad-b', 'pad-bus', 'drums', 'unrelated']);
        const session = ({
            soloed,
            padAOutput = 'kit',
            padBOutput = 'kit',
            kitSoloSafe = false,
            disabled,
        }: {
            soloed?: string;
            padAOutput?: string;
            padBOutput?: string;
            kitSoloSafe?: boolean;
            disabled?: string;
        }) =>
            [
                TrackDummy.create({ id: 'kit', kind: 'folder', outputId: 'drums', soloSafe: kitSoloSafe }),
                TrackDummy.create({ id: 'pad-a', parentId: 'kit', outputId: padAOutput }),
                TrackDummy.create({ id: 'pad-b', parentId: 'kit', outputId: padBOutput }),
                TrackDummy.create({ id: 'pad-bus', kind: 'bus' }),
                TrackDummy.create({ id: 'drums', kind: 'bus' }),
                TrackDummy.create({ id: 'unrelated' }),
            ].map((track) => ({ ...track, soloed: track.id === soloed, disabled: track.id === disabled }));
        const plan = (input: Parameters<typeof session>[0], soloMode: 'sip' | 'pfl' = 'sip') =>
            applySoloLogic({
                tracks: session(input),
                soloMode,
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: liveIds,
            });

        it.each(['master', 'pad-bus'])(
            'opens the kit folder path for a soloed pad that outputs to %s, and withholds the other pad',
            (padAOutput) => {
                const result = plan({ soloed: 'pad-a', padAOutput });

                expect(result.soloGatedTrackIds.has('kit')).toBe(false);
                expect(result.soloGatedTrackIds.has('drums')).toBe(false);
                expect(result.actions).toContainEqual({ type: 'setMute', trackId: 'kit', muted: false });
                expect(result.withheldPadTrackIds).toEqual(new Set(['pad-b']));
            }
        );

        it.each(['kit', 'drums'])('withholds no pad while %s is soloed, though a pad outputs past it', (soloed) => {
            const result = plan({ soloed, padBOutput: 'master' });

            expect(result.soloGatedTrackIds.has('pad-b')).toBe(true);
            expect(result.withheldPadTrackIds).toEqual(new Set());
        });

        it('withholds the pads of a kit that is not solo-safe while an unrelated track is soloed', () => {
            const result = plan({ soloed: 'unrelated' });

            expect(result.withheldPadTrackIds).toEqual(new Set(['pad-a', 'pad-b']));
        });

        it.each(['sip', 'pfl'] as const)('withholds a disabled pad while another pad is soloed in %s', (soloMode) => {
            const result = plan({ soloed: 'pad-b', disabled: 'pad-a' }, soloMode);

            expect(result.withheldPadTrackIds).toEqual(new Set(['pad-a']));
        });

        it.each(['sip', 'pfl'] as const)('does not withhold a disabled pad with no solo in %s', (soloMode) => {
            const result = plan({ disabled: 'pad-a' }, soloMode);

            expect(result.withheldPadTrackIds).toEqual(new Set());
        });

        it.each(['unrelated', 'pad-a'])('withholds no pad of a solo-safe kit while %s is soloed', (soloed) => {
            const result = plan({ soloed, kitSoloSafe: true });

            expect(result.soloGatedTrackIds.has('pad-b')).toBe(true);
            expect(result.withheldPadTrackIds).toEqual(new Set());
        });
    });

    describe('PFL unity holds', () => {
        const liveIds = new Set(['a', 'b', 'other']);
        const session = ({ aSoloed = false, bSoloed = false, aSoloSafe = false, bSoloSafe = false }) => [
            TrackDummy.create({ id: 'a', gain: 0.8, soloed: aSoloed, soloSafe: aSoloSafe, outputId: 'b' }),
            TrackDummy.create({ id: 'b', kind: 'bus', gain: 0.3, soloed: bSoloed, soloSafe: bSoloSafe }),
            TrackDummy.create({ id: 'other' }),
        ];

        it.each([
            { name: 'on the path of the remaining solo', bSoloSafe: false },
            { name: 'solo-safe', bSoloSafe: true },
        ])('gives an unsoloed strip $name its fader gain back', ({ bSoloSafe }) => {
            const first = applySoloLogic({
                tracks: session({ aSoloed: true, bSoloSafe }),
                soloMode: 'pfl',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: liveIds,
            });
            const second = applySoloLogic({
                tracks: session({ aSoloed: true, bSoloed: true }),
                soloMode: 'pfl',
                unityHeldTrackIds: first.unityHeldTrackIds,
                liveStripTrackIds: liveIds,
            });
            const third = applySoloLogic({
                tracks: session({ aSoloed: true, bSoloSafe }),
                soloMode: 'pfl',
                unityHeldTrackIds: second.unityHeldTrackIds,
                liveStripTrackIds: liveIds,
            });

            expect(third.actions.filter((action) => action.trackId === 'b')).toEqual([
                { type: 'setGain', trackId: 'b', gain: 0.3 },
                { type: 'setMute', trackId: 'b', muted: false },
            ]);
            expect(third.unityHeldTrackIds).toEqual(new Set(['a']));
        });

        it('gives a held strip its fader gain back once it is made solo-safe', () => {
            const held = applySoloLogic({
                tracks: session({ aSoloed: true }),
                soloMode: 'pfl',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: liveIds,
            });
            const safe = applySoloLogic({
                tracks: session({ aSoloed: true, aSoloSafe: true }),
                soloMode: 'pfl',
                unityHeldTrackIds: held.unityHeldTrackIds,
                liveStripTrackIds: liveIds,
            });

            expect(safe.actions.filter((action) => action.trackId === 'a')).toEqual([
                { type: 'setGain', trackId: 'a', gain: 0.8 },
                { type: 'setMute', trackId: 'a', muted: false },
            ]);
            expect(safe.unityHeldTrackIds).toEqual(new Set());
        });

        it('gives the fader gain back when the mode turns to SIP and the solo is cleared', () => {
            const soloed = applySoloLogic({
                tracks: session({ aSoloed: true }),
                soloMode: 'pfl',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: liveIds,
            });
            const cleared = applySoloLogic({
                tracks: session({}),
                soloMode: 'sip',
                unityHeldTrackIds: soloed.unityHeldTrackIds,
                liveStripTrackIds: liveIds,
            });

            expect(cleared.actions).toContainEqual({ type: 'setGain', trackId: 'a', gain: 0.8 });
            expect(cleared.unityHeldTrackIds).toEqual(new Set());
        });
    });

    it('acts on an eligible Toaster folder while ignoring a soloed ordinary folder', () => {
        const tracks = [
            TrackDummy.create({ id: 'folder-1', kind: 'folder', muted: true, soloed: true }),
            TrackDummy.create({ id: 'toaster-1', kind: 'folder', muted: false }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['toaster-1']),
        });

        expect(result.actions).toEqual([{ type: 'setMute', trackId: 'toaster-1', muted: false }]);
    });

    it('mutes a track whose output routes to a missing bus while something else is soloed', () => {
        // outputId references an absent bus: isRoutedToSoloedTrack finds no
        // output track, so the source is treated as not routed to the solo.
        const tracks = [
            TrackDummy.create({ id: 'solo', soloed: true }),
            TrackDummy.create({ id: 'orphan', outputId: 'ghost-bus' }),
        ];

        const result = applySoloLogic({
            tracks,
            soloMode: 'sip',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['solo', 'orphan']),
        });

        expect(result.actions).toEqual([
            { type: 'setMute', trackId: 'solo', muted: false },
            { type: 'setMute', trackId: 'orphan', muted: true },
        ]);
    });

    // FX-8 — solo-in-place must silence a non-soloed track *everywhere*, including
    // the pre-fader send tap that sits upstream of the mute node. `setMute` alone
    // cannot express that: it carries `soloMuted || track.muted`, so a consumer
    // cannot tell a user mute (pre-fader sends survive it — cue-send semantics)
    // from a solo-implied one (pre-fader sends must stop feeding the bus).
    describe('solo gating of pre-fader sends (FX-8)', () => {
        it('gates only the non-soloed tracks, leaving soloed, solo-safe and bus-routed ones ungated', () => {
            const tracks = [
                TrackDummy.create({ id: 'bus', kind: 'bus', soloed: true }),
                TrackDummy.create({ id: 'src', outputId: 'bus' }),
                TrackDummy.create({ id: 'safe', soloSafe: true }),
                TrackDummy.create({ id: 'other' }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['bus', 'src', 'safe', 'other']),
            });

            expect([...result.soloGatedTrackIds]).toEqual(['other']);
        });

        it('gates nothing while no solo is engaged, even for an individually muted track', () => {
            const tracks = [
                TrackDummy.create({ id: 't1', muted: false }),
                TrackDummy.create({ id: 't2', muted: true }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['t1', 't2']),
            });

            expect([...result.soloGatedTrackIds]).toEqual([]);
        });

        it('keeps disabled tracks solo-gated when no solo is engaged while leaving non-disabled muted tracks ungated', () => {
            const tracks = [
                TrackDummy.create({ id: 'disabled', disabled: true, muted: false }),
                TrackDummy.create({ id: 'user-muted', disabled: false, muted: true }),
                TrackDummy.create({ id: 'active', disabled: false, muted: false }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['disabled', 'user-muted', 'active']),
            });

            expect(result.actions).toEqual([
                { type: 'setMute', trackId: 'disabled', muted: true },
                { type: 'setMute', trackId: 'user-muted', muted: true },
                { type: 'setMute', trackId: 'active', muted: false },
            ]);
            expect(result.soloGatedTrackIds).toEqual(new Set(['disabled']));
        });

        it('separates a user mute from a solo gate on the same non-soloed track', () => {
            const tracks = [
                TrackDummy.create({ id: 'solo', soloed: true }),
                TrackDummy.create({ id: 'muted-and-gated', muted: true }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['solo', 'muted-and-gated']),
            });

            expect(result.actions).toContainEqual({ type: 'setMute', trackId: 'muted-and-gated', muted: true });
            expect([...result.soloGatedTrackIds]).toEqual(['muted-and-gated']);
        });

        it('gates non-soloed tracks in PFL mode too', () => {
            const tracks = [
                TrackDummy.create({ id: 't1', gain: 0.5, soloed: true }),
                TrackDummy.create({ id: 't2', gain: 0.8 }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'pfl',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['t1', 't2']),
            });

            expect([...result.soloGatedTrackIds]).toEqual(['t2']);
        });

        it('leaves a PFL track routed to the soloed bus ungated', () => {
            const tracks = [
                TrackDummy.create({ id: 'bus', kind: 'bus', soloed: true }),
                TrackDummy.create({ id: 'feeder', outputId: 'bus' }),
                TrackDummy.create({ id: 'stranger' }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'pfl',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['bus', 'feeder', 'stranger']),
            });

            expect([...result.soloGatedTrackIds]).toEqual(['stranger']);
        });

        it('ignores solo state on tracks that own no strip in the target runtime', () => {
            const tracks = [TrackDummy.create({ id: 'ghost', soloed: true }), TrackDummy.create({ id: 'live-1' })];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['live-1']),
            });

            expect([...result.soloGatedTrackIds]).toEqual([]);
        });
    });

    // A soloed strip is only heard if every strip it plays through stays open.
    describe('the path a soloed track plays through', () => {
        const chainTracks = ({ soloedPad = true, busMuted = false, folderDisabled = false } = {}) => [
            TrackDummy.create({ id: 'pad', soloed: soloedPad, outputId: 'folder' }),
            TrackDummy.create({ id: 'sibling-pad', outputId: 'folder' }),
            TrackDummy.create({ id: 'folder', kind: 'folder', outputId: 'bus', disabled: folderDisabled }),
            TrackDummy.create({ id: 'bus', kind: 'bus', muted: busMuted }),
            TrackDummy.create({ id: 'unrelated' }),
        ];
        const chainStripIds = new Set(['pad', 'sibling-pad', 'folder', 'bus', 'unrelated']);

        const planFor = (tracks: ReturnType<typeof chainTracks>, soloMode: 'sip' | 'pfl') => {
            const result = applySoloLogic({
                tracks,
                soloMode,
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: chainStripIds,
            });
            const mutes = Object.fromEntries(
                result.actions.flatMap((action) =>
                    action.type === 'setMute' ? [[action.trackId, action.muted] as const] : []
                )
            );
            return { mutes, gated: result.soloGatedTrackIds };
        };

        it.each(['sip', 'pfl'] as const)('leaves every downstream strip open in %s mode', (soloMode) => {
            const { mutes, gated } = planFor(chainTracks(), soloMode);

            expect(mutes).toEqual({
                pad: false,
                'sibling-pad': true,
                folder: false,
                bus: false,
                unrelated: true,
            });
            expect(gated).toEqual(new Set(['sibling-pad', 'unrelated']));
        });

        it.each(['sip', 'pfl'] as const)('keeps a user-muted downstream bus muted but ungated in %s', (soloMode) => {
            const { mutes, gated } = planFor(chainTracks({ busMuted: true }), soloMode);

            expect(mutes.bus).toBe(true);
            expect(mutes.folder).toBe(false);
            expect(gated).toEqual(new Set(['sibling-pad', 'unrelated']));
        });

        it.each([
            { soloMode: 'pfl' as const, folderMuted: false },
            { soloMode: 'sip' as const, folderMuted: true },
        ])(
            'treats a user-muted strip between two solos as routed to the downstream one in $soloMode',
            ({ soloMode, folderMuted }) => {
                const tracks = [
                    TrackDummy.create({ id: 'pad', soloed: true, outputId: 'folder' }),
                    TrackDummy.create({ id: 'folder', kind: 'folder', outputId: 'bus', muted: true }),
                    TrackDummy.create({ id: 'bus', kind: 'bus', soloed: true }),
                ];

                const result = applySoloLogic({
                    tracks,
                    soloMode,
                    unityHeldTrackIds: new Set(),
                    liveStripTrackIds: new Set(['pad', 'folder', 'bus']),
                });

                expect(result.actions).toContainEqual({ type: 'setMute', trackId: 'folder', muted: folderMuted });
                expect(result.soloGatedTrackIds).toEqual(new Set());
            }
        );

        it('stops at a disabled downstream strip and opens nothing past it', () => {
            const { mutes, gated } = planFor(chainTracks({ folderDisabled: true }), 'sip');

            expect(mutes.folder).toBe(true);
            expect(mutes.bus).toBe(true);
            expect(gated).toEqual(new Set(['sibling-pad', 'folder', 'bus', 'unrelated']));
        });

        it('terminates on a routing cycle downstream of the solo and opens its members', () => {
            const tracks = [
                TrackDummy.create({ id: 'solo', soloed: true, outputId: 'a' }),
                TrackDummy.create({ id: 'a', kind: 'bus', outputId: 'b' }),
                TrackDummy.create({ id: 'b', kind: 'bus', outputId: 'a' }),
                TrackDummy.create({ id: 'unrelated' }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(['solo', 'a', 'b', 'unrelated']),
            });

            expect(result.soloGatedTrackIds).toEqual(new Set(['unrelated']));
        });

        it('opens both chains, and only those, for two solos on different chains', () => {
            const tracks = [
                TrackDummy.create({ id: 'drum', soloed: true, outputId: 'drum-bus' }),
                TrackDummy.create({ id: 'drum-bus', kind: 'bus' }),
                TrackDummy.create({ id: 'vocal', soloed: true, outputId: 'vocal-bus' }),
                TrackDummy.create({ id: 'vocal-bus', kind: 'bus' }),
                TrackDummy.create({ id: 'synth', outputId: 'synth-bus' }),
                TrackDummy.create({ id: 'synth-bus', kind: 'bus' }),
            ];

            const result = applySoloLogic({
                tracks,
                soloMode: 'sip',
                unityHeldTrackIds: new Set(),
                liveStripTrackIds: new Set(tracks.map((track) => track.id)),
            });

            expect(result.soloGatedTrackIds).toEqual(new Set(['synth', 'synth-bus']));
        });

        it('restores the original mutes and gates nothing once the solo is cleared', () => {
            const { mutes, gated } = planFor(chainTracks({ soloedPad: false, busMuted: true }), 'sip');

            expect(mutes).toEqual({
                pad: false,
                'sibling-pad': false,
                folder: false,
                bus: true,
                unrelated: false,
            });
            expect(gated).toEqual(new Set());
        });
    });
});

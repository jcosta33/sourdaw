import { describe, it, expect } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { type Clip, type DeviceStateChunk } from '../../models/Track';
import { createTrackFreezeSourceSignature } from '../createTrackFreezeSourceSignature';

function signatureOf(clip: Clip): string {
    return createTrackFreezeSourceSignature({ clips: [clip], devices: [] });
}

describe('createTrackFreezeSourceSignature', () => {
    it('builds a deterministic signature from clips and devices', () => {
        const sig = createTrackFreezeSourceSignature({
            clips: [
                {
                    id: 'c1',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    muted: false,
                    gain: 1,
                },
            ],
            devices: [{ id: 'd1', type: 'reverb', parameterValues: { mix: 0.5, decay: 2 }, bypassed: false }],
        });

        // clip = id:start:duration:assetHash:gain:type:bufferId:audioOffset:
        // midiOffset:fadeIn:fadeOut:muted:stretchMode:stretchRatio:loopEnabled:loopLength:
        // loopOrigin(folded to the anchored start the render reads)
        // ; device params sorted by name.
        expect(sig).toBe('c1:0:4::1:audio::0:0:0:0:false:::false:0:0||d1:reverb:decay=2,mix=0.5:false');
    });

    it('includes the asset hash when a clip carries one', () => {
        const withHash = createTrackFreezeSourceSignature({
            clips: [
                {
                    id: 'c1',
                    startBeat: 0,
                    endBeat: 4,
                    assetHash: 'sha-abc',
                    type: 'audio',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    muted: false,
                    gain: 1,
                },
            ],
            devices: [],
        });
        const withoutHash = createTrackFreezeSourceSignature({
            clips: [
                {
                    id: 'c1',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    muted: false,
                    gain: 1,
                },
            ],
            devices: [],
        });

        // The hash arm (?? '') produces a non-empty slot vs an empty one.
        expect(withHash).toBe('c1:0:4:sha-abc:1:audio::0:0:0:0:false:::false:0:0||');
        expect(withoutHash).toBe('c1:0:4::1:audio::0:0:0:0:false:::false:0:0||');
        expect(withHash).not.toBe(withoutHash);
    });

    it('sorts clips by start beat then id so reordering does not change the signature', () => {
        const base = [
            {
                id: 'a',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                muted: false,
                gain: 1,
            },
            {
                id: 'b',
                startBeat: 4,
                endBeat: 8,
                type: 'audio',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                muted: false,
                gain: 1,
            },
        ] as const;
        const sigForward = createTrackFreezeSourceSignature({ clips: [...base], devices: [] });
        const sigReversed = createTrackFreezeSourceSignature({ clips: [...base].reverse(), devices: [] });

        expect(sigForward).toBe(sigReversed);
    });

    it('breaks start-beat ties by clip id so same-start clips are ordered deterministically', () => {
        // Both clips start at beat 0, so the comparator must fall through to
        // id.localeCompare — otherwise the sort (and the signature) would be
        // unstable across runs.
        const clip = {
            startBeat: 0,
            endBeat: 2,
            type: 'audio',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            muted: false,
            gain: 1,
        } as const;
        const sigOrdered = createTrackFreezeSourceSignature({
            clips: [
                { id: 'alpha', ...clip },
                { id: 'beta', ...clip },
            ],
            devices: [],
        });
        const sigReversed = createTrackFreezeSourceSignature({
            clips: [
                { id: 'beta', ...clip },
                { id: 'alpha', ...clip },
            ],
            devices: [],
        });

        // alpha before beta regardless of input order.
        expect(sigOrdered).toBe(
            'alpha:0:2::1:audio::0:0:0:0:false:::false:0:0|beta:0:2::1:audio::0:0:0:0:false:::false:0:0||'
        );
        expect(sigOrdered).toBe(sigReversed);
    });

    it('is independent of device parameter insertion order', () => {
        const sigA = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ id: 'd1', type: 'eq', parameterValues: { gain: 1, freq: 440 }, bypassed: false }],
        });
        const sigB = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ id: 'd1', type: 'eq', parameterValues: { freq: 440, gain: 1 }, bypassed: false }],
        });

        // Parameter entries are sorted by name, so key order is irrelevant.
        expect(sigA).toBe(sigB);
    });

    // The offline render hydrates a built-in device from its `deviceState`
    // chunk (Grand Boule's temperament and preset voicing ride it through
    // `prepareOfflineGrandBoule`), so a chunk edit must move the signature
    // even though `parameterValues` is untouched. The chunks carry the full
    // morph leaves: a Grand Boule chunk without them decodes to wholesale
    // defaults, and two wholesale-default chunks must not sign differently.
    it('changes when a device deviceState chunk carries a different temperament', () => {
        const device = { id: 'd1', type: 'grand-boule', parameterValues: {}, bypassed: false };
        const morph = {
            modelA: 'balanced-grand',
            modelB: 'clear-grand',
            morphPosition: 0,
            layerBalance: 0,
            enabled: false,
        };

        const werckmeister = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 1, data: { ...morph, temperament: 1 } } }],
        });
        const kirnberger = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 1, data: { ...morph, temperament: 2 } } }],
        });

        expect(werckmeister).not.toBe(kirnberger);
    });

    // A chunk saved before #4727 carried the morph leaves only, and the
    // decoder folds the absent tuning/voicing leaves to the defaults the
    // project sounded. Any later device-state commit (an edit, or its undo)
    // writes those defaults back as present leaves — the raw chunks differ,
    // but the render hydrates both identically, so the signature must not
    // flip a frozen track stale (round-2 finding: once per edit-undo cycle).
    it('signs a legacy absent-leaf chunk and its defaulted-present rewrite identically', () => {
        const device = { id: 'd1', type: 'grand-boule', parameterValues: {}, bypassed: false };
        const legacy: DeviceStateChunk = {
            version: 1,
            data: {
                modelA: 'balanced-grand',
                modelB: 'clear-grand',
                morphPosition: 0,
                layerBalance: 0,
                enabled: false,
            },
        };
        const defaultedPresent: DeviceStateChunk = {
            version: 1,
            data: {
                ...legacy.data,
                temperament: 0,
                hammerHardness: 0,
                velocityCurve: 1,
                stereoWidth: 0.6,
                toneTilt: 0,
            },
        };

        const legacySignature = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: legacy }],
        });
        const rewrittenSignature = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: defaultedPresent }],
        });

        expect(legacySignature).toBe(rewrittenSignature);
    });

    // A chunk that fails the Grand Boule schema hydrates as wholesale
    // defaults (`readGrandBouleDeviceState`'s fallback), so every rejected
    // chunk signs as the default projection — an undo of an edit on such a
    // chunk flips project truth to the defaulted form without changing what
    // the render plays.
    it('signs chunks that fail the Grand Boule decode as the default projection', () => {
        const device = { id: 'd1', type: 'grand-boule', parameterValues: {}, bypassed: false };

        const corruptSignature = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 1, data: { temperament: 9 } } }],
        });
        const foreignVersionSignature = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 2, data: { temperament: 9 } } }],
        });

        expect(corruptSignature).toBe(foreignVersionSignature);
    });

    // A `null` temperament leaf is present-but-invalid: the projection
    // rejects the chunk (absent defaults, `null` rejects — the `??`-less
    // check), and a rejected chunk hydrates as wholesale defaults, so it
    // signs as the default projection while a valid temperament discriminates.
    it('signs a null-temperament chunk as the default projection', () => {
        const device = { id: 'd1', type: 'grand-boule', parameterValues: {}, bypassed: false };
        const leaves = {
            modelA: 'mellow-grand',
            modelB: 'singing-grand',
            morphPosition: 0.73,
            layerBalance: -0.25,
            enabled: true,
            hammerHardness: 0.4,
            velocityCurve: 0.85,
            stereoWidth: 0.7,
            toneTilt: 0.35,
        };

        const nullTemperament = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 1, data: { ...leaves, temperament: null } } }],
        });
        const rejected = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 2, data: { ...leaves, temperament: 1 } } }],
        });
        const valid = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 1, data: { ...leaves, temperament: 1 } } }],
        });

        expect(nullTemperament).toBe(rejected);
        expect(nullTemperament).not.toBe(valid);
    });

    // The canonicalization keys on the device type, the discriminator the
    // offline hydration dispatches on: another native device's chunk carries
    // its own schema and keeps hashing raw.
    it('hashes a foreign device chunk raw instead of decoding it as Grand Boule state', () => {
        const device = { id: 'd1', type: 'fermenter', parameterValues: {}, bypassed: false };

        const absent = createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: { version: 1, data: { modelA: 'balanced-grand' } } }],
        });
        const folded = createTrackFreezeSourceSignature({
            clips: [],
            devices: [
                {
                    ...device,
                    deviceState: {
                        version: 1,
                        data: { modelA: 'balanced-grand', temperament: 0, velocityCurve: 1 },
                    },
                },
            ],
        });

        expect(absent).not.toBe(folded);
    });

    it('is independent of deviceState key insertion order', () => {
        const sigForward = createTrackFreezeSourceSignature({
            clips: [],
            devices: [
                {
                    id: 'd1',
                    type: 'grand-boule',
                    parameterValues: {},
                    bypassed: false,
                    deviceState: { data: { temperament: 1 }, version: 1 },
                },
            ],
        });
        const sigReversed = createTrackFreezeSourceSignature({
            clips: [],
            devices: [
                {
                    id: 'd1',
                    type: 'grand-boule',
                    parameterValues: {},
                    bypassed: false,
                    deviceState: { version: 1, data: { temperament: 1 } },
                },
            ],
        });

        // Chunk keys are serialized sorted, so declaration order is irrelevant.
        expect(sigForward).toBe(sigReversed);
    });

    it('signs a Bacteria chunk by its rendered modulation routing and ignores snapshot metadata', () => {
        const device = { id: 'd1', type: 'bacteria', parameterValues: {}, bypassed: false };
        const assignment = { sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false };
        const signatureFor = (input: {
            modAssignments: (typeof assignment)[];
            snapshots: { id: string; name: string; paramValues: Record<string, number> }[];
            exportMetadata: { label: string };
        }) =>
            createTrackFreezeSourceSignature({
                clips: [],
                devices: [
                    {
                        ...device,
                        deviceState: { version: 1, data: { ...input } },
                    },
                ],
            });
        const original = signatureFor({
            modAssignments: [assignment],
            snapshots: [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }],
            exportMetadata: { label: 'Guitar' },
        });

        expect(
            signatureFor({
                modAssignments: [assignment],
                snapshots: [{ id: 'A', name: 'A', paramValues: { mix: 0.9 } }],
                exportMetadata: { label: 'Bass' },
            })
        ).toBe(original);
        expect(
            signatureFor({
                modAssignments: [{ ...assignment, amount: 0.6 }],
                snapshots: [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }],
                exportMetadata: { label: 'Guitar' },
            })
        ).not.toBe(original);
        expect(
            signatureFor({
                modAssignments: [{ ...assignment, targetParam: 'mix' }],
                snapshots: [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }],
                exportMetadata: { label: 'Guitar' },
            })
        ).not.toBe(original);
    });

    it('signs a Bacteria chunk with no renderable modulation table like an absent chunk', () => {
        const device = { id: 'd1', type: 'bacteria', parameterValues: {}, bypassed: false };
        const absent = createTrackFreezeSourceSignature({ clips: [], devices: [device] });
        const signatureFor = (deviceState: DeviceStateChunk) =>
            createTrackFreezeSourceSignature({ clips: [], devices: [{ ...device, deviceState }] });

        expect(signatureFor({ version: 1, data: { snapshots: [{ id: 'A', name: 'A', paramValues: {} }] } })).toBe(
            absent
        );
        expect(signatureFor({ version: 1, data: { modAssignments: [] } })).toBe(absent);
        expect(
            signatureFor({
                version: 1,
                data: {
                    modAssignments: [
                        { sourceId: 'unknown-source', targetParam: 'band0_gain', amount: 0.4, bipolar: false },
                    ],
                },
            })
        ).toBe(absent);
    });

    // Every render-affecting clip field the freeze render reads must move the
    // signature, or a frozen track keeps replaying its stale buffer after the
    // edit (audit #4591).
    it.each([
        ['mute', { muted: true }],
        ['fade-in', { fadeInBeats: 1 }],
        ['fade-out', { fadeOutBeats: 1 }],
        ['audio content slip', { audioOffsetBeats: 2 }],
        ['midi content slip', { midiOffsetBeats: 2 }],
        ['audio buffer swap', { audioBufferId: 'buffer-2' }],
        ['asset hash', { assetHash: 'sha-x' }],
        ['stretch mode', { stretchMode: 'timestretch' }],
        ['stretch ratio', { stretchRatio: 1.5 }],
        ['loop toggle', { loopEnabled: true }],
        ['loop length', { loopLength: 2 }],
        ['clip gain', { gain: 0.5 }],
        ['start beat', { startBeat: 1 }],
        ['end beat', { endBeat: 5 }],
        ['clip type', { type: 'midi' }],
    ] as const)('changes when an edit is %s', (_edit, change) => {
        const base: Clip = ClipDummy.create({ id: 'c1', startBeat: 0, endBeat: 4, audioBufferId: 'buffer-1' });

        expect(signatureOf({ ...base, ...change })).not.toBe(signatureOf(base));
    });

    // The loop anchor (#4988) moves the loop region a start trim shows, and a
    // trim chain can return every other listed field to its frozen value while
    // the anchor differs — audit #4591's class again (#5198 review): the
    // frozen track must go stale on the anchor alone.
    it('changes when only the loop anchor differs on a looped clip', () => {
        const looped: Clip = ClipDummy.create({
            id: 'c1',
            startBeat: 2,
            endBeat: 10,
            audioBufferId: 'buffer-1',
            loopEnabled: true,
            loopLength: 4,
        });
        const anchoredAtZero: Clip = { ...looped, loopOriginBeat: 0 };

        expect(signatureOf({ ...anchoredAtZero, loopOriginBeat: 1 })).not.toBe(signatureOf(anchoredAtZero));
        expect(signatureOf(anchoredAtZero)).not.toBe(signatureOf(looped));
    });

    // The anchor reads only while the loop is on, and an anchor at the clip's
    // own start advances zero: both sign exactly as the absent anchor they
    // render as, per clipSignatureEntry's fold to the renderer's reading.
    it('signs an inert anchor as the unanchored reading the render takes', () => {
        const looped: Clip = ClipDummy.create({
            id: 'c1',
            startBeat: 2,
            endBeat: 10,
            audioBufferId: 'buffer-1',
            loopEnabled: true,
            loopLength: 4,
        });
        const anchoredAtItsOwnStart: Clip = { ...looped, loopOriginBeat: looped.startBeat };

        expect(signatureOf(anchoredAtItsOwnStart)).toBe(signatureOf(looped));

        const unlooped: Clip = { ...looped, loopEnabled: false };
        const keptStaleAnchor: Clip = { ...unlooped, loopOriginBeat: 5 };

        expect(signatureOf(keptStaleAnchor)).toBe(signatureOf(unlooped));
    });

    it('does not change when a field no renderer reads changes', () => {
        const base: Clip = ClipDummy.create({ id: 'c1', startBeat: 0, endBeat: 4, audioBufferId: 'buffer-1' });
        const renamed: Clip = { ...base, name: 'renamed', color: '#00ff00', locked: !base.locked };

        expect(signatureOf(base)).toBe(signatureOf(renamed));
    });

    describe('compressor Auto Makeup legacy reading', () => {
        function compressorSignature(parameterValues: Record<string, number>): string {
            return createTrackFreezeSourceSignature({
                clips: [],
                devices: [{ id: 'd1', type: 'builtin-compressor', parameterValues, bypassed: false }],
            });
        }

        it('signs a filled on switch as the absence a track frozen before the key existed was hashed from', () => {
            expect(compressorSignature({ 'comp-threshold': -24, 'comp-auto-makeup': 1 })).toBe(
                compressorSignature({ 'comp-threshold': -24 })
            );
        });

        it('changes the signature when the switch is turned off', () => {
            expect(compressorSignature({ 'comp-threshold': -24, 'comp-auto-makeup': 0 })).not.toBe(
                compressorSignature({ 'comp-threshold': -24, 'comp-auto-makeup': 1 })
            );
        });

        it('keeps the key in other device types', () => {
            const signatureFor = (parameterValues: Record<string, number>): string =>
                createTrackFreezeSourceSignature({
                    clips: [],
                    devices: [{ id: 'd1', type: 'reverb', parameterValues, bypassed: false }],
                });

            expect(signatureFor({ 'comp-auto-makeup': 1 })).not.toBe(signatureFor({}));
        });
    });

    describe('limiter Auto Makeup legacy reading', () => {
        function limiterSignature(parameterValues: Record<string, number>): string {
            return createTrackFreezeSourceSignature({
                clips: [],
                devices: [{ id: 'd1', type: 'builtin-limiter', parameterValues, bypassed: false }],
            });
        }

        it('signs a filled on switch as the absence a track frozen before the key existed was hashed from', () => {
            expect(limiterSignature({ 'lim-threshold': -24, 'lim-auto-makeup': 1 })).toBe(
                limiterSignature({ 'lim-threshold': -24 })
            );
        });

        it('changes the signature when the switch is turned off', () => {
            expect(limiterSignature({ 'lim-threshold': -24, 'lim-auto-makeup': 0 })).not.toBe(
                limiterSignature({ 'lim-threshold': -24, 'lim-auto-makeup': 1 })
            );
        });
    });
});

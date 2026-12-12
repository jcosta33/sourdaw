import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    getCrdtDoc,
    inspectCurrentAgentProjectRepairState,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { createDefaultToasterDeviceState, getToasterPresetDeviceState } from '#/modules/Toaster/useCases';

import { captureAgentProjectInspectionState } from '../captureCommandBatchPreflightState';

function trackRow(id: string, kind: 'master' | 'midi', outputId: string): Record<string, unknown> {
    return {
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ clips: [], id: `alt-${id}`, name: 'Alternative 1' }],
        armed: false,
        automationMode: 'read',
        clips: [],
        collapsed: false,
        color: 'oklch(0.40 0.08 150)',
        devices: [],
        disabled: false,
        followChordTrack: false,
        freezeState: { status: 'unfrozen' },
        frozen: false,
        gain: 0.8,
        groupId: null,
        height: 80,
        hidden: false,
        id,
        inputId: null,
        inputMonitoring: 'auto',
        kind,
        midiFx: [],
        midiOutputTrackId: null,
        muted: false,
        name: id,
        notes: '',
        outputId,
        pan: 0,
        parentId: null,
        sends: [],
        soloSafe: false,
        soloed: false,
        vcaGroupId: null,
    };
}

function track(id: string): Record<string, unknown> {
    return trackRow(id, 'midi', 'master');
}

function trackSharingAlternativeId(id: string, alternativeId: string): Record<string, unknown> {
    return {
        ...track(id),
        activeAlternativeId: alternativeId,
        alternatives: [{ clips: [], id: alternativeId, name: 'Alternative 1' }],
    };
}

function trackWithKit(id: string, deviceId: string, deviceState: unknown, type = 'toaster'): Record<string, unknown> {
    return {
        ...track(id),
        devices: [{ id: deviceId, type, deviceState, name: type, bypassed: false, parameterValues: {} }],
    };
}

function masterBus(): Record<string, unknown> {
    return trackRow('master', 'master', 'hw_out');
}

function tracksSlot(tracks: readonly Record<string, unknown>[]): Record<string, unknown> {
    return { selectedTrackId: null, tracks };
}

function arrangement(id: string, tracks: Record<string, unknown>): Record<string, unknown> {
    return {
        automation: { lanes: [] },
        id,
        markers: { markers: [], sections: [] },
        midi: { ccByClipId: {}, notesByClipId: {}, pitchBendByClipId: {} },
        name: 'Arrangement 1',
        takeLanes: { lanes: [] },
        tempoMap: { changes: [] },
        timeSignatureMap: { changes: [] },
        tracks,
    };
}

/**
 * A snapshot as builds before #3533 wrote one: `takeSnapshot` copied the live
 * track store wholesale, so the transient `ghostClips` field rode into the
 * document, and a lane can still carry the retired `virginTerritory` flag. The
 * store rebuilds both away on hydrate, and unless that discard is declared the
 * detector reads the rebuild as unrecoverable loss and refuses every edit and
 * every save the document will ever see.
 */
function arrangementWithDiscardedKeys(id: string, tracks: Record<string, unknown>): Record<string, unknown> {
    return {
        ...arrangement(id, { ...tracks, ghostClips: [] }),
        automation: {
            lanes: [{ id: 'lane-gain', trackId: 'track-a', parameterId: 'gain', points: [], virginTerritory: true }],
        },
    };
}

/**
 * The wire encoding `grooveTemplateAutomergeStorage` writes: entity maps keyed
 * by id, each carrying a tombstone flag beside its value, under a schema
 * version. Nothing in the store's own shape looks like this — that is the whole
 * point of the encoding, and the property this fixture reproduces from a real
 * poisoned document.
 */
function encodedGrooveTemplates(): Record<string, unknown> {
    return {
        schemaVersion: 1,
        assignments: {},
        templates: {
            'groove-straight': {
                deleted: false,
                value: {
                    id: 'groove-straight',
                    name: 'Straight',
                    schemaVersion: 1,
                    subdivision: '1/16',
                    slots: [],
                    provenance: { type: 'builtin', sourceId: 'straight' },
                },
            },
        },
    };
}

function seedRootDocument(slots: Record<string, unknown>): void {
    createCrdtDoc('root');
    mutateCrdtDoc<Record<string, unknown>>({
        id: 'root',
        changeFn: (doc) => {
            for (const [slot, value] of Object.entries(slots)) {
                doc[slot] = value;
            }
        },
    });
}

function trackWithGainClips(): Record<string, unknown> {
    return {
        ...track('track-a'),
        clips: ['clip-left', 'clip-right'].map((id, index) => ({
            id,
            trackId: 'track-a',
            name: id,
            startBeat: index * 2,
            endBeat: index * 2 + 2,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ffffff',
            locked: false,
            muted: false,
        })),
    };
}

function copiedGainEnvelopes(pointId: string): Record<string, unknown> {
    return {
        envelopes: Object.fromEntries(
            ['clip-left', 'clip-right'].map((clipId) => [
                clipId,
                {
                    clipId,
                    enabled: true,
                    points: [{ id: pointId, beatOffset: 0, gainDb: -6 }],
                },
            ])
        ),
    };
}

describe('agent project repair inspection', () => {
    beforeEach(() => {
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 1)
        );
        vi.stubGlobal(
            'cancelAnimationFrame',
            vi.fn(() => undefined)
        );
        registerCrdtStorageRuntime();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
    });

    afterEach(() => {
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
    });

    it('does not require repair for arrangement snapshots that copy the live track ids', () => {
        const tracks = tracksSlot([masterBus(), track('track-a'), track('track-b')]);
        seedRootDocument({
            tracks,
            // An arrangement is an arrangement *of* those tracks: the snapshot
            // repeats their ids, and every clip, alternative and device id under
            // them, by design.
            arrangements: {
                activeArrangementId: 'arrangement-1',
                arrangements: [arrangement('arrangement-1', tracks)],
            },
            grooveTemplates: encodedGrooveTemplates(),
        });

        expect(inspectCurrentAgentProjectRepairState()).toBeNull();
    });

    it('does not require repair when two arrangement snapshots repeat one another’s track ids', () => {
        const tracks = tracksSlot([masterBus(), track('track-a'), track('track-b')]);
        seedRootDocument({
            tracks,
            // The ordinary state after `duplicateArrangement`: the clone keeps
            // every track, clip and alternative id of the arrangement it was
            // copied from, and only its own `id` is reminted. Each snapshot's
            // contents are a namespace of their own, so those repeats are not
            // collisions.
            arrangements: {
                activeArrangementId: 'arrangement-1',
                arrangements: [arrangement('arrangement-1', tracks), arrangement('arrangement-2', tracks)],
            },
            grooveTemplates: encodedGrooveTemplates(),
        });

        expect(inspectCurrentAgentProjectRepairState()).toBeNull();
    });

    it('does not require repair for a snapshot carrying keys the arrangement store discards on purpose', () => {
        const tracks = tracksSlot([masterBus(), track('track-a')]);
        seedRootDocument({
            tracks,
            arrangements: {
                activeArrangementId: 'arrangement-1',
                arrangements: [arrangementWithDiscardedKeys('arrangement-1', tracks)],
            },
            grooveTemplates: encodedGrooveTemplates(),
        });

        expect(inspectCurrentAgentProjectRepairState()).toBeNull();
    });

    it('still reports a raw projection loss on a slot the store projects directly', () => {
        seedRootDocument({
            tracks: tracksSlot([masterBus(), track('track-a')]),
            // `transport` carries no custom encoding, so its sanitizer output is
            // the store's own shape and containment is a real question there.
            transport: { unprojectedKey: 'lost' },
        });

        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            repairCandidates: [{ targetIds: ['@project/raw/transport'] }],
            status: 'repair-required',
        });
    });

    it.each(['authored-point', 'track-a'])(
        'admits old saved gain envelopes whose clip-local point id is %s',
        (pointId) => {
            seedRootDocument({
                tracks: tracksSlot([masterBus(), trackWithGainClips()]),
                // Split and duplicate preserve authored point ids. The point is
                // addressed by clipId plus pointId, even when its id equals a track's.
                gainEnvelopes: copiedGainEnvelopes(pointId),
            });
            const current = getCrdtDoc('root');
            if (!current) {
                throw new Error('Expected saved project');
            }
            const loaded = Automerge.load(Automerge.save(current));
            expect(loaded).toEqual(current);
            replaceCrdtDocInLineage({ id: 'root', doc: loaded });
            expect(inspectCurrentAgentProjectRepairState()).toBeNull();
        }
    );

    it('admits a saved chord track whose first write copied its events into the migration base', () => {
        seedRootDocument({ tracks: tracksSlot([masterBus(), track('track-a')]) });
        // A demo, template or import writes the chord slot for the first time
        // with chords in it; the store records that state as the slot's merge
        // base, repeating every live chord id.
        chordTrackStore.set({
            enabled: true,
            events: [
                { id: 'chord-1', beat: 0, root: 0, quality: 'major', duration: 4 },
                { id: 'chord-2', beat: 4, root: 7, quality: 'min7', duration: 4 },
            ],
        });
        flushAutomergeStorageWrites();
        const current = getCrdtDoc('root');
        if (!current) {
            throw new Error('Expected saved project');
        }
        expect(current.chordTrack).toMatchObject({
            events: { 'chord-1': { deleted: false }, 'chord-2': { deleted: false } },
            migrationBase: { events: [{ id: 'chord-1' }, { id: 'chord-2' }] },
        });
        replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load(Automerge.save(current)) });

        expect(inspectCurrentAgentProjectRepairState()).toBeNull();
    });

    it('requires repair for duplicate point ids within one clip envelope', () => {
        seedRootDocument({
            tracks: tracksSlot([masterBus(), trackWithGainClips()]),
            gainEnvelopes: {
                envelopes: {
                    'clip-left': {
                        clipId: 'clip-left',
                        enabled: true,
                        points: [
                            { id: 'repeated-point', beatOffset: 0, gainDb: -6 },
                            { id: 'repeated-point', beatOffset: 1, gainDb: -12 },
                        ],
                    },
                },
            },
        });
        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });

    it('keeps gain-point scoping confined to the canonical gain envelope point rows', () => {
        seedRootDocument({
            tracks: tracksSlot([masterBus(), trackWithGainClips()]),
            gainEnvelopes: copiedGainEnvelopes('authored-point'),
            // A repeated global track id is still a conflict when gain rows
            // carry independently scoped point ids in the same document.
            otherEntities: [{ id: 'track-a' }],
        });
        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });

    it.each(['active tracks', 'arrangement snapshot'])(
        'admits two saved Toaster kits with the same kit-local pattern id in %s',
        (location) => {
            const initial = trackWithKit('track-a', 'toaster-a', createDefaultToasterDeviceState());
            const factory = getToasterPresetDeviceState('909-punchy');
            expect(factory?.data.kit).toMatchObject({ patterns: [{ id: 'A1' }] });
            const second = trackWithKit('track-b', 'toaster-b', factory);
            const oneKit = tracksSlot([masterBus(), initial]);
            expect(
                captureAgentProjectInspectionState({ projectDocument: { tracks: oneKit }, targetIds: [] })
            ).toMatchObject({ projectInvariantsValid: true });

            const twoKits = tracksSlot([masterBus(), initial, second]);
            seedRootDocument(
                location === 'active tracks'
                    ? { tracks: twoKits }
                    : {
                          tracks: oneKit,
                          arrangements: {
                              activeArrangementId: 'arrangement-1',
                              arrangements: [arrangement('arrangement-1', twoKits)],
                          },
                      }
            );
            const current = getCrdtDoc('root');
            if (!current) {
                throw new Error('Expected saved project');
            }
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load(Automerge.save(current)) });
            expect(inspectCurrentAgentProjectRepairState()).toBeNull();
        }
    );

    it('requires repair when IDs outside the pattern lists collide across two saved Toasters', () => {
        const state = createDefaultToasterDeviceState();
        const kit = state.data.kit;
        if (kit === null || typeof kit !== 'object' || Array.isArray(kit)) {
            throw new Error('Expected a serialized Toaster kit');
        }
        expect(kit.patterns).toMatchObject([{ id: 'A1' }]);

        const withTag = (id: string) => ({ ...state, data: { ...state.data, kit: { ...kit, fixtureTag: { id } } } });
        const first = trackWithKit('track-a', 'toaster-a', withTag('tone-tag'));
        const second = (tagId: string) => trackWithKit('track-b', 'toaster-b', withTag(tagId));
        expect(
            captureAgentProjectInspectionState({
                projectDocument: { tracks: tracksSlot([masterBus(), first, second('other-tag')]) },
                targetIds: [],
            })
        ).toMatchObject({ projectInvariantsValid: true });

        seedRootDocument({ tracks: tracksSlot([masterBus(), first, second('tone-tag')]) });
        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });

    it.each([
        {
            description: 'both patterns in one Toaster',
            tracks: [
                trackWithKit('track-a', 'toaster-a', {
                    version: 1,
                    data: { kit: { patterns: [{ id: 'A1' }, { id: 'A1' }] } },
                }),
            ],
        },
        {
            description: 'both device ids',
            tracks: [
                trackWithKit('track-a', 'same-device', createDefaultToasterDeviceState()),
                trackWithKit('track-b', 'same-device', createDefaultToasterDeviceState()),
            ],
        },
        {
            description: 'another device has the same structured path but no Toaster identity',
            tracks: [
                trackWithKit(
                    'track-a',
                    'other-a',
                    { version: 1, data: { kit: { patterns: [{ id: 'a' }] } } },
                    'fermenter'
                ),
                trackWithKit(
                    'track-b',
                    'other-b',
                    { version: 1, data: { kit: { patterns: [{ id: 'a' }] } } },
                    'fermenter'
                ),
            ],
        },
    ])('retains duplicate rejection when $description collide', ({ tracks }) => {
        seedRootDocument({ tracks: tracksSlot([masterBus(), ...tracks]) });
        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });

    it('still requires repair when one id is genuinely used twice inside the live project', () => {
        seedRootDocument({
            // Two distinct tracks sharing one alternative id. `inspectStagedProjectDocument`
            // walks track ids and never descends into alternatives, so only the
            // whole-document duplicate scan can see this collision.
            tracks: tracksSlot([
                masterBus(),
                trackSharingAlternativeId('track-a', 'alt-shared'),
                trackSharingAlternativeId('track-b', 'alt-shared'),
            ]),
        });

        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });

    it('still requires repair when two arrangement snapshots carry the same arrangement id', () => {
        const tracks = tracksSlot([masterBus(), track('track-a')]);
        seedRootDocument({
            tracks,
            // `duplicateArrangement` remints only the clone's own `id`, so a
            // repeated one is a real collision: `syncCurrentArrangementToStore`
            // overwrites every snapshot matching the active id and destroys the
            // other arrangement's tracks, clips and MIDI.
            arrangements: {
                activeArrangementId: 'arrangement-1',
                arrangements: [arrangement('arrangement-1', tracks), arrangement('arrangement-1', tracks)],
            },
        });

        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });

    it('still requires repair when one arrangement snapshot collides with itself', () => {
        seedRootDocument({
            tracks: tracksSlot([masterBus(), track('track-a')]),
            arrangements: {
                activeArrangementId: 'arrangement-1',
                arrangements: [
                    arrangement('arrangement-1', tracksSlot([masterBus(), track('track-a'), track('track-a')])),
                ],
            },
        });

        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({
            projectInvariantsValid: false,
            status: 'repair-required',
        });
    });
});

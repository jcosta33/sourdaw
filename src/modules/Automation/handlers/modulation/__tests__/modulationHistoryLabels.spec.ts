import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getPlannedDisplayTrackState } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type Modulator } from '../../../models/Modulator';
import { modulationStore } from '../../../stores/modulationStore';
import { setModulationDisplayDependencies } from '../../../useCases/modulation/setModulationDisplayDependencies';
import { handleAddMapping } from '../handleAddMapping';
import { handleRemoveMapping } from '../handleRemoveMapping';

const mapping = {
    targetTrackId: 'track-1',
    targetDeviceId: 'device-1',
    targetParamId: 'filter-cutoff',
    amount: 0.4,
};

function labelAfter(prior: AppAction): string {
    const action = { type: 'addMapping', payload: { modulatorId: 'mod-1', mapping } } as const;
    const context = { actions: [prior, action], actionIndex: 1 };
    return handleAddMapping.describe(action, context).label;
}

const modulator: Modulator = {
    id: 'mod-1',
    name: 'Filter wobble',
    trackId: 'track-1',
    kind: 'lfo',
    config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 1 },
    mappings: [],
    enabled: true,
};

beforeEach(() => {
    setModulationDisplayDependencies({
        getPlannedDisplayTrackState,
        getParameterName: (type, id) => {
            if (type !== 'builtin-filter' || id !== 'filter-cutoff') {
                return undefined;
            }
            return 'Cutoff';
        },
    });
    const track = createTrack({ name: 'Bass', kind: 'audio' });
    trackStore.set({
        tracks: [
            {
                ...track,
                id: 'track-1',
                devices: [
                    {
                        id: 'device-1',
                        name: 'Warm filter',
                        type: 'builtin-filter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        ],
        selectedTrackId: null,
    });
    modulationStore.set({ modulators: [modulator] });
});

afterEach(() => {
    trackStore.set({ tracks: [], selectedTrackId: null });
    modulationStore.set({ modulators: [] });
});

describe('modulation mapping history labels', () => {
    it('uses the track state left by earlier batch actions', () => {
        const rename = { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Sub bass' } } as const;
        expect(labelAfter(rename)).toBe('Map Filter wobble to Sub bass · Warm filter · Cutoff');
        const remove = { type: 'removeTrack', payload: { trackId: 'track-1' } } as const;
        expect(labelAfter(remove)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        const removeAll = { type: 'removeAllTracks' } as const;
        const discard = { type: 'discardCreatedTrack', payload: { trackId: 'track-1' } } as const;
        const discardMany = { type: 'discardCreatedTracks', payload: { trackIds: ['track-1'] } } as const;
        for (const removal of [removeAll, discard, discardMany]) {
            expect(labelAfter(removal)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        }
        const discardOther = { type: 'discardCreatedTrack', payload: { trackId: 'other' } } as const;
        const discardOthers = { type: 'discardCreatedTracks', payload: { trackIds: ['other'] } } as const;
        const discardStems: Extract<AppAction, { type: 'discardImportedStemSet' }> = {
            type: 'discardImportedStemSet',
            payload: { folderId: 'folder', stemTrackIds: ['stem'], guards: [] },
        };
        for (const removal of [discardOther, discardOthers, discardStems]) {
            expect(labelAfter(removal)).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        }
        const discardTargetStem = {
            ...discardStems,
            payload: { ...discardStems.payload, stemTrackIds: ['track-1'] },
        };
        expect(labelAfter(discardTargetStem)).toBe(
            'Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)'
        );
    });

    it('only holds display labels for tracks involved in a bulk restore', () => {
        const restore = {
            trackId: 'other',
            trackSnapshot: { id: 'other' },
            trackName: 'Other',
            trackKind: 'audio',
            trackGain: 1,
            trackParentId: null,
            trackIndex: 0,
            wasSelected: false,
            routingPatches: [],
            automationLaneSnapshots: [],
            clipSatellites: [],
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            takeLaneSnapshots: [],
            sidechainRouteSnapshots: [],
            ownedModulatorSnapshots: [],
            incomingModulationMappingSnapshots: [],
        } as const;
        const unrelated = { type: 'restoreTracks', payload: { restores: [restore] } } as const;
        expect(labelAfter(unrelated)).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        const affected = { ...restore, trackId: 'track-1' };
        const related = { type: 'restoreTracks', payload: { restores: [affected] } } as const;
        expect(labelAfter(related)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        const siblingRestore = {
            ...restore,
            batchRestoreTracks: [{ trackId: 'track-1', trackIndex: 0 }],
        };
        const viaBatchSibling = { type: 'restoreTracks', payload: { restores: [siblingRestore] } } as const;
        expect(labelAfter(viaBatchSibling)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
    });

    it('names the source and destination on add and remove while preserving the mapping in replay actions', () => {
        const added = handleAddMapping.describe({ type: 'addMapping', payload: { modulatorId: 'mod-1', mapping } });
        expect(added.label).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        expect(added.inverseAction).toEqual({
            type: 'removeMapping',
            payload: {
                modulatorId: 'mod-1',
                target: {
                    targetTrackId: mapping.targetTrackId,
                    targetDeviceId: mapping.targetDeviceId,
                    targetParamId: mapping.targetParamId,
                },
                expectedMapping: mapping,
            },
        });

        modulationStore.set({ modulators: [{ ...modulator, mappings: [mapping] }] });
        const target = {
            targetTrackId: mapping.targetTrackId,
            targetDeviceId: mapping.targetDeviceId,
            targetParamId: mapping.targetParamId,
        };
        const removed = handleRemoveMapping.describe({
            type: 'removeMapping',
            payload: { modulatorId: 'mod-1', target },
        });
        expect(removed.label).toBe('Remove Filter wobble mapping to Bass · Warm filter · Cutoff');
        expect(removed.inverseAction).toEqual({
            type: 'addMapping',
            payload: { modulatorId: 'mod-1', mapping, expectedAbsent: true },
        });
    });

    it('uses the batch-projected track state and unresolved fallback when removing a mapping', () => {
        modulationStore.set({ modulators: [{ ...modulator, mappings: [mapping] }] });
        const target = {
            targetTrackId: mapping.targetTrackId,
            targetDeviceId: mapping.targetDeviceId,
            targetParamId: mapping.targetParamId,
        };
        const removeAction = { type: 'removeMapping', payload: { modulatorId: 'mod-1', target } } as const;
        const rename = { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Sub bass' } } as const;
        expect(handleRemoveMapping.describe(removeAction, { actions: [rename, removeAction], actionIndex: 1 }).label).toBe(
            'Remove Filter wobble mapping to Sub bass · Warm filter · Cutoff'
        );
        const remove = { type: 'removeTrack', payload: { trackId: 'track-1' } } as const;
        expect(handleRemoveMapping.describe(removeAction, { actions: [remove, removeAction], actionIndex: 1 }).label).toBe(
            'Remove Filter wobble mapping to track-1 · device-1 · filter-cutoff (unresolved)'
        );
    });

    it('falls back to modulator id when modulator name is blank or whitespace-only', () => {
        for (const blankName of ['', '   ']) {
            modulationStore.set({ modulators: [{ ...modulator, name: blankName, mappings: [] }] });
            const added = handleAddMapping.describe({
                type: 'addMapping',
                payload: { modulatorId: 'mod-1', mapping },
            });
            expect(added.label).toBe('Map mod-1 to Bass · Warm filter · Cutoff');

            modulationStore.set({ modulators: [{ ...modulator, name: blankName, mappings: [mapping] }] });
            const removed = handleRemoveMapping.describe({
                type: 'removeMapping',
                payload: {
                    modulatorId: 'mod-1',
                    target: {
                        targetTrackId: mapping.targetTrackId,
                        targetDeviceId: mapping.targetDeviceId,
                        targetParamId: mapping.targetParamId,
                    },
                },
            });
            expect(removed.label).toBe('Remove mod-1 mapping to Bass · Warm filter · Cutoff');
        }
    });

    it('uses an unresolved label after unprojected organize, flatten, and bounce actions', () => {
        const organizeRename = {
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 'track-1', newName: 'Organized Bass' }] },
        } as const;
        const organizeReplacement = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [],
                replacementTracks: [{ trackId: 'track-1', name: 'Replaced', color: '#fff', parentId: null }],
            },
        } as const;
        const organizeRemoveFolder = {
            type: 'autoOrganizeProject',
            payload: { tracks: [], removeFolderIds: ['track-1'] },
        } as const;
        const organizeRestoreFolder = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [],
                restoreFolders: [{ folderId: 'track-1', index: 0, trackJson: '{}' }],
            },
        } as const;
        const flatten = { type: 'flattenTrack', payload: { trackId: 'track-1' } } as const;
        const bounce = { type: 'bounceInPlace', payload: { trackId: 'track-1' } } as const;
        for (const affected of [
            organizeRename,
            organizeReplacement,
            organizeRemoveFolder,
            organizeRestoreFolder,
            flatten,
            bounce,
        ]) {
            expect(labelAfter(affected)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        }

        const organizeOther = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [{ trackId: 'other', newName: 'Other' }],
                replacementTracks: [{ trackId: 'other', name: 'Other', color: '#fff', parentId: null }],
                removeFolderIds: ['other'],
                restoreFolders: [{ folderId: 'other', index: 0, trackJson: '{}' }],
            },
        } as const;
        const organizeColorOnly = {
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 'track-1', color: '#123456' }] },
        } as const;
        const flattenOther = { type: 'flattenTrack', payload: { trackId: 'other' } } as const;
        const bounceOther = { type: 'bounceInPlace', payload: { trackId: 'other' } } as const;
        for (const unrelated of [organizeOther, organizeColorOnly, flattenOther, bounceOther]) {
            expect(labelAfter(unrelated)).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        }
    });

    it('uses an unresolved label after an unprojected preset replacement', () => {
        const preset = {
            type: 'loadPreset',
            payload: {
                presetId: 'preset',
                trackId: 'track-1',
                expectedBefore: { id: 'track-1', kind: 'audio', devices: [] },
                expectedFrozen: false,
                devices: [],
            },
        } as const;
        expect(labelAfter(preset)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        const otherPreset = { ...preset, payload: { ...preset.payload, trackId: 'other-track' } } as const;
        const otherPlugin = {
            type: 'loadExternalPlugin',
            payload: { pluginId: 'plugin', trackId: 'other-track' },
        } as const;
        const newTrackPlugin = { type: 'loadExternalPlugin', payload: { pluginId: 'plugin' } } as const;
        for (const unrelated of [otherPreset, otherPlugin, newTrackPlugin]) {
            expect(labelAfter(unrelated)).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        }
        const affectedPlugin = {
            ...otherPlugin,
            payload: { ...otherPlugin.payload, trackId: 'track-1' },
        } as const;
        expect(labelAfter(affectedPlugin)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
    });

    it('names a device restored by an earlier preset-chain action', () => {
        const restore = {
            type: 'restorePresetDeviceChain',
            payload: {
                trackId: 'track-1',
                expectedBefore: { id: 'track-1', kind: 'audio', devices: [] },
                expectedFrozen: false,
                replacementDevices: [
                    {
                        id: 'device-1',
                        name: 'Restored filter',
                        type: 'builtin-filter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        } as const;
        expect(labelAfter(restore)).toBe('Map Filter wobble to Bass · Restored filter · Cutoff');
    });

    it('identifies an unresolved destination without losing the original mapping', () => {
        const unresolved = { ...mapping, targetDeviceId: 'missing-device' };
        const described = handleAddMapping.describe({
            type: 'addMapping',
            payload: { modulatorId: 'mod-1', mapping: unresolved },
        });
        expect(described.label).toBe('Map Filter wobble to track-1 · missing-device · filter-cutoff (unresolved)');
        expect(described.redoAction).toEqual({
            type: 'addMapping',
            payload: { modulatorId: 'mod-1', mapping: unresolved, expectedAbsent: true },
        });
        modulationStore.set({ modulators: [{ ...modulator, mappings: [unresolved] }] });
        const removed = handleRemoveMapping.describe({
            type: 'removeMapping',
            payload: { modulatorId: 'mod-1', target: unresolved },
        });
        expect(removed.label).toBe(
            'Remove Filter wobble mapping to track-1 · missing-device · filter-cutoff (unresolved)'
        );
        expect(removed.inverseAction).toEqual({
            type: 'addMapping',
            payload: { modulatorId: 'mod-1', mapping: unresolved, expectedAbsent: true },
        });
    });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getPlannedDisplayTrackState } from '#/modules/Arrangement/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type Modulator } from '../../../models/Modulator';
import { modulationStore } from '../../../stores/modulationStore';
import { setModulationDisplayDependencies } from '../../../useCases/modulation/setModulationDisplayDependencies';
import { handleAddMapping } from '../handleAddMapping';
import { handleRemoveMapping } from '../handleRemoveMapping';

type ActionOf<Type extends AppAction['type']> = Extract<AppAction, { type: Type }>;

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
        const rename: ActionOf<'renameTrack'> = {
            type: 'renameTrack',
            payload: { trackId: 'track-1', name: 'Sub bass' },
        };
        expect(labelAfter(rename)).toBe('Map Filter wobble to Sub bass · Warm filter · Cutoff');
        const remove: ActionOf<'removeTrack'> = { type: 'removeTrack', payload: { trackId: 'track-1' } };
        expect(labelAfter(remove)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        const removeAll: ActionOf<'removeAllTracks'> = { type: 'removeAllTracks' };
        const consolidateAll: ActionOf<'consolidateAllTracks'> = { type: 'consolidateAllTracks' };
        const discard: ActionOf<'discardCreatedTrack'> = {
            type: 'discardCreatedTrack',
            payload: { trackId: 'track-1' },
        };
        const discardMany: ActionOf<'discardCreatedTracks'> = {
            type: 'discardCreatedTracks',
            payload: { trackIds: ['track-1'] },
        };
        for (const removal of [removeAll, consolidateAll, discard, discardMany]) {
            expect(labelAfter(removal)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        }
        const discardOther: ActionOf<'discardCreatedTrack'> = {
            type: 'discardCreatedTrack',
            payload: { trackId: 'other' },
        };
        const discardOthers: ActionOf<'discardCreatedTracks'> = {
            type: 'discardCreatedTracks',
            payload: { trackIds: ['other'] },
        };
        const discardStems: ActionOf<'discardImportedStemSet'> = {
            type: 'discardImportedStemSet',
            payload: { folderId: 'folder', stemTrackIds: ['stem'], guards: [] },
        };
        for (const removal of [discardOther, discardOthers, discardStems]) {
            expect(labelAfter(removal)).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        }
        const discardTargetStem: ActionOf<'discardImportedStemSet'> = {
            ...discardStems,
            payload: { ...discardStems.payload, stemTrackIds: ['track-1'] },
        };
        expect(labelAfter(discardTargetStem)).toBe(
            'Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)'
        );
    });

    it('only holds display labels for tracks involved in a bulk restore', () => {
        const restore: ActionOf<'restoreTracks'>['payload']['restores'][number] = {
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
        };
        const unrelated: ActionOf<'restoreTracks'> = { type: 'restoreTracks', payload: { restores: [restore] } };
        expect(labelAfter(unrelated)).toBe('Map Filter wobble to Bass · Warm filter · Cutoff');
        const affected = { ...restore, trackId: 'track-1' };
        const related: ActionOf<'restoreTracks'> = { type: 'restoreTracks', payload: { restores: [affected] } };
        expect(labelAfter(related)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        const siblingRestore = {
            ...restore,
            batchRestoreTracks: [{ trackId: 'track-1', trackIndex: 0 }],
        };
        const viaBatchSibling: ActionOf<'restoreTracks'> = {
            type: 'restoreTracks',
            payload: { restores: [siblingRestore] },
        };
        expect(labelAfter(viaBatchSibling)).toBe(
            'Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)'
        );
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
        const removeLabelAfter = (prior: AppAction): string =>
            handleRemoveMapping.describe(removeAction, { actions: [prior, removeAction], actionIndex: 1 }).label;
        const rename = { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Sub bass' } } as const;
        expect(removeLabelAfter(rename)).toBe('Remove Filter wobble mapping to Sub bass · Warm filter · Cutoff');
        const remove = { type: 'removeTrack', payload: { trackId: 'track-1' } } as const;
        expect(removeLabelAfter(remove)).toBe(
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

    it('uses an unresolved label after unprojected organize, flatten, bounce, and restore actions', () => {
        const organizeRename: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 'track-1', newName: 'Organized Bass' }] },
        };
        const organizeReplacement: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [],
                replacementTracks: [{ trackId: 'track-1', name: 'Replaced', color: '#fff', parentId: null }],
            },
        };
        const organizeGuardedRenamed: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [],
                expectedTracks: [{ trackId: 'track-1', name: 'Bass', color: '#000', parentId: null }],
                replacementTracks: [{ trackId: 'track-1', name: 'Renamed Bass', color: '#000', parentId: null }],
            },
        };
        const organizeRemoveFolder: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: { tracks: [], removeFolderIds: ['track-1'] },
        };
        const organizeRestoreFolder: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [],
                restoreFolders: [{ folderId: 'track-1', index: 0, trackJson: '{}' }],
            },
        };
        const flatten: ActionOf<'flattenTrack'> = { type: 'flattenTrack', payload: { trackId: 'track-1' } };
        const bounce: ActionOf<'bounceInPlace'> = { type: 'bounceInPlace', payload: { trackId: 'track-1' } };

        const trackClipStateSnapshot = (
            trackId: string
        ): ActionOf<'restoreTrackClipStates'>['payload']['replacement'][number] => ({
            trackId,
            clips: [],
            trackFields: {
                kind: 'audio',
                devices: [],
                frozen: false,
                freezeState: { status: 'unfrozen' },
                activeAlternativeId: 'alt-1',
                alternatives: [],
            },
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            clipSatellites: [],
            clipAutomationLanes: [],
        });

        const restoreClipStatesTarget: ActionOf<'restoreTrackClipStates'> = {
            type: 'restoreTrackClipStates',
            payload: { expected: [], replacement: [trackClipStateSnapshot('track-1')] },
        };
        const restoreGroupRemoveFolder: ActionOf<'restoreTrackGroupMemberships'> = {
            type: 'restoreTrackGroupMemberships',
            payload: { expected: [], replacement: [], removeFolderId: 'track-1' },
        };
        const folderSnapshot = (
            id: string
        ): NonNullable<ActionOf<'restoreTrackGroupMemberships'>['payload']['restoreFolder']> => ({
            id,
            name: 'Folder',
            color: '#fff',
            parentId: null,
            collapsed: false,
            hidden: false,
            disabled: false,
            height: 80,
            outputId: 'master',
            notes: '',
            initialAlternativeId: 'alt-1',
            index: 0,
        });
        const restoreGroupRestoreFolder: ActionOf<'restoreTrackGroupMemberships'> = {
            type: 'restoreTrackGroupMemberships',
            payload: { expected: [], replacement: [], restoreFolder: folderSnapshot('track-1') },
        };

        for (const affected of [
            organizeRename,
            organizeReplacement,
            organizeGuardedRenamed,
            organizeRemoveFolder,
            organizeRestoreFolder,
            flatten,
            bounce,
            restoreClipStatesTarget,
            restoreGroupRemoveFolder,
            restoreGroupRestoreFolder,
        ]) {
            expect(labelAfter(affected)).toBe('Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)');
        }

        const organizeOther: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [{ trackId: 'other', newName: 'Other' }],
                replacementTracks: [{ trackId: 'other', name: 'Other', color: '#fff', parentId: null }],
                removeFolderIds: ['other'],
                restoreFolders: [{ folderId: 'other', index: 0, trackJson: '{}' }],
            },
        };
        const organizeColorOnly: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 'track-1', color: '#123456' }] },
        };
        const organizeGuardedSameName: ActionOf<'autoOrganizeProject'> = {
            type: 'autoOrganizeProject',
            payload: {
                tracks: [],
                expectedTracks: [{ trackId: 'track-1', name: 'Bass', color: '#000', parentId: null }],
                replacementTracks: [{ trackId: 'track-1', name: 'Bass', color: '#123456', parentId: 'folder-1' }],
            },
        };
        const flattenOther: ActionOf<'flattenTrack'> = { type: 'flattenTrack', payload: { trackId: 'other' } };
        const bounceOther: ActionOf<'bounceInPlace'> = { type: 'bounceInPlace', payload: { trackId: 'other' } };
        const restoreClipStatesOther: ActionOf<'restoreTrackClipStates'> = {
            type: 'restoreTrackClipStates',
            payload: { expected: [], replacement: [trackClipStateSnapshot('other')] },
        };
        const restoreGroupOther: ActionOf<'restoreTrackGroupMemberships'> = {
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                removeFolderId: 'other',
                restoreFolder: folderSnapshot('other'),
            },
        };
        for (const unrelated of [
            organizeOther,
            organizeColorOnly,
            organizeGuardedSameName,
            flattenOther,
            bounceOther,
            restoreClipStatesOther,
            restoreGroupOther,
        ]) {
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

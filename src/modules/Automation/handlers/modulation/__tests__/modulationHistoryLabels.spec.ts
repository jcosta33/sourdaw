import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { captureTrackRemovalSnapshot, createTrack, getPlannedTrackState } from '#/modules/Arrangement/useCases';

import { type Modulator } from '../../../models/Modulator';
import { modulationStore } from '../../../stores/modulationStore';
import { handleAddMapping } from '../handleAddMapping';
import { handleRemoveMapping } from '../handleRemoveMapping';

const mapping = {
    targetTrackId: 'track-1',
    targetDeviceId: 'device-1',
    targetParamId: 'filter-cutoff',
    amount: 0.4,
};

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
    const track = createTrack({ name: 'Bass', kind: 'audio' });
    trackStore.set({
        tracks: [
            {
                ...track,
                id: 'track-1',
                devices: [
                    { id: 'device-1', name: 'Warm filter', type: 'builtin-filter', bypassed: false, parameterValues: {} },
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
        const action = { type: 'addMapping', payload: { modulatorId: 'mod-1', mapping } } as const;
        const rename = { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Sub bass' } } as const;
        expect(handleAddMapping.describe(action, { actions: [rename, action], actionIndex: 1 }).label).toBe(
            'Map Filter wobble to Sub bass · Warm filter · Cutoff'
        );
        const remove = { type: 'removeTrack', payload: { trackId: 'track-1' } } as const;
        expect(handleAddMapping.describe(action, { actions: [remove, action], actionIndex: 1 }).label).toBe(
            'Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)'
        );
        const removeAll = { type: 'removeAllTracks' } as const;
        const discard = { type: 'discardCreatedTrack', payload: { trackId: 'track-1' } } as const;
        const discardMany = { type: 'discardCreatedTracks', payload: { trackIds: ['track-1'] } } as const;
        for (const removal of [removeAll, discard, discardMany]) {
            expect(handleAddMapping.describe(action, { actions: [removal, action], actionIndex: 1 }).label).toBe(
                'Map Filter wobble to track-1 · device-1 · filter-cutoff (unresolved)'
            );
        }
    });

    it('retains the master after removing all tracks', () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });
        const tracks = trackStore.value?.tracks ?? [];
        trackStore.set({ tracks: [...tracks, master], selectedTrackId: null });
        const actions = [{ type: 'removeAllTracks' }, { type: 'selectTrack', payload: { trackId: 'master' } }] as const;
        expect(getPlannedTrackState({ actions, actionIndex: 1 }, 'master')?.id).toBe('master');
    });

    it('projects a bulk-restored track through subsequent renames', () => {
        const snapshot = captureTrackRemovalSnapshot('track-1');
        if (!snapshot) {
            throw new Error('Expected a track removal snapshot');
        }
        const action = { type: 'addMapping', payload: { modulatorId: 'mod-1', mapping } } as const;
        const actions = [
            { type: 'removeAllTracks' },
            { type: 'restoreTracks', payload: { restores: [snapshot] } },
            { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Restored bass' } },
            action,
        ] as const;
        expect(handleAddMapping.describe(action, { actions, actionIndex: 3 }).label).toBe(
            'Map Filter wobble to Restored bass · Warm filter · Cutoff'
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

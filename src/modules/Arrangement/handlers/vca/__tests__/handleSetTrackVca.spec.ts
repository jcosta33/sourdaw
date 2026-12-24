import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        setTrackGain: vi.fn(),
        setTrackVcaMultiplier: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackSoloGate: vi.fn(),
        hostsPadOutputs: vi.fn(() => false),
    };
});

import { type AppAction } from '#/utils/handlerContract';

import { createTrack } from '../../../models/Track';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { setTrackVca } from '../../../useCases/vca/setTrackVca';
import { handleSetTrackVca } from '../handleSetTrackVca';
import { isSetTrackVcaSessionEntry } from '../isSetTrackVcaSessionEntry';

describe('handleSetTrackVca and setTrackVca', () => {
    beforeEach(() => {
        trackStore.set({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: 'master', name: 'Master', kind: 'master' }),
                createTrack({ id: 't1', name: 'Kick', kind: 'audio' }),
                createTrack({ id: 't2', name: 'Snare', kind: 'audio' }),
                createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }),
                createTrack({ id: 'vca-2', name: 'Band VCA', kind: 'vca' }),
            ],
        });
    });

    it('assigns, reassigns, and unassigns a track to canonical VCA tracks with guarded undo/redo', () => {
        const assignAction: Extract<AppAction, { type: 'setTrackVca' }> = {
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: 'vca-1', expectedVcaTrackId: null },
        };
        const assignDesc = handleSetTrackVca.describe(assignAction);
        expect(assignDesc.label).toBe('Assign track to VCA');
        expect(assignDesc.inverseAction).toEqual({
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: null, expectedVcaTrackId: 'vca-1' },
        });
        expect(assignDesc.redoAction).toEqual({
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: 'vca-1', expectedVcaTrackId: null },
        });

        expect(handleSetTrackVca.execute(assignAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBe('vca-1');
        expect(
            handleSetTrackVca.isNoop?.({ type: 'setTrackVca', payload: { trackId: 't1', vcaTrackId: 'vca-1' } })
        ).toBe(true);

        // Reassign to vca-2
        const reassignAction: Extract<AppAction, { type: 'setTrackVca' }> = {
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: 'vca-2', expectedVcaTrackId: 'vca-1' },
        };
        expect(handleSetTrackVca.execute(reassignAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBe('vca-2');

        // Unassign
        const unassignAction: Extract<AppAction, { type: 'setTrackVca' }> = {
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: null, expectedVcaTrackId: 'vca-2' },
        };
        const unassignDesc = handleSetTrackVca.describe(unassignAction);
        expect(unassignDesc.label).toBe('Remove track from VCA');
        expect(handleSetTrackVca.execute(unassignAction)).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBeNull();
    });

    it('enforces flat non-nested VCA membership and refuses invalid targets', () => {
        // VCA -> VCA refused
        const nested = setTrackVca('vca-1', 'vca-2');
        expect(nested.ok).toBe(false);
        expect(
            handleSetTrackVca.execute({ type: 'setTrackVca', payload: { trackId: 'vca-1', vcaTrackId: 'vca-2' } })
        ).toEqual({ status: 'conflict', reason: 'VCA tracks cannot be assigned to another VCA track' });

        // Master -> VCA refused
        expect(
            handleSetTrackVca.execute({ type: 'setTrackVca', payload: { trackId: 'master', vcaTrackId: 'vca-1' } })
        ).toEqual({ status: 'conflict', reason: 'Master track cannot be assigned to a VCA track' });

        // Track -> non-VCA refused
        expect(
            handleSetTrackVca.execute({ type: 'setTrackVca', payload: { trackId: 't1', vcaTrackId: 't2' } })
        ).toEqual({ status: 'conflict', reason: 'VCA assignment target must be a VCA track' });

        // Self-assignment refused
        expect(
            handleSetTrackVca.execute({ type: 'setTrackVca', payload: { trackId: 't1', vcaTrackId: 't1' } })
        ).toEqual({ status: 'conflict', reason: 'A track cannot be assigned to itself as a VCA' });
    });

    it('reports collaborator divergence conflict and certifies canReapplyAfterDivergence', () => {
        expect(
            handleSetTrackVca.canReapplyAfterDivergence?.({
                type: 'setTrackVca',
                payload: { trackId: 't1', vcaTrackId: 'vca-1', expectedVcaTrackId: null },
            })
        ).toBe(true);
        expect(
            handleSetTrackVca.canReapplyAfterDivergence?.({
                type: 'setTrackVca',
                payload: { trackId: 't1', vcaTrackId: 'vca-1' },
            })
        ).toBe(false);

        const diverged: Extract<AppAction, { type: 'setTrackVca' }> = {
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: 'vca-2', expectedVcaTrackId: 'vca-1' },
        };
        expect(handleSetTrackVca.execute(diverged)).toEqual({ status: 'conflict' });
    });

    it('projects grouped batch addTrack(vca) + setTrackVca cleanly', () => {
        const addVca: Extract<AppAction, { type: 'addTrack' }> = {
            type: 'addTrack',
            payload: { id: 'vca-new', name: 'Strings VCA', kind: 'vca' },
        };
        const assignNew: Extract<AppAction, { type: 'setTrackVca' }> = {
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: 'vca-new', expectedVcaTrackId: null },
        };
        const context = { actions: [addVca, assignNew], actionIndex: 1 };

        expect(handleSetTrackVca.validate?.(assignNew, context)).toBe(true);
        const desc = handleSetTrackVca.describe(assignNew, context);
        expect(desc.inverseAction).toEqual({
            type: 'setTrackVca',
            payload: { trackId: 't1', vcaTrackId: null, expectedVcaTrackId: 'vca-new' },
        });
    });

    it('validates session entries and rejects tampered inverse/redo halves', () => {
        const validEntry = {
            action: {
                type: 'setTrackVca' as const,
                payload: { trackId: 't1', vcaTrackId: 'vca-1', expectedVcaTrackId: null },
            },
            inverseAction: {
                type: 'setTrackVca' as const,
                payload: { trackId: 't1', vcaTrackId: null, expectedVcaTrackId: 'vca-1' },
            },
            redoAction: {
                type: 'setTrackVca' as const,
                payload: { trackId: 't1', vcaTrackId: 'vca-1', expectedVcaTrackId: null },
            },
        };
        expect(isSetTrackVcaSessionEntry(validEntry)).toBe(true);

        // Tampered inverse expectedVcaTrackId
        expect(
            isSetTrackVcaSessionEntry({
                ...validEntry,
                inverseAction: {
                    type: 'setTrackVca',
                    payload: { trackId: 't1', vcaTrackId: null, expectedVcaTrackId: 'vca-2' },
                },
            })
        ).toBe(false);
    });
});

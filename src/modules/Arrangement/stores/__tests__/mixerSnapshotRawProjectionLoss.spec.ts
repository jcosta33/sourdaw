import { describe, expect, it } from 'vitest';

import { findAutomergeStorageRawProjectionLosses } from '#/infra/store/storage/createAutomergeStorage';

import { sanitizeMixerSnapshotState } from '../../models/MixerSnapshotState';
import { createMixerSnapshotAutomergeStorage } from '../mixerSnapshotAutomergeStorage';

function losses(mixerSnapshots: unknown) {
    createMixerSnapshotAutomergeStorage().registerInboundSanitizer?.(sanitizeMixerSnapshotState);
    return findAutomergeStorageRawProjectionLosses({ docId: 'root', document: { mixerSnapshots } });
}

describe('mixer snapshot raw projection loss', () => {
    it('accepts the owned empty entity encoding and losslessly readable legacy shape', () => {
        expect(losses({ schemaVersion: 1, snapshots: {} })).toEqual([]);
        expect(losses({ snapshots: [] })).toEqual([]);
    });

    it('detects fields or invalid rows the projection drops', () => {
        expect(losses({ snapshots: [{ id: 'bad', name: 'Bad', createdAt: 0, channels: [], extra: true }] })).toContain(
            'mixerSnapshots'
        );
        expect(losses({ snapshots: [{ id: 'bad' }] })).toContain('mixerSnapshots');
        expect(losses({ schemaVersion: 1, snapshots: { bad: { deleted: false, value: { id: 'bad' } } } })).toContain(
            'mixerSnapshots'
        );
    });
});

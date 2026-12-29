import { change, clone, from, getConflicts, getHeads, getObjectId, merge, type Doc } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { type YeastProcessorInfo } from '../../models/YeastState';
import { encodeRack, type MutableRecord } from '../yeastRackCodec';
import { decodeProcessors, parseYeastSlot, type YeastSlotCrdtState } from '../yeastRackSlotFormat';
import { createYeastRackSlotWriter, type YeastRackSlotMirror } from '../yeastRackSlotWriter';

type RootDocument = { yeast?: unknown };

function processor(id: string): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed: false };
}

function createSlotWriter() {
    const mirror: YeastRackSlotMirror = {
        decodedRacks: new Map(),
        reconciledSlotState: null,
    };
    return {
        mirror,
        writer: createYeastRackSlotWriter({ mirror, resolveFirstYeastDeviceId: () => null }),
    };
}

function storedRacks(document: Doc<RootDocument>): Record<string, unknown> {
    const slot = document.yeast as { racks?: Record<string, unknown> } | undefined;
    if (!slot?.racks) {
        throw new Error('Expected a v2 Yeast slot');
    }
    return slot.racks;
}

function storedSlot(document: Doc<RootDocument>): YeastSlotCrdtState {
    const slot = document.yeast as YeastSlotCrdtState | undefined;
    if (slot?.schemaVersion !== 2 || !slot.racks) {
        throw new Error('Expected a v2 Yeast slot');
    }
    return slot;
}

function createV2Document(racks: Record<string, readonly YeastProcessorInfo[]>): Doc<RootDocument> {
    return change(from<RootDocument>({}), (draft) => {
        draft.yeast = {
            schemaVersion: 2,
            racks: Object.fromEntries(
                Object.entries(racks).map(([deviceId, processors]) => [deviceId, encodeRack(processors)])
            ),
        };
    });
}

describe('Yeast rack slot writer removal', () => {
    it('leaves a legacy v1 single-rack slot untouched', () => {
        const document = change(from<RootDocument>({}), (draft) => {
            draft.yeast = encodeRack([processor('legacy')]);
        });
        const { writer, mirror } = createSlotWriter();
        const headsBefore = getHeads(document);

        const next = change(document, (draft) => {
            writer.removeDeviceRacks({
                doc: draft as unknown as MutableRecord,
                key: 'yeast',
                deviceIds: ['legacy-device'],
            });
        });

        expect(next).toBe(document);
        expect(getHeads(next)).toEqual(headsBefore);
        expect((next.yeast as { schemaVersion?: unknown }).schemaVersion).toBe(1);
        expect(mirror.decodedRacks.size).toBe(0);
    });

    it('removes only the requested v2 rack keys and keeps the surviving rack in place', () => {
        const document = createV2Document({
            'remove-me': [processor('removed')],
            'keep-me': [processor('kept')],
        });
        const mirror: YeastRackSlotMirror = {
            decodedRacks: parseYeastSlot(document.yeast),
            reconciledSlotState: null,
        };
        const writer = createYeastRackSlotWriter({ mirror, resolveFirstYeastDeviceId: () => null });
        const keepBefore = storedRacks(document)['keep-me'];
        const keepRackObjectId = getObjectId(keepBefore);
        const keepProcessorObjectId = getObjectId(
            (keepBefore as { processors: Record<string, unknown> }).processors.kept
        );

        const next = change(document, (draft) => {
            writer.removeDeviceRacks({
                doc: draft as unknown as MutableRecord,
                key: 'yeast',
                deviceIds: ['remove-me'],
            });
        });

        const racks = storedRacks(next);
        expect(Object.keys(racks)).toEqual(['keep-me']);
        const keepAfter = racks['keep-me'];
        expect(getObjectId(keepAfter)).toBe(keepRackObjectId);
        expect(getObjectId((keepAfter as { processors: Record<string, unknown> }).processors.kept)).toBe(
            keepProcessorObjectId
        );
        expect(decodeProcessors(keepAfter)).toEqual([processor('kept')]);
        expect(Array.from(mirror.decodedRacks.keys())).toEqual(['keep-me']);
        expect(decodeProcessors(mirror.decodedRacks.get('keep-me'))).toEqual([processor('kept')]);
    });

    it('settles a conflict-collapsed slot and keeps the merged surviving rack', () => {
        const baseline = createV2Document({
            survivor: [processor('base')],
            doomed: [processor('doomed')],
        });
        const left = change(clone(baseline), (draft) => {
            storedRacks(draft).survivor = encodeRack([processor('base'), processor('left')]);
        });
        const right = change(clone(baseline), (draft) => {
            storedRacks(draft).survivor = encodeRack([processor('base'), processor('right')]);
        });
        const conflicted = merge(clone(left), clone(right));
        expect(getConflicts(storedRacks(conflicted), 'survivor')).toBeDefined();

        const { writer } = createSlotWriter();
        const settled = change(conflicted, (draft) => {
            writer.removeDeviceRacks({
                doc: draft as unknown as MutableRecord,
                key: 'yeast',
                deviceIds: ['doomed'],
            });
        });

        const racks = storedRacks(settled);
        expect(Object.keys(racks)).toEqual(['survivor']);
        expect(getConflicts(racks, 'survivor')).toBeUndefined();
        expect(getConflicts(settled, 'yeast')).toBeUndefined();
        expect(decodeProcessors(racks.survivor).map((entry) => entry.id)).toEqual(['base', 'left', 'right']);
        expect(storedSlot(settled).schemaVersion).toBe(2);
    });
});

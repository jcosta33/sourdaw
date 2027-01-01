import { change, init, save } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { packageRootDocument } from '../packageRootDocument';
import { decodeSdawFile } from '../sdawFileFormat/decodeSdawFile';

describe('packageRootDocument', () => {
    it('returns projectMeta, version, and a single-root .sdaw bundle from Automerge bytes', () => {
        const doc = change(init<Record<string, unknown>>(), (draft) => {
            draft.version = 3;
            draft.projectMeta = { projectId: '00000000-0000-4000-8000-000000000001', name: 'Test' };
        });
        const bytes = save(doc);

        const packaged = packageRootDocument(bytes);

        expect(packaged.version).toBe(3);
        expect(packaged.projectMeta).toEqual({
            projectId: '00000000-0000-4000-8000-000000000001',
            name: 'Test',
        });
        expect(decodeSdawFile(packaged.sdaw).get(DOC_PREFIX_ROOT)).toEqual(bytes);
    });

    it('exposes a newer root version even when projectMeta is absent', () => {
        const futureDoc = change(init<Record<string, unknown>>(), (draft) => {
            draft.version = 99;
            draft.futureHeader = { id: 'next' };
        });

        const packaged = packageRootDocument(save(futureDoc));

        expect(packaged.version).toBe(99);
        expect(packaged.projectMeta).toBeUndefined();
    });
});

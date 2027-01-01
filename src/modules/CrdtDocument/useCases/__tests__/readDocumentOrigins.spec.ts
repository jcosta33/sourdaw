import { change, clone, getHeads, init, merge } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { getCrdtDoc } from '../getCrdtDoc';
import { mutateCrdtDoc } from '../mutateCrdtDoc';
import { readDocumentOrigins } from '../readDocumentOrigins';
import { resetCrdtProjectAuthority } from '../resetCrdtProjectAuthority';

type ProjectDocument = { title: string };

function createProject(title: string) {
    return change(init<ProjectDocument>(), (draft) => {
        draft.title = title;
    });
}

describe('readDocumentOrigins', () => {
    it('reads the same origin from a project and its fork', () => {
        const project = createProject('song');
        const fork = clone(project);

        expect(readDocumentOrigins(project)).toHaveLength(1);
        expect(readDocumentOrigins(fork)).toEqual(readDocumentOrigins(project));
    });

    it('reads different origins from separately created documents', () => {
        const first = createProject('song');
        const second = createProject('song');

        expect(readDocumentOrigins(first)).not.toEqual(readDocumentOrigins(second));
    });

    // New projects and template projects both start through this authority switch.
    it('reads different origins from two projects started alike with the same first content', () => {
        function startProject(): string[] {
            resetCrdtProjectAuthority('Untitled');
            mutateCrdtDoc<ProjectDocument>({
                id: 'root',
                changeFn: (draft) => {
                    draft.title = 'Template';
                },
            });
            return readDocumentOrigins(getCrdtDoc<ProjectDocument>('root')!);
        }

        const first = startProject();
        const second = startProject();

        expect(first).toHaveLength(1);
        expect(second).toHaveLength(1);
        expect(second).not.toEqual(first);
    });

    it('returns only the origins that arrived after the given heads', () => {
        const local = createProject('local');
        const other = createProject('other');
        const heads = getHeads(local);

        const merged = merge(clone(local), other);

        expect(readDocumentOrigins(merged, heads)).toEqual(readDocumentOrigins(other));
    });

    it('finds no new origin in the later edits of a fork', () => {
        const project = createProject('song');
        const heads = getHeads(project);
        const fork = change(clone(project), (draft) => {
            draft.title = 'song, edited';
        });

        expect(readDocumentOrigins(fork, heads)).toEqual([]);
    });
});

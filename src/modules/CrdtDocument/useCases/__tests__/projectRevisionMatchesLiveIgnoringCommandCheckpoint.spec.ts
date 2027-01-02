import { change, clone, getConflicts, getHeads, hasHeads, merge, toJS, view } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { automergeRepository } from '../../repositories/automergeRepository';
import { captureDurableDocumentWitness } from '../captureDurableDocumentWitness';
import { captureProjectRevision } from '../captureProjectRevision';
import { captureRootDocumentHeads } from '../captureRootDocumentHeads';
import { createCrdtDoc } from '../createCrdtDoc';
import { durableDocumentMatchesLiveIgnoringSaveWrites } from '../durableDocumentMatchesLiveIgnoringSaveWrites';
import { projectRevisionMatchesLiveIgnoringCommandCheckpoint } from '../projectRevisionMatchesLiveIgnoringCommandCheckpoint';
import { projectRevisionMatchesLiveIgnoringSaveWrites } from '../projectRevisionMatchesLiveIgnoringSaveWrites';
import { rootHeadsMatchLiveIgnoringSaveWrites } from '../rootHeadsMatchLiveIgnoringSaveWrites';

function projectTruth(document: Record<string, unknown> | undefined): unknown {
    if (!document) {
        throw new Error('Expected the root document');
    }
    const { commandBatchIdempotency: _checkpoint, ...truth } = toJS(document);
    return truth;
}

describe('projectRevisionMatchesLiveIgnoringCommandCheckpoint', () => {
    beforeEach(() => {
        automergeRepository.reset();
        automergeRepository.createProject('checkpoint revision test');
    });

    afterEach(() => {
        automergeRepository.reset();
    });

    it('accepts the live revision', () => {
        const revision = captureProjectRevision();
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(revision)).toBe(true);
    });

    it('accepts a prior revision after only the command-batch checkpoint is journaled', () => {
        const committedRevision = captureProjectRevision();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-1' }] };
        });

        expect(captureProjectRevision()).not.toBe(committedRevision);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(true);
    });

    it('rejects a prior revision after musician-visible project truth changes', () => {
        const committedRevision = captureProjectRevision();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });

        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('rejects a prior revision after a musician-visible edit is restored to its captured value', () => {
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });
        const committedRevision = captureProjectRevision();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });

        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('rejects a prior revision after project truth gains and then loses a field', () => {
        const committedRevision = captureProjectRevision();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            delete doc.tempo;
        });

        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('rejects a published root edit followed by an exact-head same-lineage restore', () => {
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });
        const originalRoot = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!originalRoot) {
            throw new Error('Expected the root document');
        }
        const originalHeads = getHeads(originalRoot);
        const committedRevision = captureProjectRevision();
        const mutationEpoch = automergeRepository.getMutationEpoch();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        expect(automergeRepository.getHeads('root')).not.toEqual(originalHeads);

        automergeRepository.replaceDocInLineage('root', clone(originalRoot));

        expect(automergeRepository.getHeads('root')).toEqual(originalHeads);
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.tempo).toBe(120);
        expect(automergeRepository.getMutationEpoch()).toBeGreaterThan(mutationEpoch);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(captureProjectRevision())).toBe(true);
    });

    it('rejects a shared-handle historical view even when it retains the later edit in history', () => {
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });
        const committedRevision = captureProjectRevision();
        const originalHeads = automergeRepository.getHeads('root');
        const mutationEpoch = automergeRepository.getMutationEpoch();
        if (!originalHeads) {
            throw new Error('Expected root heads');
        }

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        const editedRoot = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!editedRoot) {
            throw new Error('Expected the edited root document');
        }
        const editedHeads = getHeads(editedRoot);
        const historicalView = view(editedRoot, originalHeads);
        expect(historicalView.tempo).toBe(120);

        automergeRepository.replaceDocInLineage('root', historicalView);

        expect(automergeRepository.getHeads('root')).toEqual(originalHeads);
        const installedView = automergeRepository.getDoc('root');
        if (!installedView) {
            throw new Error('Expected the historical view to be installed');
        }
        expect(hasHeads(installedView, editedHeads)).toBe(true);
        expect(automergeRepository.getMutationEpoch()).toBeGreaterThan(mutationEpoch);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('rejects a root rewind even if a command checkpoint follows it', () => {
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });
        const originalRoot = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!originalRoot) {
            throw new Error('Expected the root document');
        }
        const committedRevision = captureProjectRevision();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        automergeRepository.replaceDocInLineage('root', clone(originalRoot));
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-after-rewind' }] };
        });

        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('rejects a same-membership snapshot restore to earlier root heads', () => {
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });
        const originalRootBytes = automergeRepository.saveDoc('root');
        if (!originalRootBytes) {
            throw new Error('Expected root bytes');
        }
        const originalHeads = automergeRepository.getHeads('root');
        const committedRevision = captureProjectRevision();
        const mutationEpoch = automergeRepository.getMutationEpoch();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        automergeRepository.restoreSnapshot(new Map([['root', { state: 'present', bytes: originalRootBytes }]]));

        expect(automergeRepository.getDocIds()).toEqual(['root']);
        expect(automergeRepository.getHeads('root')).toEqual(originalHeads);
        expect(automergeRepository.getMutationEpoch()).toBeGreaterThan(mutationEpoch);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('rejects a child document rewind with unchanged membership and heads', () => {
        automergeRepository.createChildDoc('routing');
        automergeRepository.changeDoc('routing', (doc: Record<string, unknown>) => {
            doc.output = 'master';
        });
        const originalChild = automergeRepository.getDoc<Record<string, unknown>>('routing');
        if (!originalChild) {
            throw new Error('Expected the routing document');
        }
        const originalHeads = getHeads(originalChild);
        const committedRevision = captureProjectRevision();
        const mutationEpoch = automergeRepository.getMutationEpoch();

        automergeRepository.changeDoc('routing', (doc: Record<string, unknown>) => {
            doc.output = 'bus-a';
        });
        automergeRepository.replaceDocInLineage('routing', clone(originalChild));

        expect(automergeRepository.getDocIds()).toEqual(['root', 'routing']);
        expect(automergeRepository.getHeads('routing')).toEqual(originalHeads);
        expect(automergeRepository.getMutationEpoch()).toBeGreaterThan(mutationEpoch);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(false);
    });

    it('accepts a forward same-lineage checkpoint merge and a same-head no-op replacement', () => {
        const originalRoot = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!originalRoot) {
            throw new Error('Expected the root document');
        }
        const committedRevision = captureProjectRevision();
        const originalHeads = getHeads(originalRoot);
        const checkpoint = change(clone(originalRoot, { actor: '1111111111111111' }), (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-forward' }] };
        });

        automergeRepository.replaceDocInLineage('root', checkpoint);
        expect(automergeRepository.getHeads('root')).not.toEqual(originalHeads);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(true);

        const checkpointRevision = captureProjectRevision();
        automergeRepository.replaceDocInLineage('root', clone(checkpoint));
        expect(automergeRepository.getHeads('root')).toEqual(getHeads(checkpoint));
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(checkpointRevision)).toBe(true);
    });

    it('accepts a concurrent checkpoint merge when only one active branch descends from the captured head', () => {
        const base = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!base) {
            throw new Error('Expected the root document');
        }
        const local = change(clone(base, { actor: '1111111111111111' }), (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-local' }] };
        });
        const remote = change(clone(base, { actor: '2222222222222222' }), (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-remote' }] };
        });
        automergeRepository.replaceDocInLineage('root', local);
        const committedRevision = captureProjectRevision();
        const capturedHead = getHeads(local)[0];
        if (!capturedHead) {
            throw new Error('Expected the captured local change head');
        }
        expect(hasHeads(remote, [capturedHead])).toBe(false);
        const advancedLocal = change(local, (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-local-next' }] };
        });

        automergeRepository.replaceDocInLineage('root', merge(advancedLocal, remote));

        const mergedHeads = automergeRepository.getHeads('root');
        expect(mergedHeads).toHaveLength(2);
        expect(mergedHeads).not.toContain(capturedHead);
        expect(mergedHeads).toContain(getHeads(advancedLocal)[0]);
        expect(mergedHeads).toContain(getHeads(remote)[0]);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(committedRevision)).toBe(true);
    });

    it('accepts checkpoint-only descendants of both captured root heads', () => {
        const base = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!base) {
            throw new Error('Expected the root document');
        }
        const local = change(clone(base, { actor: '3333333333333333' }), (doc) => {
            doc.tempo = 120;
        });
        const remote = change(clone(base, { actor: '4444444444444444' }), (doc) => {
            doc.projectLabel = 'sharedmix';
        });
        const localBranch = clone(local);
        const remoteBranch = clone(remote);
        automergeRepository.replaceDocInLineage('root', merge(local, remote));
        expect(automergeRepository.getHeads('root')).toHaveLength(2);
        const revision = captureProjectRevision();
        const capturedTruth = projectTruth(automergeRepository.getDoc('root'));

        const localCheckpoint = change(localBranch, (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-local-next' }] };
        });
        const remoteCheckpoint = change(remoteBranch, (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-remote-next' }] };
        });
        automergeRepository.replaceDocInLineage('root', merge(localCheckpoint, remoteCheckpoint));

        expect(automergeRepository.getHeads('root')).toHaveLength(2);
        expect(projectTruth(automergeRepository.getDoc('root'))).toEqual(capturedTruth);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(revision)).toBe(true);
    });

    it('rejects a branch project edit hidden by a captured sibling conflict winner', () => {
        const base = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!base) {
            throw new Error('Expected the root document');
        }
        const local = change(clone(base, { actor: '3333333333333333' }), (doc) => {
            doc.tempo = 120;
        });
        const remote = change(clone(base, { actor: '4444444444444444' }), (doc) => {
            doc.projectLabel = 'sharedmix';
            doc.tempo = 120;
        });
        const localBranch = clone(local);
        const remoteBranch = clone(remote);
        automergeRepository.replaceDocInLineage('root', merge(local, remote));
        expect(automergeRepository.getHeads('root')).toHaveLength(2);
        const revision = captureProjectRevision();
        const capturedTruth = projectTruth(automergeRepository.getDoc('root'));

        const localEdit = change(localBranch, (doc) => {
            doc.tempo = 128;
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-local-edit' }] };
        });
        const remoteCheckpoint = change(remoteBranch, (doc) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-remote-checkpoint' }] };
        });
        const merged = merge(localEdit, remoteCheckpoint);
        automergeRepository.replaceDocInLineage('root', merged);

        expect(localEdit.tempo).toBe(128);
        expect(Object.values(getConflicts(merged, 'tempo') ?? {})).toContain(128);
        expect(projectTruth(merged)).toEqual(capturedTruth);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(revision)).toBe(false);
    });
});

type ArrangementEntry = { id: string; name: string; tracks: { tracks: string[] } };
type SavedRoot = {
    projectMeta: { name: string; createdAt: number; updatedAt: number };
    tempo: number;
    tracks: { tracks: string[] };
    arrangements: { activeArrangementId: string; arrangements: ArrangementEntry[] };
};

describe('projectRevisionMatchesLiveIgnoringSaveWrites', () => {
    beforeEach(() => {
        automergeRepository.reset();
        automergeRepository.createProject('save timestamp revision test');
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.projectMeta = { name: 'Song', createdAt: 1, updatedAt: 1 };
            doc.tempo = 120;
            doc.tracks = { tracks: ['master', 'drums'] };
            doc.arrangements = {
                activeArrangementId: 'verse',
                arrangements: [
                    { id: 'verse', name: 'Verse', tracks: { tracks: [] } },
                    { id: 'chorus', name: 'Chorus', tracks: { tracks: ['master'] } },
                ],
            };
        });
    });

    function changeArrangement(position: number, change: (entry: ArrangementEntry) => void): void {
        automergeRepository.changeDoc<SavedRoot>('root', (doc) => {
            const entry = doc.arrangements.arrangements[position];
            if (entry === undefined) {
                throw new Error('No arrangement at that position.');
            }
            change(entry);
        });
    }

    afterEach(() => {
        automergeRepository.reset();
    });

    function stampSave(updatedAt: number): void {
        automergeRepository.changeDoc<SavedRoot>('root', (doc) => {
            doc.projectMeta.updatedAt = updatedAt;
        });
    }

    it('accepts a prior revision after only a save timestamp and a command checkpoint moved', () => {
        const revision = captureProjectRevision();

        stampSave(2);
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.commandBatchIdempotency = { records: [{ batchId: 'batch-1' }] };
        });

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(true);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(revision)).toBe(false);
    });

    it('rejects a prior revision after another project-meta field changed beside the timestamp', () => {
        const revision = captureProjectRevision();

        automergeRepository.changeDoc<SavedRoot>('root', (doc) => {
            doc.projectMeta.name = 'Renamed song';
            doc.projectMeta.updatedAt = 2;
        });

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(false);
    });

    it('rejects a prior revision after a project edit that a save then followed', () => {
        const revision = captureProjectRevision();

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        stampSave(2);

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(false);
    });

    it('accepts a prior revision after a save refreshed the active arrangement from the live slots', () => {
        const revision = captureProjectRevision();

        changeArrangement(0, (entry) => {
            entry.tracks.tracks.push('master', 'drums');
        });
        stampSave(2);

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(true);
        expect(projectRevisionMatchesLiveIgnoringCommandCheckpoint(revision)).toBe(false);
    });

    it('accepts a reinstalled durable witness after Save-only root changes', () => {
        const witness = captureDurableDocumentWitness();
        const priorRevision = captureProjectRevision();

        changeArrangement(0, (entry) => {
            entry.tracks.tracks.push('master', 'drums');
        });
        stampSave(2);
        const saved = automergeRepository.getDoc('root');
        if (!saved) {
            throw new Error('Expected the saved root');
        }
        automergeRepository.replaceDoc('root', clone(saved));

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(priorRevision)).toBe(false);
        expect(durableDocumentMatchesLiveIgnoringSaveWrites(witness)).toBe(true);
    });

    it('rejects a durable witness after an edit was undone before Save', () => {
        const witness = captureDurableDocumentWitness();
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 128;
        });
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.tempo = 120;
        });
        stampSave(2);

        expect(durableDocumentMatchesLiveIgnoringSaveWrites(witness)).toBe(false);
    });

    it('rejects a durable witness outside the installed root frontier', () => {
        const root = automergeRepository.getDoc('root');
        if (!root) {
            throw new Error('Expected the initial root');
        }
        stampSave(2);
        const witness = captureDurableDocumentWitness();
        const current = automergeRepository.getDoc('root');
        if (!current) {
            throw new Error('Expected the saved root');
        }
        const historical = view(current, getHeads(root));
        expect(hasHeads(historical, getHeads(current))).toBe(true);

        automergeRepository.replaceDoc('root', historical);
        expect(durableDocumentMatchesLiveIgnoringSaveWrites(witness)).toBe(false);
    });

    it('requires exact sibling heads and a unique, well-formed durable document set', () => {
        automergeRepository.createChildDoc('other');
        const initial = captureDurableDocumentWitness();
        const root = automergeRepository.getHeads('root');
        if (!root) {
            throw new Error('Expected the root heads');
        }
        for (const documents of [
            [
                { docId: 'root', heads: root },
                { docId: 'root', heads: root },
            ],
            [{ docId: 'other', heads: [] }],
            [
                { docId: 'root', heads: ['not-a-head'] },
                { docId: 'other', heads: [] },
            ],
        ]) {
            expect(durableDocumentMatchesLiveIgnoringSaveWrites(JSON.stringify({ documents }))).toBe(false);
        }

        automergeRepository.changeDoc('other', (doc: Record<string, unknown>) => {
            doc.mode = 'changed';
        });
        expect(durableDocumentMatchesLiveIgnoringSaveWrites(initial)).toBe(false);
    });

    it('rejects a prior revision after the active arrangement was renamed', () => {
        const revision = captureProjectRevision();

        changeArrangement(0, (entry) => {
            entry.name = 'Intro';
        });

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(false);
    });

    it('rejects a prior revision after an inactive arrangement changed', () => {
        const revision = captureProjectRevision();

        changeArrangement(1, (entry) => {
            entry.tracks.tracks.push('drums');
        });

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(false);
    });

    it('rejects a prior revision after another arrangement became active', () => {
        const revision = captureProjectRevision();

        automergeRepository.changeDoc<SavedRoot>('root', (doc) => {
            doc.arrangements.activeArrangementId = 'chorus';
        });

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(false);
    });

    it('rejects a prior revision after a live track slot changed, saved or not', () => {
        const revision = captureProjectRevision();

        automergeRepository.changeDoc<SavedRoot>('root', (doc) => {
            doc.tracks.tracks.push('bass');
        });
        changeArrangement(0, (entry) => {
            entry.tracks.tracks.push('master', 'drums', 'bass');
        });
        stampSave(2);

        expect(projectRevisionMatchesLiveIgnoringSaveWrites(revision)).toBe(false);
    });

    it('matches root heads across active-arrangement sync after a non-root doc is added, while rejecting durable edits', () => {
        const expectedHeads = captureRootDocumentHeads();

        createCrdtDoc('branch_x');
        changeArrangement(0, (entry) => {
            entry.tracks.tracks.push('master', 'drums');
        });
        expect(rootHeadsMatchLiveIgnoringSaveWrites(expectedHeads)).toBe(true);

        const syncedHeads = captureRootDocumentHeads();
        changeArrangement(0, (entry) => {
            entry.name = 'Intro';
        });
        expect(rootHeadsMatchLiveIgnoringSaveWrites(syncedHeads)).toBe(false);
    });
});

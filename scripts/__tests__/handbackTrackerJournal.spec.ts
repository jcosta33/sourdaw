import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { openHandbackJournal } from '../handbackTrackerIssue.ts';

import type { IssueNativeState } from '../issueStatus.ts';
import type {
    HandbackClaim,
    HandbackCompletion,
    HandbackIntent,
    HandbackRequest,
    HandbackState,
} from '../trackerIssueHandback.ts';

const CLAIM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const request: HandbackRequest = { issue: 1, pullRequest: 2, claim: CLAIM, disposition: 'ready' };
const claim: HandbackClaim = {
    commentId: 1234,
    token: CLAIM,
    version: 'v2',
    released: false,
    createdAt: '2026-01-01T00:00:00Z',
};
const native: IssueNativeState = {
    issueId: 'I_issue_1',
    state: 'OPEN',
    status: { kind: 'workflow', name: 'In progress', id: 'id_in_progress' },
    labels: ['bug'],
    workflowStatusIds: {
        Backlog: 'id_backlog',
        Todo: 'id_todo',
        'In progress': 'id_in_progress',
        'In review': 'id_in_review',
    },
};
const initialState: HandbackState = { open: true, native, claims: [claim] };
const intent: HandbackIntent = {
    request,
    initialState,
    claimId: 1234,
    proof: { receiptId: 'r', head: 'h', branch: 'b' },
};
const completion: HandbackCompletion = { request, claimId: 1234, proof: { receiptId: 'r', head: 'h', branch: 'b' } };

function withRoot(run: (root: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'handback-journal-'));
    mkdirSync(join(root, '.git'));
    try {
        run(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

function paths(root: string) {
    const directory = join(root, '.git', 'sourdaw-handback-intents');
    return {
        directory,
        intent: join(directory, `${request.issue}-${request.claim}.json`),
        completion: join(directory, `${request.issue}-${request.claim}.complete.json`),
    };
}

describe('handback journal', () => {
    it('round-trips the intent and completion marker and leaves no temporary files', () => {
        withRoot((root) => {
            const journal = openHandbackJournal(root, request);
            const files = paths(root);

            expect(journal.read()).toBeNull();
            expect(journal.readCompletion()).toBeNull();

            journal.write(intent);
            expect(journal.read()).toEqual(intent);
            expect(journal.readCompletion()).toBeNull();

            journal.writeCompletion(completion);
            expect(journal.readCompletion()).toEqual(completion);
            expect(journal.read()).toEqual(intent);

            expect(readdirSync(files.directory).sort()).toEqual([`1-${CLAIM}.complete.json`, `1-${CLAIM}.json`].sort());
            expect(statSync(files.intent).mode & 0o777).toBe(0o600);
            expect(statSync(files.completion).mode & 0o777).toBe(0o600);
        });
    });

    it('ignores a leftover temporary file because only the published record is read', () => {
        withRoot((root) => {
            const journal = openHandbackJournal(root, request);
            const files = paths(root);
            writeFileSync(`${files.intent}.leftover.tmp`, '{"request":');

            expect(journal.read()).toBeNull();
            expect(journal.readCompletion()).toBeNull();
        });
    });

    it('refuses a malformed intent or completion marker', () => {
        withRoot((root) => {
            const journal = openHandbackJournal(root, request);
            const files = paths(root);

            writeFileSync(files.intent, '{}');
            expect(() => journal.read()).toThrow(/handback journal malformed/);

            writeFileSync(files.intent, '{');
            expect(() => journal.read()).toThrow();

            writeFileSync(files.completion, JSON.stringify({ request, claimId: 1234, proof: {} }));
            expect(() => journal.readCompletion()).toThrow(/handback completion marker malformed/);
        });
    });

    it('refuses a symlinked intent or completion marker', () => {
        withRoot((root) => {
            const journal = openHandbackJournal(root, request);
            const files = paths(root);
            const intentTarget = join(root, 'intent-target.json');
            const completionTarget = join(root, 'completion-target.json');
            writeFileSync(intentTarget, JSON.stringify(intent));
            writeFileSync(completionTarget, JSON.stringify(completion));
            symlinkSync(intentTarget, files.intent);
            symlinkSync(completionTarget, files.completion);

            expect(() => journal.read()).toThrow();
            expect(() => journal.readCompletion()).toThrow();
        });
    });

    it('will not overwrite an existing intent or completion marker', () => {
        withRoot((root) => {
            const journal = openHandbackJournal(root, request);
            const files = paths(root);

            journal.write(intent);
            expect(() => journal.write({ ...intent, claimId: 9999 })).toThrow();
            expect(journal.read()).toEqual(intent);

            journal.writeCompletion(completion);
            expect(() => journal.writeCompletion({ ...completion, claimId: 9999 })).toThrow();
            expect(journal.readCompletion()).toEqual(completion);
            expect(readdirSync(files.directory).sort()).toEqual([`1-${CLAIM}.complete.json`, `1-${CLAIM}.json`].sort());
        });
    });
});

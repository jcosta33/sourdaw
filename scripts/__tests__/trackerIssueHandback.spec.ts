import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { withRepositoryTrackerMutationLease } from '../reconcileTrackerIssue.ts';
import {
    executeIssueHandback,
    type HandbackClaim,
    type HandbackIntent,
    type HandbackPort,
    type HandbackRequest,
    type HandbackState,
} from '../trackerIssueHandback.ts';

import type { IssueNativeState, IssueNativeStatus, WorkflowStatusName } from '../issueStatus.ts';

const CLAIM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CLAIM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STATUS_IDS: Record<WorkflowStatusName, string> = {
    Backlog: 'id_backlog',
    Todo: 'id_todo',
    'In progress': 'id_in_progress',
    'In review': 'id_in_review',
};

function workflow(name: WorkflowStatusName): IssueNativeStatus {
    return { kind: 'workflow', name, id: STATUS_IDS[name] };
}

function nativeState(overrides: Partial<IssueNativeState> = {}): IssueNativeState {
    return {
        issueId: 'I_issue_1',
        state: 'OPEN',
        status: workflow('In progress'),
        labels: ['bug'],
        workflowStatusIds: STATUS_IDS,
        ...overrides,
    };
}

const baseRequest: HandbackRequest = { issue: 1, pullRequest: 2, claim: CLAIM, disposition: 'ready' };

function claim(overrides: Partial<HandbackClaim> = {}): HandbackClaim {
    return {
        commentId: 1234,
        token: CLAIM,
        version: 'v2',
        released: false,
        createdAt: '2026-01-01T00:00:00Z',
        ...overrides,
    };
}

function fixture(requestOverrides: Partial<HandbackRequest> = {}) {
    const request: HandbackRequest = { ...baseRequest, ...requestOverrides };
    const state: HandbackState = { open: true, native: nativeState(), claims: [claim()] };
    let intent: HandbackIntent | null = null;
    let successor = false;
    const calls: string[] = [];
    const logs: string[] = [];
    const counts = { intent: 0, release: 0, status: 0, label: 0 };
    const port: HandbackPort = {
        withLease: (callback) => callback(),
        readState: () => structuredClone(state),
        verifyDelivery: () => ({ receiptId: 'r', head: 'h', branch: 'b' }),
        assertNoSuccessor: () => {
            if (successor) {
                throw new Error('successor');
            }
        },
        readIntent: () => (intent === null ? null : structuredClone(intent)),
        writeIntent: (value) => {
            counts.intent += 1;
            intent = structuredClone(value);
            calls.push('intent');
        },
        releaseClaim: (value) => {
            counts.release += 1;
            calls.push(`release:${value.commentId}`);
            const target = state.claims.find((candidate) => candidate.commentId === value.commentId);
            if (!target) {
                throw new Error('missing claim');
            }
            target.released = true;
        },
        setNativeStatus: (_state, destination) => {
            counts.status += 1;
            calls.push(`status:${destination}`);
            state.native.status = workflow(destination);
        },
        addPlainLabel: (label) => {
            counts.label += 1;
            calls.push(`label:${label}`);
            state.native.labels.push(label);
        },
        log: (message) => {
            logs.push(message);
        },
    };
    return {
        request,
        port,
        state,
        calls,
        logs,
        counts,
        get intent() {
            return intent;
        },
        setSuccessor(value: boolean) {
            successor = value;
        },
    };
}

describe('issue handback', () => {
    it('releases the exact claim, sets Todo and adds no label for ready', () => {
        const f = fixture();
        let released: HandbackClaim | undefined;
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            released = value;
            release(value);
        };

        executeIssueHandback(f.request, f.port);

        expect(released).toEqual(claim());
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Todo']);
        expect(f.state.claims).toEqual([claim({ released: true })]);
        expect(f.state.native.status).toEqual(workflow('Todo'));
        expect(f.state.native.labels).toEqual(['bug']);
        expect(f.logs).toEqual(['Issue #1 OPEN, native status Todo; released claim comment 1234']);
    });

    it.each([
        ['tracking', 'tracking'],
        ['needs-evidence', 'needs-evidence'],
    ] as const)('sets Backlog and adds the plain %s label', (disposition, label) => {
        const f = fixture({ disposition });

        executeIssueHandback(f.request, f.port);

        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Backlog', `label:${label}`]);
        expect(f.state.native.status).toEqual(workflow('Backlog'));
        expect(f.state.native.labels).toEqual(['bug', label]);
        expect(f.logs).toEqual([
            `Issue #1 OPEN, native status Backlog; ${label} label present; released claim comment 1234`,
        ]);
    });

    it('accepts both In progress and In review as the claimed native status', () => {
        const f = fixture();
        f.state.native.status = workflow('In review');

        executeIssueHandback(f.request, f.port);

        expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 0 });
        expect(f.state.native.status).toEqual(workflow('Todo'));
    });

    it('keeps previously released claims in the epoch and releases only the winner', () => {
        const f = fixture();
        f.state.claims = [claim({ commentId: 1000, token: OTHER_CLAIM, released: true }), claim()];
        let released: HandbackClaim | undefined;
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            released = value;
            release(value);
        };

        executeIssueHandback(f.request, f.port);

        expect(released).toEqual(claim());
        expect(f.state.claims).toEqual([
            claim({ commentId: 1000, token: OTHER_CLAIM, released: true }),
            claim({ released: true }),
        ]);
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Todo']);
    });

    it('passes the v1 claim version through to its release', () => {
        const f = fixture();
        f.state.claims = [claim({ version: 'v1' })];
        let released: HandbackClaim | undefined;
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            released = value;
            release(value);
        };

        executeIssueHandback(f.request, f.port);

        expect(released?.version).toBe('v1');
        expect(released?.commentId).toBe(1234);
    });

    it.each([
        ['Todo', workflow('Todo')],
        ['Backlog', workflow('Backlog')],
        ['unset', { kind: 'unset' }],
        ['unrecognized', { kind: 'unrecognized', name: 'Draft', id: 'id_draft' }],
    ] as const)('refuses the initial native status %s before any write', (_name, status) => {
        const f = fixture();
        f.state.native.status = status;

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/In progress or In review/);
        expect(f.calls).toEqual([]);
        expect(f.intent).toBeNull();
    });

    it('refuses a closed issue before any write', () => {
        const f = fixture();
        f.state.open = false;
        f.state.native.state = 'CLOSED';

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/closed/);
        expect(f.calls).toEqual([]);
        expect(f.intent).toBeNull();
    });

    it('refuses zero active claims', () => {
        const f = fixture();
        f.state.claims = [claim({ released: true })];

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/exactly one active claim/);
        expect(f.calls).toEqual([]);
    });

    it('refuses multiple active claims', () => {
        const f = fixture();
        f.state.claims = [claim(), claim({ commentId: 1300, token: OTHER_CLAIM })];

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/exactly one active claim/);
        expect(f.calls).toEqual([]);
    });

    it('refuses an active claim for another token', () => {
        const f = fixture();
        f.state.claims = [claim({ token: OTHER_CLAIM })];

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/exactly one active claim/);
        expect(f.calls).toEqual([]);
    });

    it('refuses duplicate claim comment ids', () => {
        const f = fixture();
        f.state.claims = [claim(), claim({ token: OTHER_CLAIM })];

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/duplicate claim comment/);
        expect(f.calls).toEqual([]);
    });

    it('replays without repeating writes when a release write failed before its effect', () => {
        const f = fixture();
        const release = f.port.releaseClaim;
        f.port.releaseClaim = () => {
            throw new Error('before effect');
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/before effect/);
        expect(f.intent).not.toBeNull();
        expect(f.calls).toEqual(['intent']);

        f.port.releaseClaim = release;
        executeIssueHandback(f.request, f.port);
        expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 0 });
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Todo']);
    });

    it('replays after a crash following the release write without releasing twice', () => {
        const f = fixture();
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            release(value);
            throw new Error('interrupted after release');
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/after release/);
        expect(f.calls).toEqual(['intent', 'release:1234']);

        f.port.releaseClaim = release;
        executeIssueHandback(f.request, f.port);
        expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 0 });
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Todo']);
        expect(f.logs).toEqual(['Issue #1 OPEN, native status Todo; released claim comment 1234']);
    });

    it('replays after a crash following the status write and only adds the label', () => {
        const f = fixture({ disposition: 'tracking' });
        const setNativeStatus = f.port.setNativeStatus;
        f.port.setNativeStatus = (state, destination) => {
            setNativeStatus(state, destination);
            throw new Error('interrupted after status');
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/after status/);
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Backlog']);

        f.port.setNativeStatus = setNativeStatus;
        executeIssueHandback(f.request, f.port);
        expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 1 });
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Backlog', 'label:tracking']);
    });

    it('replays after a crash following the label write without any further write', () => {
        const f = fixture({ disposition: 'tracking' });
        const addPlainLabel = f.port.addPlainLabel;
        f.port.addPlainLabel = (label) => {
            addPlainLabel(label);
            throw new Error('interrupted after label');
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/after label/);
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Backlog', 'label:tracking']);

        f.port.addPlainLabel = addPlainLabel;
        executeIssueHandback(f.request, f.port);
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Backlog', 'label:tracking']);
        expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 1 });
        expect(f.logs).toEqual([
            'Issue #1 OPEN, native status Backlog; tracking label present; released claim comment 1234',
        ]);
    });

    it('accepts an already-final state as a no-write replay', () => {
        const f = fixture({ disposition: 'needs-evidence' });
        executeIssueHandback(f.request, f.port);
        const calls = [...f.calls];

        executeIssueHandback(f.request, f.port);

        expect(f.calls).toEqual(calls);
        expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 1 });
        expect(f.logs).toHaveLength(2);
    });

    it('refuses a new active claim after the release', () => {
        const f = fixture();
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            release(value);
            f.state.claims.push(claim({ commentId: 5678, token: OTHER_CLAIM }));
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/claim comments changed/);
        expect(f.counts.status).toBe(0);
    });

    it('refuses a different or missing released claim after the release', () => {
        const different = fixture();
        const releaseDifferent = different.port.releaseClaim;
        different.port.releaseClaim = (value) => {
            releaseDifferent(value);
            different.state.claims = [claim({ commentId: 5678, released: true })];
        };
        expect(() => executeIssueHandback(different.request, different.port)).toThrow(/claim comments changed/);
        expect(different.counts.status).toBe(0);

        const missing = fixture();
        const releaseMissing = missing.port.releaseClaim;
        missing.port.releaseClaim = (value) => {
            releaseMissing(value);
            missing.state.claims = [];
        };
        expect(() => executeIssueHandback(missing.request, missing.port)).toThrow(/claim comments changed/);
        expect(missing.counts.status).toBe(0);
    });

    it('refuses an unexpected native status after the release', () => {
        const f = fixture();
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            release(value);
            f.state.native.status = workflow('Backlog');
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/native status/);
        expect(f.counts.status).toBe(0);
    });

    it('refuses a closed issue after the release', () => {
        const f = fixture();
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            release(value);
            f.state.open = false;
            f.state.native.state = 'CLOSED';
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/issue closed/);
        expect(f.counts.status).toBe(0);
    });

    it('refuses a successor before any mutation', () => {
        const f = fixture();
        f.setSuccessor(true);

        expect(() => executeIssueHandback(f.request, f.port)).toThrow('successor');
        expect(f.calls).toEqual([]);
        expect(f.intent).toBeNull();
    });

    it('refuses a successor that appears after the release', () => {
        const f = fixture();
        const release = f.port.releaseClaim;
        f.port.releaseClaim = (value) => {
            release(value);
            f.setSuccessor(true);
        };

        expect(() => executeIssueHandback(f.request, f.port)).toThrow('successor');
        expect(f.counts).toEqual({ intent: 1, release: 1, status: 0, label: 0 });
    });

    it('refuses missing delivery proof before writing the intent', () => {
        const f = fixture();
        f.port.verifyDelivery = () => ({ receiptId: '', head: '', branch: '' });

        expect(() => executeIssueHandback(f.request, f.port)).toThrow(/proof/);
        expect(f.calls).toEqual([]);
        expect(f.intent).toBeNull();
    });

    it('refuses a replay for a different disposition', () => {
        const f = fixture();
        executeIssueHandback(f.request, f.port);

        expect(() => executeIssueHandback({ ...f.request, disposition: 'tracking' }, f.port)).toThrow(
            /different request/
        );
        expect(f.calls).toEqual(['intent', 'release:1234', 'status:Todo']);
    });

    it('holds the real repository lease across all three write boundaries', () => {
        const root = mkdtempSync(join(tmpdir(), 'handback-lease-'));
        mkdirSync(join(root, '.git'));
        try {
            const f = fixture({ disposition: 'tracking' });
            f.port.withLease = (callback) => withRepositoryTrackerMutationLease(root, callback);
            let competingWrites = 0;
            const compete = () => {
                expect(() =>
                    withRepositoryTrackerMutationLease(root, () => {
                        competingWrites += 1;
                    })
                ).toThrow(/lease is busy/);
            };
            const release = f.port.releaseClaim;
            const setNativeStatus = f.port.setNativeStatus;
            const addPlainLabel = f.port.addPlainLabel;
            f.port.releaseClaim = (value) => {
                compete();
                release(value);
            };
            f.port.setNativeStatus = (state, destination) => {
                compete();
                setNativeStatus(state, destination);
            };
            f.port.addPlainLabel = (label) => {
                compete();
                addPlainLabel(label);
            };

            executeIssueHandback(f.request, f.port);

            expect(competingWrites).toBe(0);
            expect(f.counts).toEqual({ intent: 1, release: 1, status: 1, label: 1 });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

import { describe, expect, it, vi } from 'vitest';

import { publishLane } from '../publishLane.ts';

import {
    DEFAULT_SUBJECT,
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fakePort,
    type FakeInput,
} from './helpers/publishLaneFixtures.ts';

describe('opening size advisory selection', () => {
    it('does not measure an existing pull-request update', () => {
        const f = fakePort({ existing: 41 });
        f.port.reportOpeningSize = vi.fn();

        expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(41);
        expect(f.port.reportOpeningSize).not.toHaveBeenCalled();
        expect(f.calls).toContain('edit:41');
        expect(f.logs.some((message) => message.includes('size advisory'))).toBe(false);
    });

    it('opens against an open parent with unavailable advice and no measurement', () => {
        const f = fakePort();
        let created = false;
        f.port.reportOpeningSize = vi.fn();
        f.port.stackBase = () => ({
            branch: 'agent/parent',
            head: 'parent',
            parentNumber: 10,
            parentState: 'OPEN',
            parentHead: 'parent',
        });
        f.port.existingOpenPullRequest = () => {
            if (!created) {
                return undefined;
            }
            return { number: 88, title: DEFAULT_SUBJECT, body: '', baseRefName: 'agent/parent', headRefOid: 'abc' };
        };
        f.port.createPullRequest = (input) => {
            expect(input.base).toBe('agent/parent');
            created = true;
            return 88;
        };

        expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(f.port.reportOpeningSize).not.toHaveBeenCalled();
        expect(f.logs).toContain('PR size advisory unavailable for an open parent target. Publication will continue.');
        expect(f.calls).toContain('push:agent/12/work');
    });
});

describe('stack publication fencing', () => {
    it('updates an existing reconciled child retargeted to main without creating a replacement', () => {
        const f = fakePort({ existing: 41 });
        f.port.stackBase = () => ({
            branch: 'main',
            head: 'base',
            parentNumber: 12,
            parentState: 'MERGED',
            parentHead: 'parent',
        });
        const read = f.port.existingOpenPullRequest;
        f.port.existingOpenPullRequest = (branch) => {
            const current = read(branch);
            return current === undefined ? undefined : { ...current, baseRefName: 'main', headRefOid: 'abc' };
        };
        expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(41);
        expect(f.calls).toContain('edit:41');
        expect(f.calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('stops after a pushed head when the parent merges during the push', () => {
        const f = fakePort();
        let pushed = false;
        f.port.stackBase = () => ({
            branch: pushed ? 'main' : 'agent/parent',
            head: 'parent',
            parentNumber: 12,
            parentState: pushed ? 'MERGED' : 'OPEN',
            parentHead: 'parent',
        });
        f.port.push = () => {
            pushed = true;
            f.calls.push('push');
        };
        expect(() => publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(/parent changed/);
        expect(f.calls).toContain('push');
        expect(f.calls.some((call) => call.startsWith('create:') || call.startsWith('edit:'))).toBe(false);
    });

    it.each(['parent', 'base', 'head'])('reports partial publication when %s changes during create', (change) => {
        const f = fakePort();
        let created = false;
        f.port.stackBase = () => ({
            branch: created && change === 'parent' ? 'main' : 'agent/parent',
            head: 'parent',
            parentNumber: 12,
            parentState: 'OPEN',
            parentHead: 'parent',
        });
        f.port.existingOpenPullRequest = () => {
            if (!created) {
                return undefined;
            }
            return {
                number: 88,
                title: DEFAULT_SUBJECT,
                body: '',
                baseRefName: change === 'base' ? 'agent/other' : 'agent/parent',
                headRefOid: change === 'head' ? 'other' : 'abc',
            };
        };
        f.port.createPullRequest = () => {
            created = true;
            f.calls.push('create');
            return 88;
        };
        expect(() => publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /publication may be partial/
        );
        expect(f.calls).toContain('push:agent/12/work');
        expect(f.calls).toContain('create');
    });

    it.each(['agent/parent', 'main'])(
        'publishes against admitted %s while permission comparison remains main',
        (base) => {
            const { port, calls } = fakePort();
            let created = false;
            const comparison = base === 'main' ? 'base' : 'parent-head';
            port.stackBase = (_lane, _branch, _head, main) => {
                expect(main).toBe('base');
                return {
                    branch: base,
                    head: comparison,
                    parentNumber: 12,
                    parentState: base === 'main' ? 'MERGED' : 'OPEN',
                    parentHead: 'parent-head',
                };
            };
            port.laneSubject = (_lane, actual) => {
                expect(actual).toBe(comparison);
                return DEFAULT_SUBJECT;
            };
            port.reportDiff = (_lane, actual) => {
                expect(actual).toBe(comparison);
                calls.push('size');
            };
            port.existingOpenPullRequest = () => {
                if (!created) {
                    return undefined;
                }
                return { number: 88, title: DEFAULT_SUBJECT, body: '', baseRefName: base, headRefOid: 'abc' };
            };
            port.createPullRequest = (input) => {
                expect(input.base).toBe(base);
                created = true;
                calls.push('create');
                return 88;
            };
            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
            expect(calls.indexOf('size')).toBeLessThan(calls.indexOf('push:agent/12/work'));
        }
    );

    const OPEN_STACK = {
        branch: 'agent/parent',
        head: 'parent',
        parentNumber: 12,
        parentState: 'OPEN',
        parentHead: 'parent',
    } as const;

    it.each<[string, FakeInput, RegExp]>([
        [
            'a non-fast-forward remote',
            { remoteRead: { kind: 'present', sha: 'other' }, ancestor: false },
            /non-fast-forward/,
        ],
        [
            'an authorship mismatch',
            { commitIdentities: [{ committerEmail: 'fixture@example.com' }], remoteRead: { kind: 'absent' } },
            /recorded git identity/,
        ],
        ['an unreadable remote listing', { remoteRead: { kind: 'unreadable' } }, /remote listing was unreadable/],
        [
            'an absent remote branch beside an open pull request',
            { existing: 41, remoteRead: { kind: 'absent' } },
            /did not carry the branch/,
        ],
        ['an object-store rewrite', { objectStoreRewrites: { replaceRefs: 1 } }, /object-store rewrites/],
    ])('leaves the stack parent unpinned when publication refuses %s', (_case, input, refusal) => {
        const { port, calls } = fakePort(input);
        port.stackBase = () => OPEN_STACK;
        port.pinStackParent = (branch, number) => calls.push(`pin:${branch}:${number}`);
        const read = port.existingOpenPullRequest;
        port.existingOpenPullRequest = (branch) => {
            const current = read(branch);
            return current === undefined ? undefined : { ...current, baseRefName: 'agent/parent', headRefOid: 'abc' };
        };

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(refusal);

        expect(calls.some((call) => call.startsWith('pin:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
    });

    it('pins the stack parent only after every pre-push refusal and before the push', () => {
        const { port, calls } = fakePort();
        let created = false;
        port.stackBase = () => OPEN_STACK;
        port.pinStackParent = (branch, number) => calls.push(`pin:${branch}:${number}`);
        port.objectStoreRewrites = () => {
            calls.push('objectStoreRewrites');
            return { graftsFile: undefined, replaceRefs: 0 };
        };
        port.existingOpenPullRequest = () => {
            if (!created) {
                return undefined;
            }
            return { number: 88, title: DEFAULT_SUBJECT, body: '', baseRefName: 'agent/parent', headRefOid: 'abc' };
        };
        port.createPullRequest = () => {
            created = true;
            return 88;
        };

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        const pin = calls.indexOf('pin:agent/12/work:12');
        expect(pin).toBeGreaterThan(calls.indexOf('objectStoreRewrites'));
        expect(pin).toBe(calls.indexOf('push:agent/12/work') - 1);
    });

    it('refuses parent transition before push and unexpected child retargets', () => {
        const f = fakePort();
        let reads = 0;
        f.port.stackBase = () => ({
            branch: reads++ === 0 ? 'agent/parent' : 'main',
            head: 'parent',
            parentNumber: 12,
            parentState: 'OPEN',
            parentHead: 'parent',
        });
        expect(() => publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(/parent changed/);
        expect(f.calls.some((call) => call.startsWith('push:'))).toBe(false);
        const retarget = fakePort({ existing: 41 });
        retarget.port.stackBase = () => ({
            branch: 'main',
            head: 'base',
            parentNumber: 12,
            parentState: 'MERGED',
            parentHead: 'parent',
        });
        const original = retarget.port.existingOpenPullRequest;
        retarget.port.existingOpenPullRequest = (branch) => {
            const pr = original(branch);
            return pr === undefined ? undefined : { ...pr, baseRefName: 'agent/other' };
        };
        expect(() => publishLane(12, retarget.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /base changed/
        );
        expect(retarget.calls.some((call) => call.startsWith('push:'))).toBe(false);
    });
});

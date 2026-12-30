import { describe, expect, it } from 'vitest';

import { AUTHOR_LOCK_REASON } from '../githubAppIdentity.ts';
import { laneIssueNumber, publishLane, resolveAuthorLane, type PublishWorktree } from '../publishLane.ts';

import {
    COMMAND_ONLY_TEST,
    LEGACY_BRANCH,
    LEGACY_LANE,
    PRIMARY_ROOT,
    PRODUCT_SCOPE_PATH,
    fakePort,
    otherAuthorLanes,
    refusalMessage,
    worktree,
} from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    describe('legacy, pre-agent/ lanes', () => {
        function legacyWorktree(overrides: Partial<PublishWorktree> = {}): PublishWorktree {
            return {
                path: LEGACY_LANE,
                branch: LEGACY_BRANCH,
                locked: true,
                lockReason: AUTHOR_LOCK_REASON,
                ...overrides,
            };
        }

        it('refuses explicit title editing on a pre-convention lane even with an explicit model', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(() =>
                publishLane(
                    undefined,
                    port,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    { model: 'kimi-k2.5' },
                    'fix(foo): correct a title'
                )
            ).toThrow(/--title requires a conforming lane/);

            expect(calls.some((call) => /^(push:|edit:|create:|saveModel:|label:|metaEdit:)/.test(call))).toBe(false);
        });

        it('never resolves a legacy candidate by issue argument, even fully qualified', () => {
            // The candidate here is exactly what an unmodified legacy fallback would accept: correct
            // lock, an open pull request. Nothing in the branch ties it to issue 2039 specifically —
            // `laneIssueNumber` requires the `agent/` prefix this branch doesn't have — so resolving
            // it here would let `pnpm lane:publish <any real issue>` push an unrelated stranded lane
            // and stamp `Closes #<that issue>` on its pull request. This is the test that goes red if
            // the legacy fallback is reinstated in the issue-argument branch.
            const trees = [...otherAuthorLanes(), legacyWorktree()];

            expect(() => resolveAuthorLane(2039, trees, PRIMARY_ROOT, undefined, () => true)).toThrow(
                /expected exactly one locked author lane for issue #2039/
            );
        });

        it('never resolves a legacy candidate whose path does not enclose cwd, even with an open pull request', () => {
            // Live on this machine: several author-locked, off-convention worktrees carry open
            // pull requests beside the primary root. Without the containment check, `cwd` outside
            // every one of them would still let the loop resolve and push whichever candidate
            // sorts first by canonical path length, instead of refusing outright.
            const trees = [...otherAuthorLanes(), legacyWorktree()];
            const { port, calls } = fakePort({ trees, cwd: PRIMARY_ROOT, existing: 2275 });

            expect(() => publishLane(undefined, port)).toThrow(
                /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('never treats the primary worktree as a legacy candidate, even locked with an open pull request', () => {
            // `git worktree list` always lists the primary checkout first. A hand-locked root
            // whose branch happens to have an open pull request must still refuse, symmetrically
            // with `removeLane`'s own explicit "refusing to remove the primary worktree" check.
            const trees = [
                worktree({ path: PRIMARY_ROOT, branch: 'main', lockReason: AUTHOR_LOCK_REASON }),
                ...otherAuthorLanes(),
            ];
            const { port, calls } = fakePort({ trees, cwd: PRIMARY_ROOT, existing: 2275 });

            expect(() => publishLane(undefined, port)).toThrow(
                /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('resolves an explicitly selected off-convention branch with an open pull request', () => {
            const trees = [...otherAuthorLanes(), legacyWorktree()];

            expect(resolveAuthorLane(undefined, trees, `${LEGACY_LANE}/src`, undefined, () => true)).toEqual({
                path: LEGACY_LANE,
                branch: LEGACY_BRANCH,
                legacy: true,
            });
        });

        it('refuses an off-convention branch with no open pull request, naming the branch as the reason', () => {
            const trees = [...otherAuthorLanes(), legacyWorktree()];

            expect(() => resolveAuthorLane(undefined, trees, LEGACY_LANE, undefined, () => false)).toThrow(
                new RegExp(`${LEGACY_BRANCH.replace('/', '\\/')}.*no open pull request`)
            );
        });

        it('refuses a lock that names another owner without telling the caller how to take it', () => {
            // The lock reason is the only ownership signal this gate has, so an unrecognized
            // `active:<someone>` is an owner, not a lane that forgot to migrate. Printing the
            // unlock/relock pair here is a recipe: run the two commands and the next invocation
            // resolves, commits, pushes, and rewrites that owner's pull request.
            const trees = [...otherAuthorLanes(), legacyWorktree({ lockReason: 'active:principal' })];
            const message = refusalMessage(() =>
                resolveAuthorLane(undefined, trees, LEGACY_LANE, undefined, () => true)
            );

            expect(message).toContain('active:principal');
            expect(message).toContain(`only ${AUTHOR_LOCK_REASON} may publish`);
            expect(message).not.toContain('git worktree unlock');
            expect(message).not.toContain('git worktree lock');
        });

        it('offers the lock migration only for a lock that names nobody', () => {
            const remedy = new RegExp(
                `git worktree unlock ${LEGACY_LANE} && git worktree lock --reason ${AUTHOR_LOCK_REASON} ${LEGACY_LANE}`
            );
            const unowned = (lockReason: string | undefined) => [...otherAuthorLanes(), legacyWorktree({ lockReason })];

            expect(
                refusalMessage(() =>
                    resolveAuthorLane(undefined, unowned(undefined), LEGACY_LANE, undefined, () => true)
                )
            ).toMatch(remedy);
            // `lane-remove:<pid>` is `removeLane`'s own marker: it records a removal, not an owner.
            expect(
                refusalMessage(() =>
                    resolveAuthorLane(undefined, unowned('lane-remove:2147483647'), LEGACY_LANE, undefined, () => true)
                )
            ).toMatch(remedy);
        });

        it('does not treat a foreign lock on an off-convention branch as a legacy candidate at all', () => {
            // A collaboration-session lock is not "not yet migrated" — it was never an author lane.
            // Without a proven open pull request it must fall through to the ordinary refusal, not
            // a legacy-specific one that would wrongly invite relocking someone else's worktree.
            const trees = [
                ...otherAuthorLanes(),
                legacyWorktree({ lockReason: 'active:collab-lane-3', branch: 'collab/sync' }),
            ];

            expect(() => resolveAuthorLane(undefined, trees, LEGACY_LANE, undefined, () => false)).toThrow(
                /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
            );
        });

        it('parses no issue number out of a legacy branch whose slug happens to end in digits', () => {
            expect(laneIssueNumber(LEGACY_BRANCH)).toBeUndefined();
            expect(laneIssueNumber('fix/proof-metering-bs1770-2039')).toBeUndefined();
            expect(laneIssueNumber('fix/arrangement-satellite-paths-2039')).toBeUndefined();
        });

        it('falls through to a valid enclosing conforming lane when a deeper legacy candidate refuses', () => {
            // The legacy candidate is nested inside the conforming lane and is the deepest enclosing
            // candidate, so it is tried first. Its lock is wrong (`active:collab-lane-9`, not
            // AUTHOR_LOCK_REASON) and it does have an open pull request, so `resolveLegacyCandidate`
            // refuses it as someone else's worktree. That refusal is the deepest candidate's, not
            // the operator's: the loop must record it and fall through to the shallower conforming
            // lane the operator is actually standing in.
            const outer = worktree({ path: '/repo/.agents/worktrees/agent--outer', branch: 'agent/outer' });
            const nestedLegacy = worktree({
                path: '/repo/.agents/worktrees/agent--outer/legacy-nested',
                branch: 'hotfix/legacy-nested',
                lockReason: 'active:collab-lane-9',
            });

            expect(
                resolveAuthorLane(
                    undefined,
                    [outer, nestedLegacy],
                    '/repo/.agents/worktrees/agent--outer/legacy-nested/src',
                    undefined,
                    () => true
                )
            ).toEqual({ path: '/repo/.agents/worktrees/agent--outer', branch: 'agent/outer', legacy: false });
        });

        it.each([
            ['the token is rejected', 'gh: Bad credentials (HTTP 401)'],
            [
                'the branch has more than one open pull request',
                'branch fix/legacy-nested has more than one open pull request',
            ],
        ])('propagates a pull-request lookup that failed when %s', (_case, failure) => {
            // A throw out of `hasOpenPullRequest` means "could not find out", never "this candidate
            // does not apply". Only `resolveLegacyCandidate`'s own two refusals mean the latter, so
            // an unknown must stop resolution instead of falling through to a shallower lane and
            // pushing it.
            const outer = worktree({ path: '/repo/.agents/worktrees/agent--outer', branch: 'agent/outer' });
            const nestedLegacy = worktree({
                path: '/repo/.agents/worktrees/agent--outer/legacy-nested',
                branch: 'hotfix/legacy-nested',
            });

            expect(() =>
                resolveAuthorLane(
                    undefined,
                    [outer, nestedLegacy],
                    '/repo/.agents/worktrees/agent--outer/legacy-nested/src',
                    undefined,
                    () => {
                        throw new Error(failure);
                    }
                )
            ).toThrow(failure);
        });

        it('publishes a legacy lane by pushing only, leaving its pull request exactly as written', () => {
            // `lane:publish` did not author this pull request and cannot reproduce it:
            // `laneIssueNumber` reads only the `agent/<issue>/` shape, so recomposing the body would
            // replace a hand-written `Closes #2039` with `None.` and stop the merge closing the
            // issue. The push is the whole deliverable.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(publishLane(undefined, port)).toBe(2275);
            expect(calls).toContain(`push:${LEGACY_BRANCH}`);
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('readModel:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('prMeta:'))).toBe(false);
        });

        it('never judges a legacy lane by the product-scope how-to-test gate, even with a command-only --test', () => {
            // A legacy lane writes no body (the contract above), so a command-only --test here is
            // free text the operator chose for some other purpose, not a How-to-test section this
            // gate could be protecting. The gate must not merely decline to act on it: it must
            // never read the lane's diff at all, so it stays a push-only publish exactly as before
            // this gate existed, regardless of --test content or product-scope paths.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
                changedPaths: [PRODUCT_SCOPE_PATH],
            });

            expect(publishLane(undefined, port, undefined, COMMAND_ONLY_TEST)).toBe(2275);

            expect(calls).toContain(`push:${LEGACY_BRANCH}`);
            expect(calls.some((call) => call.startsWith('changedPaths:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
        });

        it('applies metadata to a legacy pull request only when --model is explicit', () => {
            // The flag is the one thing that proves the operator wants the mechanism applied to a
            // pull request this script never authored. Even then, its title and body stay
            // untouched: only label and milestone are asserted, against the
            // existing pull request number the legacy path already re-proved open.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
                currentMetadata: { labels: [] },
            });

            expect(
                publishLane(undefined, port, undefined, undefined, undefined, undefined, { model: 'kimi-k2.5' })
            ).toBe(2275);

            expect(calls).toContain(`saveModel:${LEGACY_BRANCH}:kimi-k2.5`);
            expect(calls).toContain('label:kimi-k2.5');
            expect(calls).toContain('prMeta:2275');
            expect(calls).toContain('metaEdit:2275:kimi-k2.5:-:-');
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
        });

        it('refuses metadata flags on a legacy lane without --model instead of dropping them', () => {
            // A parsed-then-silently-dropped flag is the worst outcome: the operator believes the
            // milestone or label was applied and the publish exits 0. Without --model the
            // whole mechanism is opted out for this lane, so the flags must refuse loudly.
            const milestone = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(() =>
                publishLane(undefined, milestone.port, undefined, undefined, undefined, undefined, {
                    milestone: 'v1.2',
                })
            ).toThrow(/metadata flags require --model on a legacy lane/);
            expect(milestone.calls.some((call) => call.startsWith('push:'))).toBe(false);

            const label = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(() =>
                publishLane(undefined, label.port, undefined, undefined, undefined, undefined, {
                    labels: ['bug'],
                })
            ).toThrow(/metadata flags require --model on a legacy lane/);
            expect(label.calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('publishes a legacy lane whose only commits above origin/main are merges', () => {
            // The newest-non-merge-commit title rule, and the refusal for a lane that has no such
            // commit, both exist to name a title this script is about to write. A legacy lane's
            // title is not this script's to write, so neither may reach it. `subject: null` is
            // exactly the input that refuses on a conforming lane; here the push must still happen.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
                subject: null,
            });

            expect(publishLane(undefined, port)).toBe(2275);
            expect(calls).toContain(`push:${LEGACY_BRANCH}`);
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
        });

        it('asks about the legacy lane own branch, both when authorizing and after the push', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            publishLane(undefined, port);

            expect(calls.filter((call) => call.startsWith('pr:'))).toEqual([
                `pr:${LEGACY_BRANCH}`,
                `pr:${LEGACY_BRANCH}`,
            ]);
        });

        it('refuses when the pull request that authorized the legacy push is gone by the time it lands', () => {
            // Resolution and the post-push lookup are two separate queries. If the pull request
            // closed in between there is nothing to update and nothing this script may author, so
            // it must refuse rather than open a replacement carrying a regenerated body.
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existingByCall: [2275, undefined],
            });

            expect(() => publishLane(undefined, port)).toThrow(/no longer has an open pull request/);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
        });
    });
});

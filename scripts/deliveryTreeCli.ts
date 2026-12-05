import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { AUTHOR_LOCK_REASON } from './githubAppIdentity.ts';
import { reviewBundlePath } from './reviewBundleLocator.ts';
import {
    create,
    load,
    required,
    update,
    type Slice,
    type Dispatch,
    type ExactRange,
    type Handoff,
    type Tree,
} from './deliveryTree.ts';

function parseInput(text: string) {
    const value: unknown = text ? JSON.parse(text) : {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('input must be an object');
    const field = (name: string): string => {
        if (!Object.hasOwn(value, name)) return '';
        const item: unknown = Reflect.get(value, name);
        if (typeof item !== 'string' || !item) throw new Error(`invalid ${name}`);
        return item;
    };
    const dependencies: unknown = Reflect.get(value, 'dependencies');
    if (
        dependencies !== undefined &&
        (!Array.isArray(dependencies) || !dependencies.every((item: unknown) => typeof item === 'string'))
    )
        throw new Error('invalid dependencies');
    const pr: unknown = Reflect.get(value, 'pr');
    if (pr !== undefined && (typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr <= 0))
        throw new Error('invalid pr');
    const reviewedFullDiff: unknown = Reflect.get(value, 'reviewedFullDiff');
    if (reviewedFullDiff !== undefined && typeof reviewedFullDiff !== 'boolean')
        throw new Error('invalid reviewedFullDiff');
    return {
        projectId: field('projectId'),
        sliceId: field('sliceId'),
        lane: field('lane'),
        branch: field('branch'),
        coder: field('coder'),
        worker: field('worker'),
        lead: field('lead'),
        priority: field('priority'),
        budget: field('budget'),
        id: field('id'),
        to: field('to'),
        request: field('request'),
        decisions: field('decisions'),
        evidence: field('evidence'),
        risks: field('risks'),
        files: field('files'),
        symbols: field('symbols'),
        patterns: field('patterns'),
        invariants: field('invariants'),
        validation: field('validation'),
        digest: field('digest'),
        baseSha: field('baseSha'),
        headSha: field('headSha'),
        stance: field('stance'),
        bundle: field('bundle'),
        handoffId: field('handoffId'),
        outcome: field('outcome'),
        sessionId: field('sessionId'),
        model: field('model'),
        decision: field('decision'),
        dependencies: dependencies ?? [],
        pr: pr ?? 0,
        reviewedFullDiff: reviewedFullDiff ?? false,
    };
}
const [role, action, ...args] = process.argv.slice(2);
function option(name: string): string {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? '' : (args[i + 1] ?? '');
}
function git(path: string, ...args: string[]): string {
    return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }).trimEnd();
}
function fail(message: string): never {
    throw new Error(message);
}
function canonical(path: string): string {
    const target = resolve(path);
    let ancestor = target;
    while (true) {
        try {
            return resolve(realpathSync(ancestor), relative(ancestor, target));
        } catch (error: unknown) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
            const next = dirname(ancestor);
            if (next === ancestor) throw error;
            ancestor = next;
        }
    }
}
function contains(root: string, path: string): boolean {
    const offset = relative(root, path);
    return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}
function current(slice: Slice): ExactRange & { patch: string } {
    const path = realpathSync(slice.lane);
    const common = realpathSync(resolve(path, git(path, 'rev-parse', '--git-common-dir')));
    const primary = dirname(common);
    if (common !== realpathSync(resolve(process.cwd(), git(process.cwd(), 'rev-parse', '--git-common-dir'))))
        fail('lane belongs to a different primary');
    const entries = git(path, 'worktree', 'list', '--porcelain').split('\n\n');
    const entry = entries.find((e) => e.split('\n')[0] === `worktree ${path}`);
    if (
        !entry?.includes(`\nbranch refs/heads/${slice.branch}\n`) ||
        !entry.split('\n').includes(`locked ${AUTHOR_LOCK_REASON}`)
    )
        fail('lane is not registered with the expected branch and author lock');
    if (git(path, 'symbolic-ref', '--short', 'HEAD') !== slice.branch || path === primary)
        fail('wrong lane branch or primary');
    if (git(path, 'status', '--porcelain')) fail('lane must be clean');
    const headSha = git(path, 'rev-parse', 'HEAD');
    const baseSha = git(path, 'merge-base', 'refs/remotes/origin/main', headSha);
    const patch = execFileSync(
        'git',
        ['-C', path, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', baseSha, headSha, '--'],
        {
            maxBuffer: 128 * 1024 * 1024,
        }
    );
    return {
        baseSha,
        headSha,
        digest: createHash('sha256').update(patch).digest('hex'),
        patch: patch.toString('utf8'),
    };
}
function id(value: unknown): string {
    if (
        typeof value !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) ||
        ['constructor', '__proto__', 'prototype'].includes(value)
    )
        fail('invalid stable ID');
    return value;
}
function own<T>(map: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(map, key) ? map[key] : undefined;
}
function ownsSlice(slice: Slice, role: string | undefined, actor: string): boolean {
    if (role === 'manager') return true;
    if (role === 'lead') return slice.lead === actor;
    if (role === 'worker') return slice.worker === actor;
    return role === 'coder' && slice.coder === actor;
}
function handoffVisible(
    handoff: Handoff,
    tree: Tree,
    slice: Slice | undefined,
    role: string | undefined,
    actor: string
): boolean {
    if (!slice || handoff.projectId !== tree.projectId || !ownsSlice(slice, role, actor)) return false;
    const levels = [tree.manager, slice.lead, slice.worker, slice.coder];
    const index = ['manager', 'lead', 'worker', 'coder'].indexOf(role ?? '');
    if (index < 0 || levels[index] !== actor || levels.filter((identity) => identity === actor).length !== 1)
        return false;
    const adjacent = [levels[index - 1], levels[index + 1]].filter(
        (identity) => typeof identity === 'string' && identity !== actor
    );
    return (
        (handoff.from === actor && adjacent.includes(handoff.to)) ||
        (handoff.to === actor && adjacent.includes(handoff.from))
    );
}
function sliceView(slice: Slice, role: string | undefined): object {
    if (role === 'coder') return { id: slice.id, lane: slice.lane, branch: slice.branch };
    if (role === 'lead')
        return {
            id: slice.id,
            state: slice.state,
            priority: slice.priority,
            budget: slice.budget,
            worker: slice.worker,
        };
    if (role === 'manager')
        return {
            id: slice.id,
            state: slice.state,
            priority: slice.priority,
            budget: slice.budget,
            lead: slice.lead,
            dependencies: slice.dependencies,
        };
    return slice;
}
function same(a: ExactRange, b: ExactRange): boolean {
    return a.baseSha === b.baseSha && a.headSha === b.headSha && a.digest === b.digest;
}
try {
    if (!['manager', 'lead', 'worker', 'coder'].includes(role ?? '')) fail('expected manager, lead, worker or coder');
    const store = option('store');
    const actor = option('actor');
    if (!isAbsolute(store) || !actor) fail('absolute --store and --actor required');
    const input = parseInput(option('input'));
    // The store must be outside this checkout and on the same volume as the repository.
    const repo = realpathSync(git(process.cwd(), 'rev-parse', '--show-toplevel'));
    const common = realpathSync(resolve(repo, git(repo, 'rev-parse', '--git-common-dir')));
    const primary = dirname(common);
    const target = canonical(store);
    const worktrees = git(repo, 'worktree', 'list', '--porcelain', '-z')
        .split('\0')
        .filter((entry) => entry.startsWith('worktree '))
        .map((entry) => canonical(entry.slice('worktree '.length)));
    if (worktrees.some((worktree) => contains(worktree, target)))
        fail('store must be outside all registered worktrees');
    let ancestor = target;
    while (true) {
        try {
            statSync(ancestor);
            break;
        } catch (error: unknown) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
            const next = dirname(ancestor);
            if (next === ancestor) throw error;
            ancestor = next;
        }
    }
    if (statSync(ancestor).dev !== statSync(primary).dev) fail('store must be on the repository volume');
    if (action === 'resume') {
        const tree = load(store) ?? fail('project missing');
        if (role === 'manager' && tree.manager !== actor) fail('not project manager');
        const owned = Object.values(tree.slices).filter((slice) => ownsSlice(slice, role, actor));
        const ownedById = new Map(owned.map((slice) => [slice.id, slice]));
        const slices = owned.map((slice) => sliceView(slice, role));
        console.log(
            JSON.stringify({
                version: 1,
                projectId: tree.projectId,
                manager: role === 'manager' ? tree.manager : undefined,
                slices,
                handoffs: tree.handoffs.filter((handoff) =>
                    handoffVisible(handoff, tree, ownedById.get(handoff.sliceId), role, actor)
                ),
                dispatches: Object.values(tree.dispatches)
                    .filter((d) => {
                        const slice = ownedById.get(d.sliceId);
                        if (!slice || d.owner !== slice.worker) return false;
                        if (role === 'worker') return slice.worker === actor;
                        return role === 'coder' && d.kind === 'reserve' && slice.coder === actor && d.coder === actor;
                    })
                    .map((d) =>
                        role === 'coder'
                            ? { id: d.id, sliceId: d.sliceId, handoffId: d.handoffId, status: d.status }
                            : d
                    ),
            })
        );
    } else if (action === 'review-diff') {
        const tree = load(store) ?? fail('project missing');
        id(input.sliceId);
        const slice = own(tree.slices, input.sliceId) ?? fail('slice missing');
        if (role !== 'worker' || slice.worker !== actor) fail('only assigned worker can review');
        process.stdout.write(JSON.stringify(current(slice)) + '\n');
    } else {
        const result = update(store, (tree) => {
            if (action === 'init' || action === 'standalone') {
                required(input, 'projectId');
                id(input.projectId);
                if (tree) {
                    if (
                        tree.projectId !== input.projectId ||
                        (action === 'init' && tree.manager !== actor) ||
                        (action === 'standalone' && own(tree.slices, input.sliceId)?.worker !== actor)
                    )
                        fail('store already owned');
                    return { tree, result: { resumed: true }, changed: false };
                }
                if ((action === 'init' && role !== 'manager') || (action === 'standalone' && role !== 'worker'))
                    fail('wrong role');
                tree = create(input.projectId, role === 'manager' ? actor : null);
                if (action === 'standalone') {
                    required(input, 'sliceId', 'lane', 'branch', 'coder');
                    id(input.sliceId);
                    tree.slices[input.sliceId] = {
                        id: input.sliceId,
                        worker: actor,
                        coder: input.coder,
                        lane: input.lane,
                        branch: input.branch,
                        dependencies: [],
                        state: 'active',
                    };
                }
                return { tree, result: { created: true } };
            }
            if (!tree) fail('project missing');
            if (action === 'register') {
                if (role !== 'manager' || tree.manager !== actor) fail('only manager can register');
                required(input, 'sliceId', 'worker', 'lead', 'coder', 'lane', 'branch', 'priority', 'budget');
                id(input.sliceId);
                if (Object.hasOwn(tree.slices, input.sliceId)) fail('slice exists');
                const dependencies = input.dependencies ?? [];
                if (
                    !Array.isArray(dependencies) ||
                    dependencies.some((dep: string) => !Object.hasOwn(tree!.slices, id(dep)))
                )
                    fail('unknown dependency');
                tree.slices[input.sliceId] = {
                    id: input.sliceId,
                    worker: input.worker,
                    lead: input.lead,
                    coder: input.coder,
                    lane: input.lane,
                    branch: input.branch,
                    priority: input.priority,
                    budget: input.budget,
                    dependencies,
                    state: 'active',
                };
            } else {
                id(input.sliceId);
                const s = own(tree.slices, input.sliceId) ?? fail('slice missing');
                if (action === 'handoff') {
                    required(input, 'id', 'to', 'request', 'decisions', 'evidence', 'risks');
                    id(input.id);
                    if (role === 'worker' && input.to === s.coder)
                        required(input, 'files', 'symbols', 'patterns', 'invariants', 'validation');
                    const levels = [tree.manager, s.lead, s.worker, s.coder];
                    const from = levels.indexOf(actor),
                        to = levels.indexOf(input.to);
                    if (
                        from < 0 ||
                        ['manager', 'lead', 'worker', 'coder'][from] !== role ||
                        Math.abs(from - to) !== 1 ||
                        levels.indexOf(input.to) < 0
                    )
                        fail('handoff must be between adjacent owners');
                    if (tree.handoffs.some((h) => h.id === input.id)) fail('handoff ID exists');
                    const handoff: Handoff = {
                        version: 1,
                        id: input.id,
                        projectId: tree.projectId,
                        sliceId: input.sliceId,
                        from: actor,
                        to: input.to,
                        request: input.request,
                        decisions: input.decisions,
                        evidence: input.evidence,
                        risks: input.risks,
                    };
                    if (role === 'worker' && input.to === s.coder) {
                        handoff.files = input.files;
                        handoff.symbols = input.symbols;
                        handoff.patterns = input.patterns;
                        handoff.invariants = input.invariants;
                        handoff.validation = input.validation;
                    }
                    tree.handoffs.push(handoff);
                } else if (action === 'signoff') {
                    if (role !== 'worker' || s.worker !== actor) fail('only assigned worker can sign off');
                    required(input, 'digest', 'baseSha', 'headSha', 'evidence');
                    const now = current(s);
                    if (
                        input.digest !== now.digest ||
                        input.baseSha !== now.baseSha ||
                        input.headSha !== now.headSha ||
                        input.reviewedFullDiff !== true
                    )
                        fail('exact full diff attestation required');
                    s.signoff = {
                        baseSha: now.baseSha,
                        headSha: now.headSha,
                        digest: now.digest,
                        worker: actor,
                        evidence: input.evidence,
                    };
                } else if (action === 'reserve' || action === 'blind') {
                    if (role !== 'worker' || s.worker !== actor) fail('only assigned worker can reserve');
                    const slices = tree.slices;
                    if (s.dependencies.some((dep: string) => own(slices, dep)?.state !== 'complete'))
                        fail('dependency incomplete');
                    let bound: Partial<Dispatch> = {};
                    let natural: unknown[];
                    if (action === 'blind') {
                        required(input, 'headSha', 'stance', 'bundle');
                        const now = current(s);
                        if (!s.signoff || !same(s.signoff, now) || input.headSha !== now.headSha)
                            fail('fresh exact-head worker signoff required');
                        if (s.pr) {
                            if (
                                realpathSync(input.bundle) !==
                                realpathSync(reviewBundlePath(primary, s.pr, now.headSha))
                            )
                                fail('bundle is not the canonical protected review bundle');
                            const manifest: unknown = JSON.parse(
                                readFileSync(resolve(input.bundle, 'manifest.json'), 'utf8')
                            );
                            if (
                                typeof manifest !== 'object' ||
                                manifest === null ||
                                Array.isArray(manifest) ||
                                !('pr' in manifest) ||
                                !('baseRefName' in manifest) ||
                                !('baseSha' in manifest) ||
                                !('headSha' in manifest)
                            )
                                fail('invalid manifest');
                            if (
                                manifest.pr !== s.pr ||
                                manifest.baseRefName !== 'main' ||
                                manifest.baseSha !== now.baseSha ||
                                manifest.headSha !== now.headSha
                            )
                                fail('bundle does not match lane');
                        }
                        bound = {
                            baseSha: now.baseSha,
                            headSha: now.headSha,
                            stance: input.stance,
                            bundle: input.bundle,
                        };
                        natural = [tree.projectId, input.sliceId, action, now.baseSha, now.headSha, input.stance];
                    } else {
                        required(input, 'handoffId');
                        id(input.handoffId);
                        const handoff = tree.handoffs.find(
                            (h) =>
                                h.id === input.handoffId &&
                                h.sliceId === input.sliceId &&
                                h.from === actor &&
                                h.to === s.coder
                        );
                        if (
                            !handoff ||
                            !handoff.files ||
                            !handoff.symbols ||
                            !handoff.patterns ||
                            !handoff.invariants ||
                            !handoff.validation
                        )
                            fail('coder brief required');
                        bound = { handoffId: input.handoffId, coder: s.coder };
                        natural = [tree.projectId, input.sliceId, action, input.handoffId];
                    }
                    const ticketId = createHash('sha256').update(JSON.stringify(natural)).digest('hex');
                    const existing = own(tree.dispatches, ticketId);
                    if (existing) return { tree, result: { granted: false, ticket: existing }, changed: false };
                    const ticket: Dispatch = {
                        id: ticketId,
                        sliceId: input.sliceId,
                        owner: actor,
                        kind: action,
                        status: 'pending',
                        ...bound,
                    };
                    tree.dispatches[ticketId] = ticket;
                    return { tree, result: { granted: true, ticket } };
                } else if (action === 'record-dispatch') {
                    required(input, 'id', 'outcome');
                    id(input.id);
                    const d = own(tree.dispatches, input.id) ?? fail('ticket missing');
                    if (
                        role !== 'worker' ||
                        s.worker !== actor ||
                        d.owner !== actor ||
                        d.sliceId !== input.sliceId ||
                        d.status !== 'pending'
                    )
                        fail('ticket not pending for owner');
                    if (input.outcome === 'session') {
                        required(input, 'sessionId', 'model');
                        if (
                            (d.kind === 'blind' && [s.worker, s.coder].includes(input.sessionId)) ||
                            Object.values(tree.dispatches).some((x) => x.session?.id === input.sessionId)
                        )
                            fail('session reused');
                        if (d.kind === 'blind' && !d.headSha) fail('blind ticket missing head');
                        d.session =
                            d.kind === 'blind' ? { id: input.sessionId, headSha: d.headSha } : { id: input.sessionId };
                        d.model = input.model;
                    } else if (input.outcome !== 'handoff-only') fail('unknown dispatch outcome');
                    d.status = input.outcome;
                } else if (action === 'complete') {
                    if (role !== 'worker' || s.worker !== actor) fail('only worker can complete');
                    required(input, 'decision', 'evidence');
                    s.completion = { decision: input.decision, evidence: input.evidence };
                    s.state = 'complete';
                } else if (action === 'attach-pr') {
                    if (
                        role !== 'manager' ||
                        tree.manager !== actor ||
                        !Number.isSafeInteger(input.pr) ||
                        input.pr <= 0 ||
                        s.pr
                    )
                        fail('invalid PR binding');
                    s.pr = input.pr;
                } else if (action === 'prioritize') {
                    if (role !== 'manager' || tree.manager !== actor) fail('only manager can prioritize');
                    required(input, 'priority', 'budget');
                    s.priority = input.priority;
                    s.budget = input.budget;
                } else fail('unknown action');
            }
            return { tree, result: { ok: true } };
        });
        console.log(JSON.stringify(result));
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}

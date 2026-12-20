import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

import {
    assertStandaloneAssignment,
    create,
    distinctRoleIdentities,
    load,
    parseInput,
    pathWithinWorktree,
    required,
    storeOnRepositoryVolume,
    update,
    type Slice,
    type Dispatch,
    type ExactRange,
    type Handoff,
    type Tree,
} from './deliveryTree.ts';
import { AUTHOR_LOCK_REASON, githubAuthorizationGitEnv } from './githubAppIdentity.ts';
import { reviewBundlePath } from './reviewBundleLocator.ts';

const [role, action, ...args] = process.argv.slice(2);
const gitEnvironment = githubAuthorizationGitEnv();
function option(name: string): string {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? '' : (args[i + 1] ?? '');
}
function git(path: string, ...args: string[]): string {
    return execFileSync('git', ['-C', path, ...args], {
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        env: gitEnvironment,
    }).trimEnd();
}
function fail(message: string): never {
    throw new Error(message);
}
const REQUIRED_BUNDLE_ARTIFACTS = [
    'diff.patch',
    'manifest.json',
    'pr.md',
    'review-size.json',
    'risk-plan.json',
    'contracts/AGENTS.md',
    'contracts/CLAUDE.md',
] as const;
function missingPath(error: unknown): boolean {
    return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}
function canonical(path: string): string {
    const { root } = parse(path);
    let resolved = root;
    for (const component of path.slice(root.length).split(/[\\/]+/u)) {
        if (component === '' || component === '.') {
            continue;
        }
        if (component === '..') {
            resolved = dirname(resolved);
            continue;
        }
        const candidate = join(resolved, component);
        try {
            resolved = realpathSync(candidate);
        } catch (error: unknown) {
            if (!missingPath(error)) {
                throw error;
            }
            resolved = candidate;
        }
    }
    return resolved;
}
function identity(path: string): string | undefined {
    const info = statOf(path);
    return info === undefined ? undefined : `${String(info.dev)}:${String(info.ino)}`;
}
function statOf(path: string): Stats | undefined {
    try {
        return statSync(path);
    } catch (error: unknown) {
        if (!missingPath(error)) {
            throw error;
        }
        return undefined;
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
    if (common !== realpathSync(resolve(process.cwd(), git(process.cwd(), 'rev-parse', '--git-common-dir')))) {
        fail('lane belongs to a different primary');
    }
    const entries = git(path, 'worktree', 'list', '--porcelain').split('\n\n');
    const entry = entries.find((e) => e.split('\n')[0] === `worktree ${path}`);
    if (
        !entry?.includes(`\nbranch refs/heads/${slice.branch}\n`) ||
        !entry.split('\n').includes(`locked ${AUTHOR_LOCK_REASON}`)
    ) {
        fail('lane is not registered with the expected branch and author lock');
    }
    if (git(path, 'symbolic-ref', '--short', 'HEAD') !== slice.branch || path === primary) {
        fail('wrong lane branch or primary');
    }
    if (git(path, 'status', '--porcelain')) {
        fail('lane must be clean');
    }
    const headSha = git(path, 'rev-parse', 'HEAD');
    const baseSha = git(path, 'merge-base', 'refs/remotes/origin/main', headSha);
    const patch = execFileSync(
        'git',
        ['-C', path, 'diff', '--no-ext-diff', '--no-textconv', `${baseSha}...${headSha}`],
        {
            maxBuffer: 128 * 1024 * 1024,
            env: gitEnvironment,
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
    ) {
        fail('invalid stable ID');
    }
    return value;
}
function own<TValue>(map: Record<string, TValue>, key: string): TValue | undefined {
    return Object.hasOwn(map, key) ? map[key] : undefined;
}
function assertDependenciesComplete(tree: Tree, slice: Slice): void {
    const pending = [...slice.dependencies];
    const visited = new Set<string>();
    while (pending.length > 0) {
        const dependencyId = pending.pop();
        if (dependencyId === undefined || visited.has(dependencyId)) {
            continue;
        }
        visited.add(dependencyId);
        const dependency = own(tree.slices, dependencyId);
        if (!dependency || dependency.state !== 'complete') {
            fail('dependency incomplete');
        }
        pending.push(...dependency.dependencies);
    }
}
function ownsSlice(slice: Slice, role: string | undefined, actor: string): boolean {
    if (role === 'manager') {
        return true;
    }
    if (role === 'lead') {
        return slice.lead === actor;
    }
    if (role === 'worker') {
        return slice.worker === actor;
    }
    return role === 'coder' && slice.coder === actor;
}
function handoffVisible(
    handoff: Handoff,
    tree: Tree,
    slice: Slice | undefined,
    role: string | undefined,
    actor: string
): boolean {
    if (!slice || handoff.projectId !== tree.projectId || !ownsSlice(slice, role, actor)) {
        return false;
    }
    const levels = [tree.manager, slice.lead, slice.worker, slice.coder];
    const index = ['manager', 'lead', 'worker', 'coder'].indexOf(role ?? '');
    if (index < 0 || levels[index] !== actor || levels.filter((identity) => identity === actor).length !== 1) {
        return false;
    }
    const adjacent = [levels[index - 1], levels[index + 1]].filter(
        (identity) => typeof identity === 'string' && identity !== actor
    );
    return (
        (handoff.from === actor && adjacent.includes(handoff.to)) ||
        (handoff.to === actor && adjacent.includes(handoff.from))
    );
}
function sliceView(slice: Slice, role: string | undefined): object {
    if (role === 'coder') {
        return { id: slice.id, lane: slice.lane, branch: slice.branch };
    }
    if (role === 'lead') {
        return {
            id: slice.id,
            state: slice.state,
            priority: slice.priority,
            budget: slice.budget,
            worker: slice.worker,
        };
    }
    if (role === 'manager') {
        return {
            id: slice.id,
            state: slice.state,
            priority: slice.priority,
            budget: slice.budget,
            lead: slice.lead,
            dependencies: slice.dependencies,
        };
    }
    return slice;
}
function same(a: ExactRange, b: ExactRange): boolean {
    return a.baseSha === b.baseSha && a.headSha === b.headSha && a.digest === b.digest;
}
try {
    if (!['manager', 'lead', 'worker', 'coder'].includes(role ?? '')) {
        fail('expected manager, lead, worker or coder');
    }
    const storeOption = option('store');
    const actor = option('actor');
    if (!isAbsolute(storeOption) || !actor) {
        fail('absolute --store and --actor required');
    }
    const input = parseInput(option('input'));
    // The store must be outside this checkout and on the same volume as the repository.
    const store = canonical(storeOption);
    const repo = realpathSync(git(process.cwd(), 'rev-parse', '--show-toplevel'));
    const common = realpathSync(resolve(repo, git(repo, 'rev-parse', '--git-common-dir')));
    const primary = dirname(common);
    const worktrees = git(repo, 'worktree', 'list', '--porcelain', '-z')
        .split('\0')
        .filter((entry) => entry.startsWith('worktree '))
        .map((entry) => canonical(entry.slice('worktree '.length)));
    if (worktrees.some((worktree) => pathWithinWorktree(store, worktree, identity))) {
        fail('store must be outside all registered worktrees');
    }
    if (!storeOnRepositoryVolume(store, primary, (path) => statOf(path)?.dev)) {
        fail('store must be on the repository volume');
    }
    if (action === 'resume') {
        const tree = load(store) ?? fail('project missing');
        if (role === 'manager' && tree.manager !== actor) {
            fail('not project manager');
        }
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
                        if (!slice || d.owner !== slice.worker) {
                            return false;
                        }
                        if (role === 'worker') {
                            return slice.worker === actor;
                        }
                        return role === 'coder' && d.kind === 'reserve' && slice.coder === actor && d.coder === actor;
                    })
                    .map((d) => {
                        if (role === 'coder') {
                            return { id: d.id, sliceId: d.sliceId, handoffId: d.handoffId, status: d.status };
                        }
                        return d;
                    }),
            })
        );
    } else if (action === 'review-diff') {
        const tree = load(store) ?? fail('project missing');
        id(input.sliceId);
        const slice = own(tree.slices, input.sliceId) ?? fail('slice missing');
        if (role !== 'worker' || slice.worker !== actor) {
            fail('only assigned worker can review');
        }
        process.stdout.write(`${JSON.stringify(current(slice))}\n`);
    } else {
        function initialize(tree: Tree | undefined): {
            tree: Tree;
            result: Record<string, unknown>;
            changed?: boolean;
        } {
            required(input, 'projectId');
            id(input.projectId);
            if (tree) {
                if (
                    tree.projectId !== input.projectId ||
                    (action === 'init' && tree.manager !== actor) ||
                    (action === 'standalone' && own(tree.slices, input.sliceId)?.worker !== actor)
                ) {
                    fail('store already owned');
                }
                if (action === 'standalone') {
                    const slice = own(tree.slices, input.sliceId) ?? fail('slice missing');
                    assertStandaloneAssignment(input, slice);
                }
                return { tree, result: { resumed: true }, changed: false };
            }
            if ((action === 'init' && role !== 'manager') || (action === 'standalone' && role !== 'worker')) {
                fail('wrong role');
            }
            tree = create(input.projectId, role === 'manager' ? actor : null);
            if (action === 'standalone') {
                required(input, 'sliceId', 'lane', 'branch', 'coder');
                id(input.sliceId);
                if (!distinctRoleIdentities([actor, input.coder])) {
                    fail('duplicate role identity');
                }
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
        function register(tree: Tree): void {
            if (role !== 'manager' || tree.manager !== actor) {
                fail('only manager can register');
            }
            required(input, 'sliceId', 'worker', 'lead', 'coder', 'lane', 'branch', 'priority', 'budget');
            id(input.sliceId);
            if (Object.hasOwn(tree.slices, input.sliceId)) {
                fail('slice exists');
            }
            if (!distinctRoleIdentities([tree.manager, input.lead, input.worker, input.coder])) {
                fail('duplicate role identity');
            }
            const dependencies = input.dependencies;
            const slices = tree.slices;
            if (dependencies.some((dep: string) => !Object.hasOwn(slices, id(dep)))) {
                fail('unknown dependency');
            }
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
        }
        function handoff(tree: Tree, s: Slice): void {
            required(input, 'id', 'to', 'request', 'decisions', 'evidence', 'risks');
            id(input.id);
            if (role === 'worker' && input.to === s.coder) {
                required(input, 'files', 'symbols', 'patterns', 'invariants', 'validation');
            }
            const levels = [tree.manager, s.lead, s.worker, s.coder];
            const from = levels.indexOf(actor),
                to = levels.indexOf(input.to);
            if (
                from < 0 ||
                ['manager', 'lead', 'worker', 'coder'][from] !== role ||
                Math.abs(from - to) !== 1 ||
                to < 0
            ) {
                fail('handoff must be between adjacent owners');
            }
            if (tree.handoffs.some((h) => h.id === input.id)) {
                fail('handoff ID exists');
            }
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
        }
        function signoff(s: Slice): void {
            if (role !== 'worker' || s.worker !== actor) {
                fail('only assigned worker can sign off');
            }
            required(input, 'digest', 'baseSha', 'headSha', 'evidence');
            const now = current(s);
            if (
                input.digest !== now.digest ||
                input.baseSha !== now.baseSha ||
                input.headSha !== now.headSha ||
                input.reviewedFullDiff !== true
            ) {
                fail('exact full diff attestation required');
            }
            s.signoff = {
                baseSha: now.baseSha,
                headSha: now.headSha,
                digest: now.digest,
                worker: actor,
                evidence: input.evidence,
            };
        }
        function safeRelativePath(name: string): boolean {
            if (name === '' || isAbsolute(name)) {
                return false;
            }
            return name
                .split(/[\\/]+/u)
                .every((component) => component !== '' && component !== '.' && component !== '..');
        }
        function verifyBundle(pr: number | undefined, range: ExactRange, digest: string, bundleInput: string): string {
            let bundle: string;
            try {
                bundle = realpathSync(bundleInput);
            } catch {
                fail('review bundle is missing or unreadable');
            }
            const bundleInfo = statOf(bundle);
            if (bundleInfo === undefined || !bundleInfo.isDirectory()) {
                fail('review bundle is missing or unreadable');
            }
            try {
                readdirSync(bundle);
            } catch {
                fail('review bundle is missing or unreadable');
            }
            if (pr === undefined) {
                return bundle;
            }
            let expected: string | undefined;
            try {
                expected = realpathSync(reviewBundlePath(primary, pr, range.headSha));
            } catch {
                expected = undefined;
            }
            if (expected === undefined || bundle !== expected) {
                fail('bundle is not the canonical protected review bundle');
            }
            let manifest: unknown;
            try {
                manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
            } catch {
                fail('invalid manifest');
            }
            if (
                typeof manifest !== 'object' ||
                manifest === null ||
                Array.isArray(manifest) ||
                !('pr' in manifest) ||
                !('baseRefName' in manifest) ||
                !('baseSha' in manifest) ||
                !('headSha' in manifest) ||
                !('generated' in manifest)
            ) {
                fail('invalid manifest');
            }
            if (
                manifest.pr !== pr ||
                manifest.baseRefName !== 'main' ||
                manifest.baseSha !== range.baseSha ||
                manifest.headSha !== range.headSha
            ) {
                fail('bundle does not match lane');
            }
            const generated = manifest.generated;
            if (
                !Array.isArray(generated) ||
                !generated.every((name): name is string => typeof name === 'string' && name !== '')
            ) {
                fail('invalid manifest');
            }
            for (const name of REQUIRED_BUNDLE_ARTIFACTS) {
                if (!generated.includes(name)) {
                    fail('review bundle is missing required artifacts');
                }
            }
            for (const name of generated) {
                if (!safeRelativePath(name)) {
                    fail('invalid manifest');
                }
                let artifact: string;
                try {
                    artifact = realpathSync(join(bundle, name));
                } catch {
                    fail('review bundle is missing generated artifact');
                }
                if (!contains(bundle, artifact)) {
                    fail('invalid manifest');
                }
                const info = statOf(artifact);
                if (info === undefined || !info.isFile()) {
                    fail('review bundle is missing generated artifact');
                }
            }
            const diff = readFileSync(join(bundle, 'diff.patch'));
            if (createHash('sha256').update(diff).digest('hex') !== digest) {
                fail('bundle diff.patch differs from the signed diff');
            }
            return bundle;
        }
        function reserve(
            tree: Tree,
            s: Slice,
            kind: 'reserve' | 'blind'
        ): { tree: Tree; result: Record<string, unknown>; changed?: boolean } {
            if (role !== 'worker' || s.worker !== actor) {
                fail('only assigned worker can reserve');
            }
            assertDependenciesComplete(tree, s);
            let bound: Partial<Dispatch>;
            let natural: unknown[];
            if (kind === 'blind') {
                required(input, 'headSha', 'stance', 'bundle');
                const now = current(s);
                if (!s.signoff || !same(s.signoff, now) || input.headSha !== now.headSha) {
                    fail('fresh exact-head worker signoff required');
                }
                const bundle = verifyBundle(s.pr, now, now.digest, input.bundle);
                bound = {
                    baseSha: now.baseSha,
                    headSha: now.headSha,
                    stance: input.stance,
                    bundle,
                };
                natural = [tree.projectId, input.sliceId, kind, now.baseSha, now.headSha, input.stance];
            } else {
                required(input, 'handoffId');
                id(input.handoffId);
                const handoff = tree.handoffs.find(
                    (h) =>
                        h.id === input.handoffId && h.sliceId === input.sliceId && h.from === actor && h.to === s.coder
                );
                if (
                    !handoff ||
                    !handoff.files ||
                    !handoff.symbols ||
                    !handoff.patterns ||
                    !handoff.invariants ||
                    !handoff.validation
                ) {
                    fail('coder brief required');
                }
                bound = { handoffId: input.handoffId, coder: s.coder };
                natural = [tree.projectId, input.sliceId, kind, input.handoffId];
            }
            const ticketId = createHash('sha256').update(JSON.stringify(natural)).digest('hex');
            const existing = own(tree.dispatches, ticketId);
            if (existing) {
                return { tree, result: { granted: false, ticket: existing }, changed: false };
            }
            const ticket: Dispatch = {
                id: ticketId,
                sliceId: input.sliceId,
                owner: actor,
                kind,
                status: 'pending',
                ...bound,
            };
            tree.dispatches[ticketId] = ticket;
            return { tree, result: { granted: true, ticket } };
        }
        function recordDispatch(tree: Tree, s: Slice): void {
            required(input, 'id', 'outcome');
            id(input.id);
            const d = own(tree.dispatches, input.id) ?? fail('ticket missing');
            if (
                role !== 'worker' ||
                s.worker !== actor ||
                d.owner !== actor ||
                d.sliceId !== input.sliceId ||
                d.status !== 'pending'
            ) {
                fail('ticket not pending for owner');
            }
            if (input.outcome === 'session') {
                required(input, 'sessionId', 'model');
                if (
                    (d.kind === 'blind' && [s.worker, s.coder].includes(input.sessionId)) ||
                    Object.values(tree.dispatches).some((x) => x.session?.id === input.sessionId)
                ) {
                    fail('session reused');
                }
                if (d.kind === 'blind' && !d.headSha) {
                    fail('blind ticket missing head');
                }
                d.session = d.kind === 'blind' ? { id: input.sessionId, headSha: d.headSha } : { id: input.sessionId };
                d.model = input.model;
            } else if (input.outcome !== 'handoff-only') {
                fail('unknown dispatch outcome');
            }
            d.status = input.outcome;
        }
        function complete(tree: Tree, s: Slice): void {
            if (role !== 'worker' || s.worker !== actor) {
                fail('only worker can complete');
            }
            required(input, 'decision', 'evidence');
            assertDependenciesComplete(tree, s);
            s.completion = { decision: input.decision, evidence: input.evidence };
            s.state = 'complete';
        }
        function attachPr(tree: Tree, s: Slice): void {
            if (
                role !== 'manager' ||
                tree.manager !== actor ||
                !Number.isSafeInteger(input.pr) ||
                input.pr <= 0 ||
                s.pr
            ) {
                fail('invalid PR binding');
            }
            const pending = Object.values(tree.dispatches).filter(
                (dispatch) => dispatch.sliceId === s.id && dispatch.kind === 'blind' && dispatch.status === 'pending'
            );
            if (pending.length > 0) {
                const now = current(s);
                if (!s.signoff || !same(s.signoff, now)) {
                    fail('fresh exact-head worker signoff required');
                }
                for (const dispatch of pending) {
                    if (
                        dispatch.baseSha !== now.baseSha ||
                        dispatch.headSha !== now.headSha ||
                        dispatch.bundle === undefined
                    ) {
                        fail('pending blind ticket does not match the current signoff');
                    }
                    verifyBundle(input.pr, now, now.digest, dispatch.bundle);
                }
            }
            s.pr = input.pr;
        }
        function prioritize(tree: Tree, s: Slice): void {
            if (role !== 'manager' || tree.manager !== actor) {
                fail('only manager can prioritize');
            }
            required(input, 'priority', 'budget');
            s.priority = input.priority;
            s.budget = input.budget;
        }
        const result = update(store, (tree) => {
            if (action === 'init' || action === 'standalone') {
                return initialize(tree);
            }
            if (!tree) {
                fail('project missing');
            }
            if (action === 'register') {
                register(tree);
                return { tree, result: { ok: true } };
            }
            id(input.sliceId);
            const slice = own(tree.slices, input.sliceId) ?? fail('slice missing');
            if (action === 'handoff') {
                handoff(tree, slice);
            } else if (action === 'signoff') {
                signoff(slice);
            } else if (action === 'reserve' || action === 'blind') {
                return reserve(tree, slice, action);
            } else if (action === 'record-dispatch') {
                recordDispatch(tree, slice);
            } else if (action === 'complete') {
                complete(tree, slice);
            } else if (action === 'attach-pr') {
                attachPr(tree, slice);
            } else if (action === 'prioritize') {
                prioritize(tree, slice);
            } else {
                fail('unknown action');
            }
            return { tree, result: { ok: true } };
        });
        console.log(JSON.stringify(result));
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}

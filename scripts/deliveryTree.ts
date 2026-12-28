import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    existsSync,
    fsyncSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { canonical, contains, statOf } from './deliveryTreePaths.ts';
import { assertPublicationSafeEvidence } from './evidenceSafety.ts';

export type ExactRange = { baseSha: string; headSha: string; digest: string };
export type Slice = {
    id: string;
    worker: string;
    coder: string;
    lead?: string;
    lane: string;
    branch: string;
    priority?: string;
    budget?: string;
    dependencies: string[];
    state: 'active' | 'complete';
    pr?: number;
    signoff?: ExactRange & { worker: string; evidence: string };
    completion?: { decision: string; evidence: string };
};
export type Handoff = {
    version: 1;
    id: string;
    projectId: string;
    sliceId: string;
    from: string;
    to: string;
    request: string;
    decisions: string;
    evidence: string;
    risks: string;
    files?: string;
    symbols?: string;
    patterns?: string;
    invariants?: string;
    validation?: string;
};
export type Dispatch = {
    id: string;
    sliceId: string;
    owner: string;
    kind: 'reserve' | 'blind';
    status: 'pending' | 'session' | 'handoff-only';
    retired?: true;
    handoffId?: string;
    coder?: string;
    baseSha?: string;
    headSha?: string;
    digest?: string;
    stance?: string;
    bundle?: string;
    session?: { id: string; headSha?: string };
    model?: string;
};
export type Tree = {
    version: 1;
    revision: number;
    projectId: string;
    manager: string | null;
    slices: Record<string, Slice>;
    handoffs: Handoff[];
    dispatches: Record<string, Dispatch>;
};
type Result = Record<string, unknown>;

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function strings(value: Record<string, unknown>, names: string[]): boolean {
    return names.every((name) => Object.hasOwn(value, name) && typeof value[name] === 'string' && value[name] !== '');
}
function optionalStrings(value: Record<string, unknown>, names: string[]): boolean {
    return names.every(
        (name) => !Object.hasOwn(value, name) || (typeof value[name] === 'string' && value[name] !== '')
    );
}
export function distinctRoleIdentities(identities: readonly unknown[]): boolean {
    const present = identities.filter(
        (identity): identity is string => typeof identity === 'string' && identity !== ''
    );
    return new Set(present).size === present.length;
}
function range(value: unknown): value is ExactRange {
    return record(value) && strings(value, ['baseSha', 'headSha', 'digest']);
}
function slice(value: unknown): value is Slice {
    return (
        record(value) &&
        strings(value, ['id', 'worker', 'coder', 'lane', 'branch']) &&
        optionalStrings(value, ['lead', 'priority', 'budget']) &&
        Array.isArray(value.dependencies) &&
        value.dependencies.every((item: unknown) => typeof item === 'string') &&
        (value.state === 'active' || value.state === 'complete') &&
        (value.pr === undefined || (typeof value.pr === 'number' && Number.isSafeInteger(value.pr) && value.pr > 0)) &&
        (value.signoff === undefined ||
            (record(value.signoff) && range(value.signoff) && strings(value.signoff, ['worker', 'evidence']))) &&
        (value.completion === undefined ||
            (record(value.completion) && strings(value.completion, ['decision', 'evidence'])))
    );
}
function handoff(value: unknown): value is Handoff {
    return (
        record(value) &&
        value.version === 1 &&
        strings(value, ['id', 'projectId', 'sliceId', 'from', 'to', 'request', 'decisions', 'evidence', 'risks']) &&
        optionalStrings(value, ['files', 'symbols', 'patterns', 'invariants', 'validation'])
    );
}
function dispatch(value: unknown): value is Dispatch {
    return (
        record(value) &&
        strings(value, ['id', 'sliceId', 'owner']) &&
        (value.kind === 'reserve' || value.kind === 'blind') &&
        (value.status === 'pending' || value.status === 'session' || value.status === 'handoff-only') &&
        (value.retired === undefined || value.retired === true) &&
        optionalStrings(value, ['handoffId', 'coder', 'baseSha', 'headSha', 'digest', 'stance', 'bundle', 'model']) &&
        (value.session === undefined ||
            (record(value.session) && strings(value.session, ['id']) && optionalStrings(value.session, ['headSha'])))
    );
}
const prototypeDependencyKeys = new Set(['__proto__', 'constructor', 'prototype']);
function validDependencyGraph(slices: Record<string, unknown>): boolean {
    const status = new Map<string, 'visiting' | 'done'>();
    const visit = (id: string): boolean => {
        const current = status.get(id);
        if (current === 'visiting') {
            return false;
        }
        if (current === 'done') {
            return true;
        }
        const item = slices[id];
        if (item === undefined || !slice(item)) {
            return false;
        }
        status.set(id, 'visiting');
        for (const dependency of item.dependencies) {
            if (
                dependency === id ||
                prototypeDependencyKeys.has(dependency) ||
                !Object.hasOwn(slices, dependency) ||
                !visit(dependency)
            ) {
                return false;
            }
        }
        status.set(id, 'done');
        return true;
    };
    return Object.keys(slices).every((id) => visit(id));
}
function isTree(value: unknown): value is Tree {
    if (!record(value)) {
        return false;
    }
    const { version, revision, manager, slices, handoffs, dispatches } = value;
    return (
        version === 1 &&
        typeof revision === 'number' &&
        Number.isSafeInteger(revision) &&
        revision >= 0 &&
        strings(value, ['projectId']) &&
        (typeof manager === 'string' || manager === null) &&
        record(slices) &&
        Object.entries(slices).every(
            ([key, item]) =>
                slice(item) && item.id === key && distinctRoleIdentities([manager, item.lead, item.worker, item.coder])
        ) &&
        validDependencyGraph(slices) &&
        Array.isArray(handoffs) &&
        handoffs.every(handoff) &&
        record(dispatches) &&
        Object.entries(dispatches).every(([key, item]) => dispatch(item) && item.id === key)
    );
}

function validate(value: unknown): void {
    if (typeof value === 'string') {
        assertPublicationSafeEvidence('delivery tree', [value]);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            validate(item);
        }
        return;
    }
    if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            validate(key);
            validate(item);
        }
    }
}

function file(store: string, revision: number): string {
    return join(store, `${String(revision).padStart(12, '0')}.json`);
}
export type AliasProbe = (anchor: string, worktreeParts: readonly string[], storeParts: readonly string[]) => boolean;
function existingAncestor(
    path: string,
    identityOf: (path: string) => string | undefined
): { path: string; identity: string; parts: string[] } | undefined {
    let current = path;
    const parts: string[] = [];
    for (;;) {
        const identity = identityOf(current);
        if (identity !== undefined) {
            return { path: current, identity, parts };
        }
        const parent = dirname(current);
        if (parent === current) {
            return undefined;
        }
        parts.unshift(basename(current));
        current = parent;
    }
}
function relativePartsToIdentity(
    path: string,
    identity: string,
    identityOf: (path: string) => string | undefined
): string[] | undefined {
    let current = path;
    const parts: string[] = [];
    for (;;) {
        if (identityOf(current) === identity) {
            return parts;
        }
        const parent = dirname(current);
        if (parent === current) {
            return undefined;
        }
        parts.unshift(basename(current));
        current = parent;
    }
}
function identityFromStat(path: string): string | undefined {
    try {
        const info = statSync(path);
        return `${String(info.dev)}:${String(info.ino)}`;
    } catch (error: unknown) {
        if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    }
}
// The volume's alias rules are the oracle: materialize the missing worktree's
// shape under a random directory at its existing ancestor, then check whether
// the store's prefix resolves to the same directory.
function probeFilesystemAlias(
    anchor: string,
    worktreeParts: readonly string[],
    storeParts: readonly string[]
): boolean {
    if (storeParts.length < worktreeParts.length) {
        return false;
    }
    const probe = mkdtempSync(join(anchor, '.sourdaw-delivery-alias-'));
    try {
        const worktreeProbe = join(probe, ...worktreeParts);
        mkdirSync(worktreeProbe, { recursive: true, mode: 0o700 });
        const worktreeIdentity = identityFromStat(worktreeProbe);
        if (worktreeIdentity === undefined) {
            return true;
        }
        const storeProbe = join(probe, ...storeParts.slice(0, worktreeParts.length));
        return identityFromStat(storeProbe) === worktreeIdentity;
    } finally {
        rmSync(probe, { recursive: true, force: true });
    }
}
export function pathWithinWorktree(
    store: string,
    worktree: string,
    identityOf: (path: string) => string | undefined,
    aliasProbe: AliasProbe = probeFilesystemAlias,
    aliasProbeAnchorAllowed?: (anchor: string) => boolean
): boolean {
    const resolvedStore = resolve(store);
    const resolvedWorktree = resolve(worktree);
    const root = identityOf(resolvedWorktree);
    if (root === undefined) {
        try {
            const anchor = existingAncestor(resolvedWorktree, identityOf);
            if (anchor === undefined) {
                return true;
            }
            const storeParts = relativePartsToIdentity(resolvedStore, anchor.identity, identityOf);
            if (storeParts === undefined) {
                return false;
            }
            if (aliasProbeAnchorAllowed !== undefined && !aliasProbeAnchorAllowed(anchor.path)) {
                // An unverified anchor could sit inside another live worktree, so refuse instead of probing.
                return true;
            }
            return aliasProbe(anchor.path, anchor.parts, storeParts);
        } catch {
            // A failed alias probe cannot establish that the store is outside the missing worktree.
            return true;
        }
    }
    let current = resolvedStore;
    for (;;) {
        if (identityOf(current) === root) {
            return true;
        }
        const parent = dirname(current);
        if (parent === current) {
            return false;
        }
        current = parent;
    }
}
export function storeOnRepositoryVolume(
    store: string,
    primary: string,
    deviceOf: (path: string) => number | undefined
): boolean {
    let ancestor = store;
    for (;;) {
        const device = deviceOf(ancestor);
        if (device !== undefined) {
            const primaryDevice = deviceOf(primary);
            return primaryDevice !== undefined && device === primaryDevice;
        }
        const parent = dirname(ancestor);
        if (parent === ancestor) {
            return false;
        }
        ancestor = parent;
    }
}
export function storeWithinAnyRegisteredWorktree(
    store: string,
    worktrees: readonly string[],
    primary: string,
    identityOf: (path: string) => string | undefined,
    deviceOf: (path: string) => number | undefined
): boolean {
    const resolvedStore = canonical(store);
    const resolvedWorktrees = worktrees.map((worktree) => canonical(worktree));
    const liveWorktreeIdentities = new Set<string>();
    for (const worktree of resolvedWorktrees) {
        const worktreeIdentity = identityOf(worktree);
        if (worktreeIdentity !== undefined) {
            liveWorktreeIdentities.add(worktreeIdentity);
        }
    }
    const primaryDevice = deviceOf(primary);
    const aliasProbeAnchorAllowed = (anchor: string): boolean => {
        if (primaryDevice === undefined) {
            return false;
        }
        const safeAnchor = canonical(anchor);
        const anchorStat = statOf(safeAnchor);
        if (anchorStat === undefined || !anchorStat.isDirectory() || anchorStat.dev !== primaryDevice) {
            return false;
        }
        let current = safeAnchor;
        for (;;) {
            const currentIdentity = identityOf(current);
            if (currentIdentity !== undefined && liveWorktreeIdentities.has(currentIdentity)) {
                return false;
            }
            const parent = dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
        return resolvedWorktrees.every((worktree) => !contains(worktree, safeAnchor));
    };
    return resolvedWorktrees.some((worktree) =>
        pathWithinWorktree(resolvedStore, worktree, identityOf, undefined, aliasProbeAnchorAllowed)
    );
}
export function load(store: string): Tree | undefined {
    if (!existsSync(store)) {
        return undefined;
    }
    const files = readdirSync(store)
        .filter((f) => /^\d{12}\.json$/u.test(f))
        .sort();
    if (files.length === 0) {
        return undefined;
    }
    const tree: unknown = JSON.parse(readFileSync(join(store, files.at(-1)!), 'utf8'));
    if (!isTree(tree) || tree.revision !== Number(files.at(-1)!.slice(0, 12))) {
        throw new Error('invalid tree version or revision');
    }
    validate(tree);
    return tree;
}
export function update(
    store: string,
    fn: (old: Tree | undefined) => { tree: Tree; result: Result; changed?: boolean }
): Result {
    for (;;) {
        const old = load(store);
        const { tree, result, changed = true } = fn(old ? structuredClone(old) : undefined);
        if (!changed) {
            return result;
        }
        tree.revision = (old?.revision ?? -1) + 1;
        validate(tree);
        mkdirSync(store, { recursive: true, mode: 0o700 });
        const temp = join(store, `.pending-${randomUUID()}`);
        const fd = openSync(temp, 'wx', 0o600);
        try {
            writeFileSync(fd, JSON.stringify(tree));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        try {
            linkSync(temp, file(store, tree.revision));
            return result;
        } catch (error: unknown) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') {
                throw error;
            }
        } finally {
            unlinkSync(temp);
        }
    }
}
export function required(input: Record<string, unknown>, ...names: string[]): void {
    for (const name of names) {
        if (typeof input[name] !== 'string' || !input[name]) {
            throw new Error(`missing ${name}`);
        }
    }
}
export function create(projectId: string, manager: string | null): Tree {
    return { version: 1, revision: -1, projectId, manager, slices: {}, handoffs: [], dispatches: {} };
}

export function retirePriorBlindTickets(tree: Tree, slice: Slice, range: ExactRange): void {
    for (const dispatch of Object.values(tree.dispatches)) {
        if (dispatch.sliceId !== slice.id || dispatch.kind !== 'blind') {
            continue;
        }
        if (
            dispatch.baseSha !== range.baseSha ||
            dispatch.headSha !== range.headSha ||
            dispatch.digest !== range.digest
        ) {
            dispatch.retired = true;
        }
    }
}

export function replacePendingBlindBundle(dispatch: Dispatch, verifiedBundle: string | undefined): boolean {
    if (
        dispatch.kind !== 'blind' ||
        dispatch.status !== 'pending' ||
        dispatch.retired === true ||
        verifiedBundle === undefined ||
        dispatch.bundle === verifiedBundle
    ) {
        return false;
    }
    dispatch.bundle = verifiedBundle;
    return true;
}

export function nextBlindTicketId(tree: Tree, natural: unknown[]): { id: string; existing: Dispatch | undefined } {
    const base = createHash('sha256').update(JSON.stringify(natural)).digest('hex');
    const existing = tree.dispatches[base];
    if (existing?.retired !== true) {
        return { id: base, existing };
    }
    for (let generation = 1; ; generation += 1) {
        const id = createHash('sha256')
            .update(JSON.stringify([...natural, generation]))
            .digest('hex');
        const generated = tree.dispatches[id];
        if (generated?.retired !== true) {
            return { id, existing: generated };
        }
    }
}

export function parseInput(text: string) {
    const value: unknown = text ? JSON.parse(text) : {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('input must be an object');
    }
    const field = (name: string): string => {
        if (!Object.hasOwn(value, name)) {
            return '';
        }
        const item: unknown = Reflect.get(value, name);
        if (typeof item !== 'string' || !item) {
            throw new Error(`invalid ${name}`);
        }
        return item;
    };
    const dependencies: unknown = Reflect.get(value, 'dependencies');
    if (
        dependencies !== undefined &&
        (!Array.isArray(dependencies) || !dependencies.every((item: unknown) => typeof item === 'string'))
    ) {
        throw new Error('invalid dependencies');
    }
    const pr: unknown = Reflect.get(value, 'pr');
    if (pr !== undefined && (typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr <= 0)) {
        throw new Error('invalid pr');
    }
    const reviewedFullDiff: unknown = Reflect.get(value, 'reviewedFullDiff');
    if (reviewedFullDiff !== undefined && typeof reviewedFullDiff !== 'boolean') {
        throw new Error('invalid reviewedFullDiff');
    }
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

export function assertStandaloneAssignment(input: Pick<Slice, 'lane' | 'branch' | 'coder'>, slice: Slice): void {
    if (input.lane && input.lane !== slice.lane) {
        throw new Error('standalone lane conflicts with existing slice');
    }
    if (input.branch && input.branch !== slice.branch) {
        throw new Error('standalone branch conflicts with existing slice');
    }
    if (input.coder && input.coder !== slice.coder) {
        throw new Error('standalone coder conflicts with existing slice');
    }
}

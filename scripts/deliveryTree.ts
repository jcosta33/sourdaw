import {
    closeSync,
    existsSync,
    fsyncSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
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
    handoffId?: string;
    coder?: string;
    baseSha?: string;
    headSha?: string;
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
        optionalStrings(value, ['handoffId', 'coder', 'baseSha', 'headSha', 'stance', 'bundle', 'model']) &&
        (value.session === undefined ||
            (record(value.session) && strings(value.session, ['id']) && optionalStrings(value.session, ['headSha'])))
    );
}
function isTree(value: unknown): value is Tree {
    return (
        record(value) &&
        value.version === 1 &&
        typeof value.revision === 'number' &&
        Number.isSafeInteger(value.revision) &&
        value.revision >= 0 &&
        strings(value, ['projectId']) &&
        (typeof value.manager === 'string' || value.manager === null) &&
        record(value.slices) &&
        Object.entries(value.slices).every(([key, item]) => slice(item) && item.id === key) &&
        Array.isArray(value.handoffs) &&
        value.handoffs.every(handoff) &&
        record(value.dispatches) &&
        Object.entries(value.dispatches).every(([key, item]) => dispatch(item) && item.id === key)
    );
}

function validate(value: unknown): void {
    if (typeof value === 'string') assertPublicationSafeEvidence('delivery tree', [value]);
    else if (Array.isArray(value)) value.forEach(validate);
    else if (value && typeof value === 'object')
        Object.entries(value).forEach(([k, v]) => {
            validate(k);
            validate(v);
        });
}
function file(store: string, revision: number): string {
    return join(store, `${String(revision).padStart(12, '0')}.json`);
}
export function load(store: string): Tree | undefined {
    if (!existsSync(store)) return undefined;
    const files = readdirSync(store)
        .filter((f) => /^\d{12}\.json$/u.test(f))
        .sort();
    if (!files.length) return undefined;
    const tree: unknown = JSON.parse(readFileSync(join(store, files.at(-1)!), 'utf8'));
    if (!isTree(tree) || tree.revision !== Number(files.at(-1)!.slice(0, 12)))
        throw new Error('invalid tree version or revision');
    return tree;
}
export function update(
    store: string,
    fn: (old: Tree | undefined) => { tree: Tree; result: Result; changed?: boolean }
): Result {
    mkdirSync(store, { recursive: true, mode: 0o700 });
    for (;;) {
        const old = load(store);
        const { tree, result, changed = true } = fn(old ? structuredClone(old) : undefined);
        if (!changed) return result;
        tree.revision = (old?.revision ?? -1) + 1;
        validate(tree);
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
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
        } finally {
            unlinkSync(temp);
        }
    }
}
export function required(input: Record<string, unknown>, ...names: string[]): void {
    for (const name of names) if (typeof input[name] !== 'string' || !input[name]) throw new Error(`missing ${name}`);
}
export function create(projectId: string, manager: string | null): Tree {
    return { version: 1, revision: -1, projectId, manager, slices: {}, handoffs: [], dispatches: {} };
}

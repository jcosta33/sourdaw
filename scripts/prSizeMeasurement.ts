import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { githubAuthorizationGitEnv } from './githubAppIdentity.ts';
import { parseJsonWithoutDuplicateMembers } from './uniqueKeyJson.ts';
import { wasmArtifacts } from './wasm-artifacts.ts';

type Category = 'production' | 'test' | 'docs' | 'other';
type TreeEntry = Readonly<{
    path: string;
    mode: string;
    oid: string;
    category: Category;
    source: boolean;
    generated?: Readonly<{ sha256: string }>;
}>;
type Change = {
    path: string;
    category: Category;
    added: number | null;
    deleted: number | null;
    old?: TreeEntry;
    next?: TreeEntry;
};
type Totals = { files: number; added: number; deleted: number; binary: number; zeroLine: number };
type Git = (args: string[]) => Buffer;

export const SIZE_POLICY = Object.freeze({
    target: 600,
    warnLines: 1000,
    strongWarningLines: 1600,
    warnFiles: 30,
    strongWarningFiles: 50,
});

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const sourceExtension = /\.(?:[cm]?[jt]sx?|rs|css|scss|sass|less|html?|sh|bash|zsh)$/iu;
const regularMode = /^100(?:644|755)$/u;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const pathUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function classifySizePath(path: string): Category {
    return classifyPath(path, true);
}

function classifyPath(path: string, regular: boolean): Category {
    const source = sourceExtension.test(path);
    if (/\.(?:md|mdx|rst)$/iu.test(path) || ((!source || !regular) && /(^|\/)(?:docs|\.agents)(?:\/|$)/u.test(path))) {
        return 'docs';
    }
    if (
        /(^|\/)(?:__tests__|tests?|e2e|fixtures|mocks)(?:\/|$)/iu.test(path) ||
        /\.(?:spec|test)\.[^/]+$/iu.test(path)
    ) {
        return 'test';
    }
    if (source) {
        return 'production';
    }
    return 'other';
}

function reader(cwd: string, gitPath: string): Git {
    const env = githubAuthorizationGitEnv();
    return (args) =>
        execFileSync(
            gitPath,
            [
                '-c',
                'core.attributesFile=/dev/null',
                '-c',
                'core.fsmonitor=false',
                '-c',
                'core.hooksPath=/dev/null',
                ...args,
            ],
            {
                cwd,
                env: {
                    ...env,
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_ATTR_NOSYSTEM: '1',
                    GIT_NO_REPLACE_OBJECTS: '1',
                    GIT_NO_LAZY_FETCH: '1',
                    GIT_TERMINAL_PROMPT: '0',
                },
                maxBuffer: 128 * 1024 * 1024,
            }
        );
}

function fields(data: Buffer, decoder = utf8): string[] {
    if (data.length === 0) {
        return [];
    }
    if (data[data.length - 1] !== 0) {
        throw new Error('missing NUL terminator in Git evidence');
    }
    return decoder.decode(data.subarray(0, -1)).split('\0');
}

function line(data: Buffer): string {
    const value = utf8.decode(data);
    if (!value.endsWith('\n') || value.slice(0, -1).includes('\n')) {
        throw new Error('invalid Git scalar evidence');
    }
    return value.slice(0, -1);
}

function pin(value: string, git: Git): string {
    if (!objectId.test(value) || line(git(['rev-parse', '--verify', `${value}^{commit}`])) !== value) {
        throw new Error('expected an exactly resolved full lowercase commit ID');
    }
    return value;
}

function assertNativeEvidence(git: Git): void {
    for (const flag of ['--git-common-dir', '--absolute-git-dir']) {
        const directory = line(git(['rev-parse', '--path-format=absolute', flag]));
        for (const name of ['attributes', 'grafts']) {
            const metadata = lstatSync(join(directory, 'info', name), { throwIfNoEntry: false });
            if (metadata === undefined) {
                continue;
            }
            if (name === 'attributes' && metadata.isFile() && metadata.size === 0) {
                accessSync(join(directory, 'info', name), constants.R_OK);
                continue;
            }
            throw new Error(`unsupported native info/${name} overlay`);
        }
    }
    for (const entry of fields(git(['config', '--includes', '--null', '--list']))) {
        const name = entry.split('\n', 1)[0];
        const value = entry.slice(entry.indexOf('\n') + 1);
        if (
            name &&
            (/^(?:diff\..*\.(?:binary|command|textconv)|core\.bigfilethreshold)$/iu.test(name) ||
                (/^core\.attributesfile$/iu.test(name) && value !== '/dev/null'))
        ) {
            throw new Error(`unsupported Git evidence configuration: ${name}`);
        }
    }
}

function tree(id: string, git: Git): { id: string; commit?: string; tree: string; entries: TreeEntry[] } {
    if (!objectId.test(id)) {
        throw new Error('expected a full lowercase commit or tree ID');
    }
    const kind = line(git(['cat-file', '-t', id]));
    if (kind !== 'commit' && kind !== 'tree') {
        throw new Error('expected a commit or tree object');
    }
    const treeId = line(git(['rev-parse', '--verify', `${id}^{tree}`]));
    if (!objectId.test(treeId)) {
        throw new Error('invalid resolved tree ID');
    }
    const entries: TreeEntry[] = [];
    const seen = new Set<string>();
    for (const item of fields(git(['ls-tree', '-r', '-z', '--full-tree', treeId]), pathUtf8)) {
        const tab = item.indexOf('\t');
        const header = item
            .slice(0, tab)
            .match(/^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64})$/u);
        const path = item.slice(tab + 1);
        if (tab < 0 || !header || !path || seen.has(path) || (header[1] === '160000') !== (header[2] === 'commit')) {
            throw new Error('invalid tree evidence');
        }
        const mode = header[1]!;
        const category = classifyPath(path, regularMode.test(mode));
        entries.push({
            path,
            mode,
            oid: header[3]!,
            category,
            source:
                regularMode.test(mode) &&
                (category === 'production' || category === 'test') &&
                sourceExtension.test(path),
        });
        seen.add(path);
    }
    const census = fields(git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', treeId]), pathUtf8);
    if (census.length !== entries.length || census.some((path, index) => path !== entries[index]?.path)) {
        throw new Error('incomplete tree path census');
    }
    return { id, commit: kind === 'commit' ? id : undefined, tree: treeId, entries };
}

function record(value: unknown, label: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`invalid ${label}`);
    }
    return Object.fromEntries(Object.entries(value));
}

function baselineGenerated(entries: readonly TreeEntry[], git: Git): Map<string, string> {
    const before = new Map(entries.map((entry) => [entry.path, entry]));
    const manifest = before.get('public/wasm/manifest.json');
    if (!manifest) {
        return new Map();
    }
    if (!regularMode.test(manifest.mode)) {
        throw new Error('invalid baseline wasm manifest mode');
    }
    const source = utf8.decode(git(['cat-file', 'blob', manifest.oid]));
    let parsed: unknown;
    try {
        parsed = parseJsonWithoutDuplicateMembers(source);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`baseline wasm manifest: invalid JSON: ${message}`, { cause: error });
    }
    const value = record(parsed, 'baseline wasm manifest');
    const packages = record(value.packages, 'baseline wasm packages');
    const canonical = new Set(wasmArtifacts.packages.flatMap((pkg) => pkg.artifacts));
    const result = new Map<string, string>();
    for (const pkg of Object.values(packages)) {
        for (const [path, digest] of Object.entries(
            record(record(pkg, 'baseline wasm package').artifacts, 'baseline wasm artifacts')
        )) {
            if (!canonical.has(path)) {
                continue;
            }
            if (result.has(path) || typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(digest)) {
                throw new Error('ambiguous baseline wasm digest');
            }
            const entry = before.get(path);
            if (!entry || !regularMode.test(entry.mode)) {
                throw new Error('baseline wasm artifact missing');
            }
            const actual = `sha256:${createHash('sha256')
                .update(git(['cat-file', 'blob', entry.oid]))
                .digest('hex')}`;
            if (actual !== digest) {
                throw new Error('baseline wasm digest mismatch');
            }
            result.set(path, digest);
        }
    }
    return result;
}

// Callers verify baseline authority. measure uses its merge base for comparison,
// trusted attributes and generated proof.
export function readSizeTrees(
    trustedBaseId: string,
    candidateId: string,
    cwd = process.cwd(),
    gitPath = 'git'
) {
    const git = reader(cwd, gitPath);
    assertNativeEvidence(git);
    const base = tree(trustedBaseId, git);
    const candidate = tree(candidateId, git);
    const generated = baselineGenerated(base.entries, git);
    const before = new Map(base.entries.map((entry) => [entry.path, entry]));
    const annotate = (entry: TreeEntry): TreeEntry => {
        const original = before.get(entry.path);
        const digest = generated.get(entry.path);
        if (digest && original?.mode === entry.mode && original.oid === entry.oid) {
            return Object.freeze({ ...entry, generated: Object.freeze({ sha256: digest }) });
        }
        return Object.freeze(entry);
    };
    return Object.freeze({
        base: Object.freeze({ ...base, entries: Object.freeze(base.entries.map(annotate)) }),
        candidate: Object.freeze({ ...candidate, entries: Object.freeze(candidate.entries.map(annotate)) }),
    });
}

function changes(
    base: string,
    head: string,
    before: readonly TreeEntry[],
    after: readonly TreeEntry[],
    git: Git
): Change[] {
    const oldEntries = new Map(before.map((entry) => [entry.path, entry]));
    const nextEntries = new Map(after.map((entry) => [entry.path, entry]));
    const expected = new Set(
        [...oldEntries.keys(), ...nextEntries.keys()].filter((path) => {
            const old = oldEntries.get(path);
            const next = nextEntries.get(path);
            return old?.oid !== next?.oid || old?.mode !== next?.mode;
        })
    );
    const result: Change[] = [];
    for (const item of fields(
        git([
            `--attr-source=${base}`,
            'diff',
            '--numstat',
            '-z',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--diff-algorithm=myers',
            '--no-indent-heuristic',
            '--ignore-submodules=none',
            '--submodule=short',
            base,
            head,
            '--',
        ]),
        pathUtf8
    )) {
        const match = item.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/u);
        if (!match || (match[1] === '-') !== (match[2] === '-') || !expected.delete(match[3]!)) {
            throw new Error('invalid numstat evidence');
        }
        const path = match[3]!;
        const added = match[1] === '-' ? null : Number(match[1]);
        const deleted = match[2] === '-' ? null : Number(match[2]);
        if ((added !== null && !Number.isSafeInteger(added)) || (deleted !== null && !Number.isSafeInteger(deleted))) {
            throw new Error('invalid line count');
        }
        const old = oldEntries.get(path);
        const next = nextEntries.get(path);
        let category = next?.category ?? old?.category;
        if (old?.source) {
            category = old.category;
        }
        if (category === undefined) {
            throw new Error('diff path absent from endpoint categories');
        }
        result.push({
            path,
            category,
            added,
            deleted,
            old,
            next,
        });
    }
    if (expected.size > 0) {
        throw new Error('incomplete numstat path census');
    }
    return result;
}

function counts(entries: readonly TreeEntry[]): Map<string, number> {
    const result = new Map<string, number>();
    for (const entry of entries) {
        result.set(entry.oid, (result.get(entry.oid) ?? 0) + 1);
    }
    return result;
}

function moves(rows: Change[], before: readonly TreeEntry[], after: readonly TreeEntry[]): Set<string> {
    const oldCounts = counts(before);
    const newCounts = counts(after);
    const additions = new Map<string, Change>();
    for (const row of rows) {
        if (!row.old && row.next && regularMode.test(row.next.mode)) {
            additions.set(row.next.oid, row);
        }
    }
    const excluded = new Set<string>();
    for (const row of rows) {
        if (!row.old || row.next || !regularMode.test(row.old.mode)) {
            continue;
        }
        const replacement = additions.get(row.old.oid);
        if (
            replacement?.next?.mode === row.old.mode &&
            oldCounts.get(row.old.oid) === 1 &&
            newCounts.get(row.old.oid) === 1 &&
            row.category === replacement.category
        ) {
            excluded.add(row.path);
            excluded.add(replacement.path);
        }
    }
    return excluded;
}

function totals(rows: Change[]): Totals {
    const sum = { files: 0, added: 0, deleted: 0, binary: 0, zeroLine: 0 };
    for (const row of rows) {
        sum.files += 1;
        sum.added += row.added ?? 0;
        sum.deleted += row.deleted ?? 0;
        sum.binary += Number(row.added === null);
        sum.zeroLine += Number(row.added === 0 && row.deleted === 0);
    }
    if (!Number.isSafeInteger(sum.added + sum.deleted)) {
        throw new TypeError('unsafe total line count');
    }
    return sum;
}

function categoryTotals(rows: Change[]): Record<Category, Totals> {
    return {
        production: totals(rows.filter((row) => row.category === 'production')),
        test: totals(rows.filter((row) => row.category === 'test')),
        docs: totals(rows.filter((row) => row.category === 'docs')),
        other: totals(rows.filter((row) => row.category === 'other')),
    };
}

// Ordinary lanes supply the trusted main commit and published head; only their
// unique merge base authorizes attributes, generated proof and authored totals.
export function measure(baseArg: string, headArg: string, cwd = process.cwd(), gitPath = 'git') {
    const git = reader(cwd, gitPath);
    assertNativeEvidence(git);
    if (line(git(['rev-parse', '--is-shallow-repository'])) !== 'false') {
        throw new Error('shallow ancestry cannot establish the authored diff');
    }
    const base = pin(baseArg, git);
    const head = pin(headArg, git);
    const bases = utf8.decode(git(['merge-base', '--all', base, head])).split('\n');
    if (bases.length !== 2 || bases[1] !== '' || !objectId.test(bases[0]!)) {
        throw new Error('expected exactly one merge base');
    }
    const mergeBase = bases[0]!;
    const trees = readSizeTrees(mergeBase, head, cwd, gitPath);
    const rows = changes(mergeBase, head, trees.base.entries, trees.candidate.entries, git);
    const moved = moves(rows, trees.base.entries, trees.candidate.entries);
    const generatedBaseline = rows
        .filter((row) => !moved.has(row.path) && row.old?.generated && (row.deleted === null || row.deleted > 0))
        .map((row) => ({ path: row.path, deleted: row.deleted, sha256: row.old!.generated!.sha256 }));
    const effectiveRows = rows
        .filter((row) => !moved.has(row.path) && !(row.old?.generated && !row.next))
        .map((row) => ({
            ...row,
            deleted: row.old?.generated && row.deleted !== null ? 0 : row.deleted,
        }));
    const measuredCategories = categoryTotals(effectiveRows);
    const production = measuredCategories.production;
    const lines = production.added + production.deleted;
    const complete = production.binary === 0;
    const threshold = (hit: boolean): boolean | null => {
        if (hit) {
            return true;
        }
        return complete ? false : null;
    };
    return {
        base,
        head,
        mergeBase,
        trees: { base: trees.base.tree, candidate: trees.candidate.tree },
        raw: totals(rows),
        rawCategories: categoryTotals(rows),
        effective: totals(effectiveRows),
        categories: measuredCategories,
        productionLines: { known: lines, complete },
        evidence: { moves: [...moved], generatedBaseline },
        rows,
        advisory: {
            overTarget: threshold(lines > SIZE_POLICY.target),
            warn: threshold(lines > SIZE_POLICY.warnLines || production.files >= SIZE_POLICY.warnFiles),
            strongWarning: threshold(
                lines > SIZE_POLICY.strongWarningLines || production.files >= SIZE_POLICY.strongWarningFiles
            ),
        },
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (process.argv.length !== 4) {
            throw new Error('usage: node scripts/prSizeMeasurement.ts <base-sha> <head-sha>');
        }
        console.log(JSON.stringify(measure(process.argv[2]!, process.argv[3]!), null, 2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}

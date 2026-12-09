import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { expect, it } from 'vitest';

import { parseQualityReport, readQualityBudget, reconcileQualityBudget } from '../lintQualityBudget';
import { buildQualityLintArgv } from '../runLint';

const root = resolve(import.meta.dirname, '../..');

const fixture = `export function sortLabels(labels: ('track' | 'clip')[] | ('open' | 'closed')[]) {
    labels.sort();
}

export function removeListeners(target: EventTarget, handler: EventListener, object: EventListenerObject) {
    const bound = handler.bind(target);
    target.addEventListener('click', bound);
    target.removeEventListener('click', bound);
    target.removeEventListener('click', object, { capture: true });
    target.removeEventListener('click', () => handler(new Event('click')));
    target.removeEventListener('click', handler.bind(target));
}
`;

function writeFixtureProject(directory: string, files: string[], source: string): string[] {
    writeFileSync(
        join(directory, 'tsconfig.json'),
        JSON.stringify({ extends: join(root, 'tsconfig.json'), files, include: [], exclude: [] })
    );
    return files.map((file) => {
        const path = join(directory, file);
        writeFileSync(path, source);
        return relative(root, path);
    });
}

it.each(['check', '--fix'])(
    'reports only invalid product listener removal without editing files in %s mode',
    (mode) => {
        const productDirectory = mkdtempSync(join(root, 'src/lint-product-guardrails-'));
        const scriptDirectory = mkdtempSync(join(root, 'scripts/lint-product-guardrails-'));
        try {
            const targets = [
                ...writeFixtureProject(productDirectory, ['product.ts', 'product.spec.ts'], fixture),
                ...writeFixtureProject(scriptDirectory, ['tooling.ts'], fixture),
            ];
            const argv = buildQualityLintArgv(targets).slice(2);
            if (mode === '--fix') {
                argv.push(mode);
            }
            const result = spawnSync(resolve(root, 'node_modules/.bin/oxlint'), argv, {
                cwd: root,
                encoding: 'utf8',
                timeout: 30_000,
            });
            expect(result.error).toBeUndefined();
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount).toBe(targets.length);
            const listener = 'unicorn/no-invalid-remove-event-listener';
            expect(
                report.diagnostics
                    .toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0))
                    .map(({ file, rule, line, column, severity }) => [file, rule, line, column, severity])
            ).toEqual([
                [targets[0], listener, 10, 12, 'error'],
                [targets[0], listener, 11, 12, 'error'],
            ]);
            expect(result.status, result.stdout + result.stderr).toBe(1);
            expect(reconcileQualityBudget(report, new Map(), targets, root).failed).toBe(true);
            expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual([
                fixture,
                fixture,
                fixture,
            ]);
        } finally {
            rmSync(productDirectory, { recursive: true, force: true });
            rmSync(scriptDirectory, { recursive: true, force: true });
        }
    },
    45_000
);

it('reports global primitive wrappers through the read-only product quality pass', () => {
    const source = `export function boxed() {
    return [new Boolean(false), new String('track'), new Number(0)];
}

export function conversions(value: string) {
    return [Boolean(value), String(value), Number(value), Object(false)];
}

export function localConstructor() {
    class Boolean {}
    return new Boolean();
}
`;
    const productDirectory = mkdtempSync(join(root, 'src/lint-product-guardrails-'));
    const scriptDirectory = mkdtempSync(join(root, 'scripts/lint-product-guardrails-'));
    try {
        const targets = [
            ...writeFixtureProject(productDirectory, ['product.ts', 'product.spec.ts'], source),
            ...writeFixtureProject(scriptDirectory, ['tooling.ts'], source),
        ];
        const result = spawnSync(resolve(root, 'node_modules/.bin/oxlint'), buildQualityLintArgv(targets).slice(2), {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
        });
        expect(result.error).toBeUndefined();
        const report = parseQualityReport(result.stdout, root);
        expect(report.fileCount).toBe(targets.length);
        expect(
            report.diagnostics
                .toSorted((a, b) => (a.column ?? 0) - (b.column ?? 0))
                .map(({ file, rule, line, column, severity }) => [file, rule, line, column, severity])
        ).toEqual([
            [targets[0], 'eslint/no-new-wrappers', 2, 13, 'error'],
            [targets[0], 'eslint/no-new-wrappers', 2, 33, 'error'],
            [targets[0], 'eslint/no-new-wrappers', 2, 54, 'error'],
        ]);
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(reconcileQualityBudget(report, new Map(), targets, root).failed).toBe(true);
        expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(targets.map(() => source));
    } finally {
        rmSync(productDirectory, { recursive: true, force: true });
        rmSync(scriptDirectory, { recursive: true, force: true });
    }
}, 45_000);

it('reports a lone if in an else block across handwritten product layers', () => {
    const source = `export function selectTrack(flags: { primary: boolean; fallback: boolean }, update: (id: string) => void) {
    if (flags.primary) {
        update('primary');
    } else {
        // Only use the fallback when it is ready.
        if (flags.fallback) update('fallback')
    }
    ['done'].forEach(update);
}

export function keepMeaningfulBranches(flags: { primary: boolean; fallback: boolean }, update: (id: string) => void) {
    if (flags.primary) {
        update('primary');
    } else if (flags.fallback) {
        update('fallback');
    }
    if (flags.primary) {
        if (flags.fallback) update('nested');
    } else {
        const id = 'secondary';
        if (flags.fallback) update(id);
    }
}

export function keepNestedIf(flags: { primary: boolean; fallback: boolean }, update: (id: string) => void) {
    if (flags.primary) {
        if (flags.fallback) update('nested');
    }
}

export function unavailable(): number | undefined {
    return;
}
`;
    const directories: string[] = [];
    try {
        const layers = [
            ['src/app', 'product.ts'],
            ['src/components', 'product.tsx'],
            ['src/helpers', 'product.ts'],
            ['src/infra', 'product.ts'],
            ['src/modules', 'product.ts'],
            ['src/routes', 'product.tsx'],
            ['src/utils', 'product.ts'],
        ] as const;
        const productTargets = layers.flatMap(([layer, file]) => {
            const directory = mkdtempSync(join(root, layer, 'lint-product-guardrails-'));
            directories.push(directory);
            return writeFixtureProject(directory, [file], source);
        });
        const testDirectory = mkdtempSync(join(root, 'src/modules/lint-product-guardrails-'));
        directories.push(testDirectory);
        const otherProductDirectory = mkdtempSync(join(root, 'src/lint-product-guardrails-'));
        directories.push(otherProductDirectory);
        const targets = [
            ...productTargets,
            ...writeFixtureProject(
                testDirectory,
                ['product.spec.ts', 'product.test.tsx', 'product.mock.ts', 'setupTests.ts'],
                source
            ),
            ...writeFixtureProject(otherProductDirectory, ['product.ts'], source),
        ];
        const result = spawnSync(resolve(root, 'node_modules/.bin/oxlint'), buildQualityLintArgv(targets).slice(2), {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
        });
        expect(result.error).toBeUndefined();
        const report = parseQualityReport(result.stdout, root);
        expect(report.fileCount).toBe(targets.length);
        const rule = 'eslint/no-lonely-if';
        expect(
            report.diagnostics
                .toSorted((a, b) => a.file.localeCompare(b.file))
                .map(({ file, rule, line, column, severity }) => [file, rule, line, column, severity])
        ).toEqual(productTargets.map((target) => [target, rule, 6, 9, 'error']));
        expect(result.status, result.stdout + result.stderr).toBe(1);
        const budget = readQualityBudget(root);
        expect([...budget.values()].some((rules) => rules.has(rule))).toBe(false);
        expect(reconcileQualityBudget(report, budget, targets, root).failed).toBe(true);
        expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(targets.map(() => source));
    } finally {
        for (const directory of directories) {
            rmSync(directory, { recursive: true, force: true });
        }
    }
}, 45_000);

it.each(['check', '--fix'])(
    'reports single-iteration product loops without rewriting them in %s mode',
    (mode) => {
        const source = `export function findTrack(tracks: string[], id: string) {
    for (let index = 0; index < tracks.length; index++) {
        if (tracks[index] === id) {
            return index;
        }
        return -1;
    }
    return -1;
}

export function retryOnce(attempt: () => void, pending: () => boolean) {
    while (pending()) {
        attempt();
        break;
    }
}

export function retry(attempt: () => boolean, pending: () => boolean) {
    while (pending()) {
        if (!attempt()) {
            continue;
        }
        break;
    }
}

export function firstTrack(tracks: Iterable<string>) {
    for (const track of tracks) {
        return track;
    }
    return undefined;
}

export function firstSetting(settings: Record<string, string>) {
    for (const key in settings) {
        return key;
    }
    return undefined;
}

export function finishGesture(record: () => boolean, commit: () => void) {
    do {
        if (!record()) {
            break;
        }
        commit();
        break;
    } while (true);
}
`;
        const productDirectory = mkdtempSync(join(root, 'src/lint-product-guardrails-'));
        const scriptDirectory = mkdtempSync(join(root, 'scripts/lint-product-guardrails-'));
        try {
            const targets = [
                ...writeFixtureProject(productDirectory, ['product.ts', 'product.tsx', 'product.spec.ts'], source),
                ...writeFixtureProject(scriptDirectory, ['tooling.ts'], source),
            ];
            const argv = buildQualityLintArgv(targets).slice(2);
            if (mode === '--fix') {
                argv.push(mode);
            }
            const result = spawnSync(resolve(root, 'node_modules/.bin/oxlint'), argv, {
                cwd: root,
                encoding: 'utf8',
                timeout: 30_000,
            });
            expect(result.error).toBeUndefined();
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount).toBe(targets.length);
            const rule = 'eslint/no-unreachable-loop';
            expect(
                report.diagnostics
                    .toSorted((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0))
                    .map(({ file, rule, line, column, severity }) => [file, rule, line, column, severity])
            ).toEqual(targets.slice(0, 2).flatMap((file) => [2, 12].map((line) => [file, rule, line, 5, 'error'])));
            expect(result.status, result.stdout + result.stderr).toBe(1);
            const budget = readQualityBudget(root);
            expect([...budget.values()].some((rules) => rules.has(rule))).toBe(false);
            expect(reconcileQualityBudget(report, budget, targets, root).failed).toBe(true);
            expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(
                targets.map(() => source)
            );
        } finally {
            rmSync(productDirectory, { recursive: true, force: true });
            rmSync(scriptDirectory, { recursive: true, force: true });
        }
    },
    45_000
);

it.each(['check', '--fix'])(
    'reports implicit comma sequences only in product code and leaves files unchanged in %s mode',
    (mode) => {
        const source = `export function prepareResult(prepare: () => void, result: string) {
    return prepare(), result;
}

export function finishGesture(record: () => void, commit: () => void) {
    record(), commit();
}

export function deliberateSequence(prepare: () => void, result: string) {
    return (prepare(), result);
}

export function collectPairs(collect: (pair: number[], bounds: { left: number; right: number }) => void) {
    let left: number;
    let right: number;
    for (left = 0, right = 4; left < right; left++, right--) {
        collect([left, right], { left, right });
    }
}
`;
        const productDirectory = mkdtempSync(join(root, 'src/lint-product-guardrails-'));
        const scriptDirectory = mkdtempSync(join(root, 'scripts/lint-product-guardrails-'));
        try {
            const targets = [
                ...writeFixtureProject(productDirectory, ['product.ts', 'product.tsx', 'product.spec.ts'], source),
                ...writeFixtureProject(scriptDirectory, ['tooling.ts'], source),
            ];
            const argv = buildQualityLintArgv(targets).slice(2);
            if (mode === '--fix') {
                argv.push(mode);
            }
            const result = spawnSync(resolve(root, 'node_modules/.bin/oxlint'), argv, {
                cwd: root,
                encoding: 'utf8',
                timeout: 30_000,
            });
            expect(result.error).toBeUndefined();
            const report = parseQualityReport(result.stdout, root);
            expect(report.fileCount).toBe(targets.length);
            const rule = 'eslint/no-sequences';
            expect(
                report.diagnostics
                    .toSorted((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0))
                    .map(({ file, rule, line, column, severity }) => [file, rule, line, column, severity])
            ).toEqual(
                targets.slice(0, 2).flatMap((file) => [
                    [file, rule, 2, 21, 'error'],
                    [file, rule, 6, 13, 'error'],
                ])
            );
            expect(result.status, result.stdout + result.stderr).toBe(1);
            const budget = readQualityBudget(root);
            expect([...budget.values()].some((rules) => rules.has(rule))).toBe(false);
            expect(reconcileQualityBudget(report, budget, targets, root).failed).toBe(true);
            expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(
                targets.map(() => source)
            );
        } finally {
            rmSync(productDirectory, { recursive: true, force: true });
            rmSync(scriptDirectory, { recursive: true, force: true });
        }
    },
    45_000
);

it('reports legacy own-property calls in product code and leaves the quality pass read-only', () => {
    const legacy = 'Object.prototype.hasOwnProperty.call(scales, key)';
    const modern = 'Object.hasOwn(scales, key)';
    const source = `const scales = { dorian: [0, 2, 3] };

export function isScale(key: string) {
    return ${legacy};
}

export function hasScale(key: string) {
    return ${modern};
}

export function hasLocalScale(Object: ObjectConstructor, key: string) {
    return ${legacy};
}
`;
    const productDirectory = mkdtempSync(join(root, 'src/lint-product-guardrails-'));
    const scriptDirectory = mkdtempSync(join(root, 'scripts/lint-product-guardrails-'));
    try {
        const targets = [
            ...writeFixtureProject(productDirectory, ['product.ts', 'product.tsx', 'product.spec.ts'], source),
            ...writeFixtureProject(scriptDirectory, ['tooling.ts'], source),
        ];
        const productTargets = targets.slice(0, 2);
        const oxlint = resolve(root, 'node_modules/.bin/oxlint');
        const result = spawnSync(oxlint, buildQualityLintArgv(targets).slice(2), {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(1);
        const report = parseQualityReport(result.stdout, root);
        const rule = 'eslint/prefer-object-has-own';
        expect(report.fileCount).toBe(targets.length);
        expect(
            report.diagnostics
                .toSorted((a, b) => a.file.localeCompare(b.file))
                .map(({ file, rule, line, severity }) => [file, rule, line, severity])
        ).toEqual(productTargets.map((target) => [target, rule, 4, 'error']));
        const budget = readQualityBudget(root);
        expect([...budget.values()].some((rules) => rules.has(rule))).toBe(false);
        expect(reconcileQualityBudget(report, budget, targets, root).failed).toBe(true);
        expect(targets.map((target) => readFileSync(resolve(root, target), 'utf8'))).toEqual(targets.map(() => source));

        const product = relative(root, join(productDirectory, 'product.ts'));
        const fix = spawnSync(oxlint, [...buildQualityLintArgv([product]).slice(2), '--fix'], {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
        });
        expect(fix.error).toBeUndefined();
        expect(fix.status, fix.stdout + fix.stderr).toBe(0);
        const fixed = readFileSync(resolve(root, product), 'utf8');
        expect(fixed).toBe(source.replace(legacy, modern));
        const cases = `\nconsole.log(JSON.stringify(['dorian', 'constructor', 'missing'].map(isScale)));`;
        for (const membership of [source, fixed]) {
            const runtime = spawnSync(
                process.execPath,
                ['--input-type=module-typescript', '--eval', membership + cases],
                {
                    encoding: 'utf8',
                    timeout: 5_000,
                }
            );
            expect(runtime.error).toBeUndefined();
            expect(runtime.status, runtime.stderr).toBe(0);
            expect(runtime.stdout.trim()).toBe('[true,false,false]');
        }
    } finally {
        rmSync(productDirectory, { recursive: true, force: true });
        rmSync(scriptDirectory, { recursive: true, force: true });
    }
}, 45_000);

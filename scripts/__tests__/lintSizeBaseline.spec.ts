/**
 * Guard: the size/nesting-ceiling burn-down baseline stays honest.
 *
 * The native plugin config downgrades `max-lines`, `max-lines-per-function`,
 * `max-depth`, and `complexity` from `error` to `warn` for exactly the listed
 * paths. That override only burns down if the list can only shrink: a path that
 * no longer exists (moved or deleted) must be removed by hand, and a duplicate
 * or an out-of-order entry would let a merge quietly re-add a path that already
 * left the list.
 *
 * The `warn` downgrade alone would let a listed file grow without bound, so
 * a ceilings file records one line ceiling per listed file: a
 * file over 600 lines is recorded at its line count plus 50 and a file within
 * 600 at 600; a file may not exceed its ceiling, and a ceiling more than 100
 * above the ceiling the file's current length earns is stale and must be
 * lowered to it. The ceilings file lists exactly the non-exempt baseline
 * paths, each written once, in sorted order, on a line whose key matches the
 * parsed key (the size-ceiling helper holds the rule). Generated files
 * named in its exemption list carry no ceiling; each must exist, name a real
 * generator, and say so in its header. Ceilings are never raised and no path is
 * added to the baseline: the shrink check compares the head
 * with its merge base on origin/main and refuses both.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    checkQualityBudgetShrinks,
    checkSizeBaselineShrinks as checkSizeBaselineShrinksWith,
    isEntryModule,
    runSizeBaselineCheck,
} from '../checkSizeBaselineShrinks';
import {
    countFileLines,
    describeSizeBaselineGrowth,
    describeSizeCeilingViolation,
    expectedSizeCeiling,
    findDishonestSizeExemptions,
    findRecordedSizeCeilingFindings,
    findSizeBaselineGrowth,
    findSizeCeilingViolations,
    GENERATED_SIZE_EXEMPTIONS,
    listUnreadableCeilingLines,
    listWrittenCeilingKeys,
    missingBaselinePaths,
    parseSizeBaselineFilesText,
    parseNativeSizeBaseline,
    readNativeSizeBaseline,
    readSizeCeilings,
    SIZE_CEILINGS_PATH,
    type SizeCeilingViolation,
} from '../lintSizeCeilings';
import { findRecordedRustSizeCeilingFindings, readRustSizeCeilings } from '../rustSizeCeilings';

const repoRoot = resolve(import.meta.dirname, '../..');
const sizeBaselineFiles = readNativeSizeBaseline(repoRoot);
// Measured 0.7 to 1.2 s per node subprocess case idle and 5.2 s under load; the child limit sits below the case's.
const CASE_TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 20_000;

// A synchronous spawn blocks the worker, so Vitest cannot interrupt it: bound the child below the case
// timeout so a hung command fails the case instead of blocking the run.
function runBoundedNode(
    args: string[],
    cwd: string,
    timeoutMs: number,
    env?: NodeJS.ProcessEnv
): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, args, {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        env: env === undefined ? process.env : { ...process.env, ...env },
    });
    const command = `node ${args.join(' ').slice(0, 80)}`;
    if (result.error) {
        throw new Error(`${command} did not finish within ${timeoutMs} ms: ${result.error.message}`);
    }
    if (result.signal) {
        throw new Error(`${command} was killed by ${result.signal}`);
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('bounded node child', () => {
    it('should fail with the timeout message when the child outlives its limit', () => {
        expect(() => runBoundedNode(['-e', 'setInterval(() => {}, 1000)'], repoRoot, 300)).toThrow(
            'did not finish within 300 ms'
        );
    });
});

describe('native size-ceiling baseline', () => {
    it('should list every path relative to the repo root, sorted and free of duplicates', () => {
        const sorted = [...sizeBaselineFiles].sort();
        expect(sizeBaselineFiles).toEqual(sorted);
        expect(new Set(sizeBaselineFiles).size).toBe(sizeBaselineFiles.length);
    });

    it('reports a missing listed path', () => {
        const root = mkdtempSync(join(tmpdir(), 'size-missing-'));
        try {
            writeFileSync(join(root, 'present.ts'), '');
            expect(missingBaselinePaths(root, ['missing.ts', 'present.ts'])).toEqual(['missing.ts']);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    // Stats every baselined file; measured 7.1 s under host load (timed out at 5 s), tens of ms when idle.
    it('should name only files that still exist on disk', { timeout: 30_000 }, () => {
        const missing = missingBaselinePaths(repoRoot, sizeBaselineFiles);
        expect(missing).toEqual([]);
    });
});

type CeilingCase = {
    name: string;
    lines: Record<string, number>;
    ceilings: Record<string, number>;
    exempt?: string[];
    expected: SizeCeilingViolation[];
};

const ceilingCases: CeilingCase[] = [
    {
        name: 'a file at its ceiling, headroom included',
        lines: { 'a.ts': 900 },
        ceilings: { 'a.ts': 950 },
        expected: [],
    },
    {
        name: 'a file one line over its ceiling',
        lines: { 'a.ts': 951 },
        ceilings: { 'a.ts': 950 },
        expected: [{ kind: 'over-ceiling', path: 'a.ts', lines: 951, ceiling: 950 }],
    },
    {
        name: 'a file below the headroom it was recorded with',
        lines: { 'a.ts': 900 },
        ceilings: { 'a.ts': 900 },
        expected: [],
    },
    { name: 'a file exactly at the floor ceiling', lines: { 'a.ts': 600 }, ceilings: { 'a.ts': 600 }, expected: [] },
    {
        name: 'a file within the floor at the floor ceiling',
        lines: { 'a.ts': 580 },
        ceilings: { 'a.ts': 600 },
        expected: [],
    },
    { name: 'a floor ceiling over a short file', lines: { 'a.ts': 40 }, ceilings: { 'a.ts': 600 }, expected: [] },
    {
        name: 'a file one line over the floor ceiling',
        lines: { 'a.ts': 601 },
        ceilings: { 'a.ts': 600 },
        expected: [{ kind: 'over-ceiling', path: 'a.ts', lines: 601, ceiling: 600 }],
    },
    {
        name: 'slack of exactly 100 above the ceiling a floor-length file earns',
        lines: { 'a.ts': 600 },
        ceilings: { 'a.ts': 700 },
        expected: [],
    },
    {
        name: 'slack of 101 above the ceiling a floor-length file earns',
        lines: { 'a.ts': 600 },
        ceilings: { 'a.ts': 701 },
        expected: [{ kind: 'stale-ceiling', path: 'a.ts', lines: 600, ceiling: 701 }],
    },
    {
        name: 'slack of exactly 100 above the ceiling a long file earns',
        lines: { 'a.ts': 2850 },
        ceilings: { 'a.ts': 3000 },
        expected: [],
    },
    {
        name: 'slack of 101 above the ceiling a long file earns',
        lines: { 'a.ts': 2849 },
        ceilings: { 'a.ts': 3000 },
        expected: [{ kind: 'stale-ceiling', path: 'a.ts', lines: 2849, ceiling: 3000 }],
    },
    {
        name: 'slack measured against the floor for a short file',
        lines: { 'a.ts': 300 },
        ceilings: { 'a.ts': 800 },
        expected: [{ kind: 'stale-ceiling', path: 'a.ts', lines: 300, ceiling: 800 }],
    },
    {
        name: 'a baseline path with no ceiling',
        lines: { 'a.ts': 650 },
        ceilings: {},
        expected: [{ kind: 'missing-ceiling', path: 'a.ts', lines: 650 }],
    },
    {
        name: 'a ceiling for a path outside the baseline',
        lines: { 'a.ts': 650 },
        ceilings: { 'a.ts': 700, 'gone.ts': 900 },
        expected: [{ kind: 'unlisted-ceiling', path: 'gone.ts' }],
    },
    {
        name: 'a ceiling below the floor',
        lines: { 'a.ts': 40 },
        ceilings: { 'a.ts': 599 },
        expected: [{ kind: 'below-floor', path: 'a.ts', ceiling: 599 }],
    },
    {
        name: 'a fractional ceiling',
        lines: { 'a.ts': 40 },
        ceilings: { 'a.ts': 600.5 },
        expected: [{ kind: 'below-floor', path: 'a.ts', ceiling: 600.5 }],
    },
    {
        name: 'two violations of different kinds',
        lines: { 'a.ts': 1251, 'b.ts': 700 },
        ceilings: { 'a.ts': 1250 },
        expected: [
            { kind: 'over-ceiling', path: 'a.ts', lines: 1251, ceiling: 1250 },
            { kind: 'missing-ceiling', path: 'b.ts', lines: 700 },
        ],
    },
    {
        name: 'an exempt baseline path with no ceiling',
        lines: { 'gen.ts': 50_000 },
        ceilings: {},
        exempt: ['gen.ts'],
        expected: [],
    },
    {
        name: 'an exempt path that also carries a ceiling',
        lines: { 'gen.ts': 50_000 },
        ceilings: { 'gen.ts': 50_050 },
        exempt: ['gen.ts'],
        expected: [{ kind: 'exempt-ceiling', path: 'gen.ts' }],
    },
    {
        name: 'an exemption for a path outside the baseline',
        lines: { 'a.ts': 650 },
        ceilings: { 'a.ts': 700 },
        exempt: ['gone.ts'],
        expected: [{ kind: 'stale-exemption', path: 'gone.ts' }],
    },
    {
        name: 'a repeated exemption for a path outside the baseline',
        lines: { 'a.ts': 650 },
        ceilings: { 'a.ts': 700 },
        exempt: ['gone.ts', 'gone.ts'],
        expected: [{ kind: 'stale-exemption', path: 'gone.ts' }],
    },
    {
        name: 'an exemption beside an over-ceiling file',
        lines: { 'a.ts': 951, 'gen.ts': 50_000 },
        ceilings: { 'a.ts': 950 },
        exempt: ['gen.ts'],
        expected: [{ kind: 'over-ceiling', path: 'a.ts', lines: 951, ceiling: 950 }],
    },
];

function lineCountFrom(lines: Record<string, number>): (path: string) => number {
    return (path) => {
        const count = lines[path];
        if (count === undefined) {
            throw new Error(`no synthetic line count for ${path}`);
        }
        return count;
    };
}

describe('lint size ceilings rule', () => {
    it.each(ceilingCases)(
        'should report exactly the violations for $name',
        ({ lines, ceilings, exempt = [], expected }) => {
            const measured = Object.fromEntries(Object.entries(lines).filter(([path]) => !exempt.includes(path)));
            const violations = findSizeCeilingViolations({
                baselineFiles: Object.keys(lines),
                ceilings,
                exemptFiles: exempt,
                lineCount: lineCountFrom(measured),
            });
            expect(violations).toEqual(expected);
        }
    );
});

describe('expected size ceiling', () => {
    it.each([
        { lines: 40, expected: 600 },
        { lines: 600, expected: 600 },
        { lines: 601, expected: 651 },
        { lines: 900, expected: 950 },
    ])('should record $expected for a file of $lines lines', ({ lines, expected }) => {
        expect(expectedSizeCeiling(lines)).toBe(expected);
    });
});

describe('countFileLines', () => {
    let dir = '';

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'lint-size-lines-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it.each([
        { name: 'three terminated lines', content: 'a\nb\nc\n', expected: 3 },
        { name: 'an unterminated last line', content: 'a\nb\nc', expected: 2 },
        { name: 'an empty file', content: '', expected: 0 },
        { name: 'a single newline', content: '\n', expected: 1 },
    ])('should count $expected newline characters for $name', ({ content, expected }) => {
        writeFileSync(join(dir, 'file.txt'), content);
        expect(countFileLines(dir, 'file.txt')).toBe(expected);
    });
});

describe('size ceiling violation messages', () => {
    it('should tell the author the overflow and that ceilings are never raised', () => {
        expect(describeSizeCeilingViolation({ kind: 'over-ceiling', path: 'a.ts', lines: 960, ceiling: 950 })).toBe(
            'a.ts: 960 lines exceeds its ceiling of 950 by 10; move code into a new file (new files are held to the size rules) until it has at most 950 lines. Ceilings are never raised.'
        );
    });

    it('should say where a missing ceiling goes and what to record', () => {
        expect(describeSizeCeilingViolation({ kind: 'missing-ceiling', path: 'a.ts', lines: 700 })).toBe(
            'a.ts: baselined with no ceiling in scripts/lintSizeCeilings.json; insert it in sorted position with 750 (it has 700 lines).'
        );
    });

    it('should state the recording rule when a ceiling is below the floor', () => {
        expect(describeSizeCeilingViolation({ kind: 'below-floor', path: 'a.ts', ceiling: 599 })).toBe(
            "a.ts: ceiling 599 is not a whole number of at least 600; record the ceiling the file's length earns: its line count plus 50 when over 600 lines, else 600."
        );
    });
});

type WrittenKeysCase = { name: string; text: string; expected: string[] };

const writtenKeysCases: WrittenKeysCase[] = [
    {
        name: 'a clean three-entry object',
        text: '{\n    "a.ts": 700,\n    "b.ts": 800,\n    "c.ts": 900\n}\n',
        expected: ['a.ts', 'b.ts', 'c.ts'],
    },
    {
        name: 'an adjacent repeated key with a different value',
        text: '{\n    "a.ts": 700,\n    "a.ts": 900,\n    "b.ts": 800\n}\n',
        expected: ['a.ts', 'a.ts', 'b.ts'],
    },
    {
        name: 'a non-adjacent repeated key',
        text: '{\n    "a.ts": 700,\n    "b.ts": 800,\n    "a.ts": 900\n}\n',
        expected: ['a.ts', 'b.ts', 'a.ts'],
    },
    {
        name: 'keys out of order',
        text: '{\n    "b.ts": 800,\n    "a.ts": 700\n}\n',
        expected: ['b.ts', 'a.ts'],
    },
];

const unreadableLinesCases: WrittenKeysCase[] = [
    {
        name: 'a clean three-entry object',
        text: '{\n    "a.ts": 700,\n    "b.ts": 800,\n    "c.ts": 900\n}\n',
        expected: [],
    },
    {
        name: 'a repeated key written with spaces before the colon',
        text: '{\n    "electron/main.ts": 991,\n    "electron/main.ts"  : 1500\n}\n',
        expected: ['    "electron/main.ts"  : 1500'],
    },
    {
        name: 'a blank line between entries',
        text: '{\n    "a.ts": 700,\n\n    "b.ts": 800\n}\n',
        expected: [''],
    },
    {
        name: 'CRLF line endings',
        text: '{\r\n    "a.ts": 700\r\n}\r\n',
        expected: ['{\r', '    "a.ts": 700\r', '}\r'],
    },
];

function repeatedKeys(keys: readonly string[]): string[] {
    return keys.filter((key, index) => keys.indexOf(key) !== index);
}

describe('written ceiling keys', () => {
    it.each(writtenKeysCases)('should return every key in written order for $name', ({ text, expected }) => {
        expect(listWrittenCeilingKeys(text)).toEqual(expected);
    });

    it.each(unreadableLinesCases)('should report exactly the unreadable lines for $name', ({ text, expected }) => {
        expect(listUnreadableCeilingLines(text)).toEqual(expected);
    });

    it('should not read an escaped key that JSON.parse decodes to an existing key', () => {
        const text = '{\n    "electron/main.ts": 991,\n    "electron/m\\u0061in.ts": 1500\n}\n';
        expect(Object.keys(JSON.parse(text))).toEqual(['electron/main.ts']);
        expect(listWrittenCeilingKeys(text)).toEqual(['electron/main.ts']);
        expect(listUnreadableCeilingLines(text)).toEqual(['    "electron/m\\u0061in.ts": 1500']);
    });
});

describe('recorded lint size ceilings', () => {
    it('should write each ceilings key once and in sorted order, so a merge cannot hide a re-added path', () => {
        const text = readFileSync(resolve(repoRoot, SIZE_CEILINGS_PATH), 'utf8');
        const written = listWrittenCeilingKeys(text);
        expect(listUnreadableCeilingLines(text)).toEqual([]);
        expect(written).toEqual(Object.keys(readSizeCeilings(repoRoot)));
        expect(repeatedKeys(written)).toEqual([]);
        expect(written).toEqual([...written].sort());
    });

    // Reads every baselined file synchronously; measured 0.23 s on an idle host, timed out at 5 s under host load.
    it('should hold every baselined file within its recorded ceiling', { timeout: 30_000 }, () => {
        const violations = findSizeCeilingViolations({
            baselineFiles: sizeBaselineFiles,
            ceilings: readSizeCeilings(repoRoot),
            exemptFiles: GENERATED_SIZE_EXEMPTIONS.map((exemption) => exemption.path),
            lineCount: (path) => countFileLines(repoRoot, path),
        });
        expect(violations.map(describeSizeCeilingViolation)).toEqual([]);
    });

    it('should exempt only generated files that exist and name an existing generator in their header', () => {
        expect(findDishonestSizeExemptions(repoRoot)).toEqual([]);
    });
});

describe('findRecordedSizeCeilingFindings', () => {
    let dir = '';

    function writeFile(relPath: string, content: string): void {
        const fullPath = join(dir, relPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, content);
    }

    function writeLines(relPath: string, count: number): void {
        writeFile(relPath, 'export {};\n'.repeat(count));
    }

    function writeConfig(files: string[]): void {
        writeFile(
            '.oxlint-plugins.json',
            JSON.stringify({
                rules: {},
                overrides: [
                    {
                        files,
                        rules: {
                            'max-lines': 'warn',
                            'max-lines-per-function': 'warn',
                            'max-depth': 'warn',
                            complexity: 'warn',
                        },
                    },
                ],
            })
        );
    }

    function writeCeilingsText(text: string): void {
        writeFile(SIZE_CEILINGS_PATH, text);
    }

    function seedExemptions(): string[] {
        for (const { path, generator } of GENERATED_SIZE_EXEMPTIONS) {
            writeFile(path, `// Generated by ${generator}\n`);
            writeFile(generator, '// fixture generator\n');
        }
        return GENERATED_SIZE_EXEMPTIONS.map((exemption) => exemption.path);
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'lint-recorded-ceilings-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('returns no findings for a clean fixture', () => {
        const exemptPaths = seedExemptions();
        writeLines('a.ts', 600);
        writeLines('b.ts', 651);
        writeConfig(['a.ts', 'b.ts', ...exemptPaths].sort());
        writeCeilingsText('{\n    "a.ts": 700,\n    "b.ts": 800\n}\n');
        expect(findRecordedSizeCeilingFindings(dir)).toEqual([]);
    });

    it('reports over-ceiling and stale-ceiling findings', () => {
        const exemptPaths = seedExemptions();
        writeLines('a.ts', 701);
        writeLines('b.ts', 649);
        writeConfig(['a.ts', 'b.ts', ...exemptPaths].sort());
        writeCeilingsText('{\n    "a.ts": 700,\n    "b.ts": 800\n}\n');
        const findings = findRecordedSizeCeilingFindings(dir);
        expect(findings).toEqual([
            'a.ts: 701 lines exceeds its ceiling of 700 by 1; move code into a new file (new files are held to the size rules) until it has at most 700 lines. Ceilings are never raised.',
            'b.ts: ceiling 800 sits more than 100 above 699, the ceiling its 649 lines earn; lower it to 699 in scripts/lintSizeCeilings.json.',
        ]);
    });

    it('reports a missing baselined file without throwing ENOENT or emitting misleading stray findings', () => {
        const exemptPaths = seedExemptions();
        writeLines('a.ts', 600);
        writeConfig(['a.ts', 'missing.ts', ...exemptPaths].sort());
        writeCeilingsText('{\n    "a.ts": 700,\n    "missing.ts": 800\n}\n');
        const findings = findRecordedSizeCeilingFindings(dir);
        expect(findings).toEqual(['missing.ts: listed in .oxlint-plugins.json but missing on disk; remove the entry.']);
    });

    it('reports a missing exempt baselined file without emitting stale-exemption', () => {
        const exemptPaths = seedExemptions();
        const firstExempt = exemptPaths[0]!;
        rmSync(join(dir, firstExempt));
        writeConfig([...exemptPaths].sort());
        writeCeilingsText('{}\n');
        const findings = findRecordedSizeCeilingFindings(dir);
        expect(findings.some((finding) => finding.includes('missing on disk'))).toBe(true);
        expect(
            findings.some(
                (finding) =>
                    finding.includes('stale-exemption') || finding.includes('not in the native size warning list')
            )
        ).toBe(false);
        expect(findings.some((finding) => finding.includes('dishonest size exemption'))).toBe(true);
    });

    it('reports duplicate and unsorted baseline entries', () => {
        const exemptPaths = seedExemptions();
        writeLines('a.ts', 600);
        writeLines('b.ts', 651);
        writeConfig(['b.ts', 'a.ts', 'a.ts', ...exemptPaths]);
        writeCeilingsText('{\n    "a.ts": 700,\n    "b.ts": 800\n}\n');
        const findings = findRecordedSizeCeilingFindings(dir);
        expect(findings).toEqual([
            '.oxlint-plugins.json: size warning baseline entries must be sorted.',
            'a.ts: duplicate entry in .oxlint-plugins.json; keep each path once.',
        ]);
    });

    it('reports unreadable, duplicate, unsorted, and mismatched entries in scripts/lintSizeCeilings.json', () => {
        const exemptPaths = seedExemptions();
        writeLines('a.ts', 600);
        writeLines('b.ts', 651);
        writeConfig(['a.ts', 'b.ts', ...exemptPaths].sort());
        writeCeilingsText('{\n    "b.ts": 800,\n    "a.ts": 700,\n    "a.ts"  : 700,\n    "a.ts": 700\n}\n');
        const findings = findRecordedSizeCeilingFindings(dir);
        expect(findings.some((finding) => finding.includes('unreadable ceiling line'))).toBe(true);
        expect(findings.some((finding) => finding.includes('written keys do not match parsed JSON keys'))).toBe(true);
        expect(findings.some((finding) => finding.includes('duplicate key in scripts/lintSizeCeilings.json'))).toBe(
            true
        );
        expect(findings.some((finding) => finding.includes('ceiling keys must be sorted'))).toBe(true);
    });

    it('reports missing ceilings when scripts/lintSizeCeilings.json is absent and the baseline is non-empty', () => {
        const exemptPaths = seedExemptions();
        writeLines('a.ts', 600);
        writeConfig(['a.ts', ...exemptPaths].sort());
        const findings = findRecordedSizeCeilingFindings(dir);
        expect(findings).toEqual([
            'a.ts: baselined with no ceiling in scripts/lintSizeCeilings.json; insert it in sorted position with 600 (it has 600 lines).',
        ]);
    });

    it('reports dishonest generated size exemptions for missing file, missing generator, and missing header', () => {
        const custom = [
            { path: 'missing-file.ts', generator: 'gen-a.mjs' },
            { path: 'missing-gen.ts', generator: 'gen-missing.mjs' },
            { path: 'no-header.ts', generator: 'gen-b.mjs' },
            { path: 'valid.ts', generator: 'gen-c.mjs' },
        ];
        writeFile('gen-a.mjs', '// gen\n');
        writeFile('missing-gen.ts', '// Generated by gen-missing.mjs\n');
        writeFile('gen-b.mjs', '// gen\n');
        writeFile('no-header.ts', '// not generated\n');
        writeFile('gen-c.mjs', '// gen\n');
        writeFile('valid.ts', '// Generated by gen-c.mjs\n');
        expect(findDishonestSizeExemptions(dir, custom)).toEqual([
            { path: 'missing-file.ts', generator: 'gen-a.mjs' },
            { path: 'missing-gen.ts', generator: 'gen-missing.mjs' },
            { path: 'no-header.ts', generator: 'gen-b.mjs' },
        ]);
    });
});

type GrowthCase = {
    name: string;
    base: { files: string[]; ceilings: Record<string, number> };
    head: { files: string[]; ceilings: Record<string, number> };
    headExempt?: string[];
    expected: ReturnType<typeof findSizeBaselineGrowth>;
};

const noGrowth = { addedPaths: [], addedCeilingKeys: [], removedCeilingKeys: [], raisedCeilings: [] };

const growthCases: GrowthCase[] = [
    {
        name: 'an unchanged baseline',
        base: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 800 } },
        head: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 800 } },
        expected: noGrowth,
    },
    {
        name: 'a removed path and a lowered ceiling',
        base: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 800 } },
        head: { files: ['a.ts'], ceilings: { 'a.ts': 650 } },
        expected: noGrowth,
    },
    {
        name: 'an added baseline path with its ceiling',
        base: { files: ['a.ts'], ceilings: { 'a.ts': 700 } },
        head: { files: ['a.ts', 'z.ts'], ceilings: { 'a.ts': 700, 'z.ts': 950 } },
        expected: { addedPaths: ['z.ts'], addedCeilingKeys: ['z.ts'], removedCeilingKeys: [], raisedCeilings: [] },
    },
    {
        name: 'an added ceiling key for a path already listed',
        base: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700 } },
        head: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 600 } },
        expected: { addedPaths: [], addedCeilingKeys: ['b.ts'], removedCeilingKeys: [], raisedCeilings: [] },
    },
    {
        name: 'a raised ceiling',
        base: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 800 } },
        head: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 701, 'b.ts': 800 } },
        expected: {
            addedPaths: [],
            addedCeilingKeys: [],
            removedCeilingKeys: [],
            raisedCeilings: [{ path: 'a.ts', from: 700, to: 701 }],
        },
    },
    {
        name: 'a ceiling key dropped while its path stays baselined',
        base: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 800 } },
        head: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700 } },
        expected: { addedPaths: [], addedCeilingKeys: [], removedCeilingKeys: ['b.ts'], raisedCeilings: [] },
    },
    {
        name: 'every ceiling dropped with the file while paths stay baselined',
        base: { files: ['a.ts', 'b.ts'], ceilings: { 'a.ts': 700, 'b.ts': 800 } },
        head: { files: ['a.ts', 'b.ts'], ceilings: {} },
        expected: { addedPaths: [], addedCeilingKeys: [], removedCeilingKeys: ['a.ts', 'b.ts'], raisedCeilings: [] },
    },
    {
        name: 'a ceiling key dropped for a path the head exempts',
        base: { files: ['a.ts', 'gen.ts'], ceilings: { 'a.ts': 700, 'gen.ts': 800 } },
        head: { files: ['a.ts', 'gen.ts'], ceilings: { 'a.ts': 700 } },
        headExempt: ['gen.ts'],
        expected: noGrowth,
    },
    {
        name: 'a ceiling key dropped for a baselined path the head does not exempt, beside an exempt one',
        base: { files: ['a.ts', 'gen.ts'], ceilings: { 'a.ts': 700, 'gen.ts': 800 } },
        head: { files: ['a.ts', 'gen.ts'], ceilings: {} },
        headExempt: ['gen.ts'],
        expected: { addedPaths: [], addedCeilingKeys: [], removedCeilingKeys: ['a.ts'], raisedCeilings: [] },
    },
    {
        name: 'a moved file, which is a removal plus an addition',
        base: { files: ['old.ts'], ceilings: { 'old.ts': 700 } },
        head: { files: ['new.ts'], ceilings: { 'new.ts': 700 } },
        expected: { addedPaths: ['new.ts'], addedCeilingKeys: ['new.ts'], removedCeilingKeys: [], raisedCeilings: [] },
    },
];

describe('size baseline growth', () => {
    it.each(growthCases)('should report exactly the growth for $name', ({ base, head, headExempt, expected }) => {
        const growth = findSizeBaselineGrowth(
            { baselineFiles: base.files, ceilings: base.ceilings },
            { baselineFiles: head.files, ceilings: head.ceilings },
            headExempt ?? []
        );
        expect(growth).toEqual(expected);
    });

    it('should name each finding and its figures in the messages', () => {
        expect(
            describeSizeBaselineGrowth({
                addedPaths: ['z.ts'],
                addedCeilingKeys: ['z.ts'],
                removedCeilingKeys: ['y.ts'],
                raisedCeilings: [{ path: 'a.ts', from: 700, to: 750 }],
            })
        ).toEqual([
            'z.ts: added to the native size warning list; no file is ever added. Split the file below the size rules instead.',
            'z.ts: new ceiling in scripts/lintSizeCeilings.json; ceilings exist only for files already baselined.',
            'y.ts: ceiling removed from scripts/lintSizeCeilings.json while the file is still baselined; it would then grow unchecked.',
            'a.ts: ceiling raised from 700 to 750 in scripts/lintSizeCeilings.json; ceilings are never raised.',
        ]);
    });
});

describe('size baseline list text', () => {
    it('should read both quote styles, comments and trailing commas', () => {
        const text = [
            "// header mentions 'not/a/path.ts'",
            'export const sizeBaselineFiles = [',
            "    'a.ts', // trailing 'comment.ts'",
            '    "b.ts",',
            '    /* block "c.ts" */',
            "    'd.ts',",
            '];',
            "export const other = ['x.ts'];",
        ].join('\n');
        expect(parseSizeBaselineFilesText(text)).toEqual(['a.ts', 'b.ts', 'd.ts']);
    });

    it.each([
        { name: 'no array', text: 'export const other = [];\n' },
        {
            name: 'a template literal entry',
            text: "export const sizeBaselineFiles = [\n    `a.ts`,\n    'b.ts',\n];\n",
        },
        { name: 'a spread entry', text: "export const sizeBaselineFiles = [\n    ...extra,\n    'b.ts',\n];\n" },
        { name: 'an unclosed array', text: "export const sizeBaselineFiles = [\n    'a.ts',\n" },
    ])('should throw for $name', ({ text }) => {
        expect(() => parseSizeBaselineFilesText(text)).toThrow();
    });

    it('should read an empty array as no paths', () => {
        expect(parseSizeBaselineFilesText('export const sizeBaselineFiles = [\n    // nothing\n];\n')).toEqual([]);
    });

    it('should keep a real entry that follows a string containing a double slash', () => {
        const text = "export const sizeBaselineFiles = [\n    'x//', 'src/real.ts',\n];\n";
        expect(parseSizeBaselineFilesText(text)).toEqual(['x//', 'src/real.ts']);
    });
});

function checkSizeBaselineShrinks(root: string, explicitBase?: string): string[] {
    return checkSizeBaselineShrinksWith(root, explicitBase);
}

describe('entry module detection', () => {
    let dir = '';

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'lint-size-entry-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it.each(['plain', 'has#hash', 'has%25percent'])('should match the script under a %s directory', (name) => {
        mkdirSync(join(dir, name));
        const script = join(dir, name, 'entry.ts');
        writeFileSync(script, '');
        expect(isEntryModule(pathToFileURL(script).href, script)).toBe(true);
    });

    it('should match the real path when the script is reached through a symlink', () => {
        mkdirSync(join(dir, 'real'));
        writeFileSync(join(dir, 'real', 'entry.ts'), '');
        symlinkSync(join(dir, 'real'), join(dir, 'link'));
        expect(isEntryModule(pathToFileURL(join(dir, 'real', 'entry.ts')).href, join(dir, 'link', 'entry.ts'))).toBe(
            true
        );
    });

    it('should not match another module or a missing entry', () => {
        writeFileSync(join(dir, 'entry.ts'), '');
        expect(isEntryModule(pathToFileURL(join(dir, 'other.ts')).href, join(dir, 'entry.ts'))).toBe(false);
        expect(isEntryModule(pathToFileURL(join(dir, 'entry.ts')).href, undefined)).toBe(false);
    });
});

// Every case here runs git and node children against a temporary repository; the 5 s default cannot bound them under host load.
describe('size baseline check against the merge base', { timeout: CASE_TIMEOUT_MS }, () => {
    let dir = '';

    function git(...args: string[]): string {
        return execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    }

    function writeBaseline(files: string[], ceilings: Record<string, number>): void {
        const list = files.map((path) => `    '${path}',\n`).join('');
        writeFileSync(join(dir, 'eslint.size-baseline.mjs'), `export const sizeBaselineFiles = [\n${list}];\n`);
        writeFileSync(
            join(dir, '.oxlint-plugins.json'),
            JSON.stringify({
                rules: {},
                overrides: [
                    {
                        files,
                        rules: {
                            'max-lines': 'warn',
                            'max-lines-per-function': 'warn',
                            'max-depth': 'warn',
                            complexity: 'warn',
                        },
                    },
                ],
            })
        );
        mkdirSync(join(dir, 'scripts'), { recursive: true });
        writeFileSync(join(dir, SIZE_CEILINGS_PATH), `${JSON.stringify(ceilings, null, 4)}\n`);
    }

    function writeLines(relPath: string, count: number): void {
        const fullPath = join(dir, relPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, 'export {};\n'.repeat(count));
    }

    function seedValidRecordedState(files: string[], ceilings: Record<string, number>): void {
        for (const { path, generator } of GENERATED_SIZE_EXEMPTIONS) {
            const filePath = join(dir, path);
            mkdirSync(dirname(filePath), { recursive: true });
            writeFileSync(filePath, `// Generated by ${generator}\n`);
            const generatorPath = join(dir, generator);
            mkdirSync(dirname(generatorPath), { recursive: true });
            writeFileSync(generatorPath, '// fixture generator\n');
        }
        for (const [path, ceiling] of Object.entries(ceilings)) {
            const lines = ceiling > 700 ? ceiling - 149 : 600;
            writeLines(path, lines);
        }
        const sortedFiles = [...new Set([...files, ...GENERATED_SIZE_EXEMPTIONS.map((e) => e.path)])].sort();
        writeBaseline(sortedFiles, ceilings);
    }

    function commit(message: string): void {
        git('add', '-A');
        git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'lint-size-shrinks-'));
        git('init', '-q');
        writeBaseline(['a.ts', 'b.ts'], { 'a.ts': 700, 'b.ts': 800 });
        writeFileSync(join(dir, 'z.ts'), 'export const z = 1;\n');
        commit('base');
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('should name a path the head added to the baseline', () => {
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['a.ts', 'b.ts', 'z.ts'], { 'a.ts': 700, 'b.ts': 800, 'z.ts': 950 });
        commit('head');
        const findings = checkSizeBaselineShrinks(dir);
        expect(findings.some((finding) => finding.startsWith('z.ts: added to the native size warning list'))).toBe(
            true
        );
    });

    it('seeds quality budget only for files already in the base', async () => {
        const budgetPath = join(dir, 'oxlint-quality-baseline.json');
        const text = (file: string) => JSON.stringify({ [file]: { 'vitest/no-conditional-expect': { count: 1 } } });
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        await expect(checkQualityBudgetShrinks(dir)).rejects.toThrow('oxlint-quality-baseline.json');
        writeFileSync(budgetPath, text('untracked.ts'));
        expect(await checkQualityBudgetShrinks(dir)).toEqual([
            'untracked.ts: cannot seed a lint quality budget for a path absent at the merge base.',
        ]);
        writeFileSync(budgetPath, text('eslint.size-baseline.mjs'));
        expect(await checkQualityBudgetShrinks(dir)).toEqual([]);
    });

    it('binds quality budget growth to the recorded merge base', async () => {
        const budgetPath = join(dir, 'oxlint-quality-baseline.json');
        const count = (value: number) =>
            JSON.stringify({ 'a.ts': { 'vitest/no-conditional-expect': { count: value } } });
        writeFileSync(budgetPath, count(2));
        commit('seed quality counts');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeFileSync(budgetPath, count(1));
        expect(await checkQualityBudgetShrinks(dir)).toEqual([]);
        writeFileSync(budgetPath, count(3));
        expect(await checkQualityBudgetShrinks(dir)).toEqual([
            'a.ts: vitest/no-conditional-expect budget increased from 2 to 3 in oxlint-quality-baseline.json.',
        ]);
    });

    it('seeds a newly configured rule only for unchanged tracked files', async () => {
        const config = join(dir, '.oxlint-quality.json');
        const budget = join(dir, 'oxlint-quality-baseline.json');
        const newRule = 'vitest/no-conditional-expect';
        const oldRule = 'sourdaw-craft/no-control-flow-ternary';
        const write = (path: string, value: object) => writeFileSync(path, JSON.stringify(value));
        writeFileSync(join(dir, 'unchanged.ts'), 'export const count = 1;\n');
        writeFileSync(join(dir, 'edited.ts'), 'export const count = 1;\n');
        write(config, { rules: { [oldRule]: 'error' } });
        write(budget, { 'unchanged.ts': { [oldRule]: { count: 2 } } });
        commit('quality rule already in force');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');

        write(config, {
            rules: { [oldRule]: 'error' },
            overrides: [{ files: ['*.ts'], rules: { [newRule]: 'error' } }],
        });
        write(budget, { 'unchanged.ts': { [oldRule]: { count: 1 }, [newRule]: { count: 2 } } });
        expect(await checkQualityBudgetShrinks(dir)).toEqual([]);

        writeFileSync(join(dir, 'edited.ts'), 'export const count = 2;\n');
        writeFileSync(join(dir, 'new.ts'), 'export const count = 1;\n');
        write(budget, {
            'unchanged.ts': { [oldRule]: { count: 1 }, [newRule]: { count: 2 } },
            'edited.ts': { [newRule]: { count: 1 } },
            'new.ts': { [newRule]: { count: 1 } },
            'eslint.size-baseline.mjs': { [oldRule]: { count: 1 } },
        });
        expect(await checkQualityBudgetShrinks(dir)).toEqual([
            `edited.ts: ${newRule} budget increased from 0 to 1 in oxlint-quality-baseline.json.`,
            `new.ts: ${newRule} budget increased from 0 to 1 in oxlint-quality-baseline.json.`,
            `eslint.size-baseline.mjs: ${oldRule} budget increased from 0 to 1 in oxlint-quality-baseline.json.`,
        ]);

        write(config, { rules: { [oldRule]: 'error', [newRule]: 'off' } });
        write(budget, { 'unchanged.ts': { [newRule]: { count: 1 } } });
        expect(await checkQualityBudgetShrinks(dir)).toEqual([
            `unchanged.ts: ${newRule} budget increased from 0 to 1 in oxlint-quality-baseline.json.`,
        ]);
    });

    it('should accept a head that only removes a path and lowers a ceiling', () => {
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['a.ts'], { 'a.ts': 650 });
        commit('head');
        expect(checkSizeBaselineShrinks(dir)).toEqual([]);
    });

    it('should accept an empty base and an empty head', () => {
        writeBaseline([], {});
        commit('empty base');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeFileSync(join(dir, 'unrelated.txt'), 'x\n');
        commit('head');
        expect(checkSizeBaselineShrinks(dir)).toEqual([]);
    });

    it('should report a path added to an empty base', () => {
        writeBaseline([], {});
        commit('empty base');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['z.ts'], { 'z.ts': 950 });
        commit('head');
        const findings = checkSizeBaselineShrinks(dir);
        expect(findings).toHaveLength(2);
        expect(findings.some((finding) => finding.startsWith('z.ts: added to the native size warning list'))).toBe(
            true
        );
    });

    it('should report a ceiling key deleted while its path stays baselined', () => {
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['a.ts', 'b.ts'], { 'a.ts': 700 });
        commit('head');
        expect(checkSizeBaselineShrinks(dir)).toEqual([
            `b.ts: ceiling removed from ${SIZE_CEILINGS_PATH} while the file is still baselined; it would then grow unchecked.`,
        ]);
    });

    it('allows removing a generated ceiling while retaining the exemption, but not another ceiling', () => {
        const base = { baselineFiles: ['a.ts', 'generated.ts'], ceilings: { 'a.ts': 700, 'generated.ts': 800 } };
        const head = { baselineFiles: base.baselineFiles, ceilings: { 'a.ts': 700 } };
        expect(findSizeBaselineGrowth(base, head, ['generated.ts']).removedCeilingKeys).toEqual([]);
        expect(
            findSizeBaselineGrowth(base, { ...head, ceilings: { 'generated.ts': 800 } }, ['generated.ts'])
                .removedCeilingKeys
        ).toEqual(['a.ts']);
    });

    it('should report every ceiling when the head deletes the ceilings file', () => {
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        git('rm', '-q', SIZE_CEILINGS_PATH);
        commit('head');
        expect(checkSizeBaselineShrinks(dir)).toHaveLength(2);
    });

    it('should fail closed when origin/main is missing', () => {
        expect(() => checkSizeBaselineShrinks(dir)).toThrow('refs/remotes/origin/main is missing');
    });

    it('reports a raised ceiling', () => {
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['a.ts', 'b.ts'], { 'a.ts': 750, 'b.ts': 800 });
        expect(checkSizeBaselineShrinks(dir)).toEqual([
            `a.ts: ceiling raised from 700 to 750 in ${SIZE_CEILINGS_PATH}; ceilings are never raised.`,
        ]);
    });

    it('compares native snapshots after legacy retirement', () => {
        rmSync(join(dir, 'eslint.size-baseline.mjs'));
        commit('native base');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['a.ts', 'b.ts', 'z.ts'], { 'a.ts': 700, 'b.ts': 800 });
        expect(checkSizeBaselineShrinks(dir)).toContain(
            'z.ts: added to the native size warning list; no file is ever added. Split the file below the size rules instead.'
        );
    });

    function removeCeilingsFile(): void {
        git('rm', '-q', SIZE_CEILINGS_PATH);
        commit('base without ceilings');
    }

    it('should accept a head that adds nothing when the merge base has no ceilings file', () => {
        removeCeilingsFile();
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeFileSync(join(dir, 'unrelated.txt'), 'x\n');
        commit('head');
        rmSync(join(dir, SIZE_CEILINGS_PATH), { force: true });
        expect(checkSizeBaselineShrinks(dir)).toEqual([]);
    });

    it('should report a ceiling key the head adds when the merge base has no ceilings file', () => {
        removeCeilingsFile();
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        writeBaseline(['a.ts', 'b.ts'], { 'a.ts': 700 });
        commit('head');
        expect(checkSizeBaselineShrinks(dir)).toEqual([
            `a.ts: new ceiling in ${SIZE_CEILINGS_PATH}; ceilings exist only for files already baselined.`,
        ]);
    });

    it('should compare against the merge base, not an origin/main that moved on with its own shrink', () => {
        const base = git('rev-parse', 'HEAD').trim();
        writeBaseline(['a.ts'], { 'a.ts': 700 });
        commit('main shrinks');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        git('checkout', '-q', '-b', 'feature', base);
        writeFileSync(join(dir, 'unrelated.txt'), 'x\n');
        commit('head');
        expect(checkSizeBaselineShrinks(dir)).toEqual([]);
    });

    it('uses the explicit base for both the size baseline and quality budget even when origin/main equals HEAD', async () => {
        const budgetPath = join(dir, 'oxlint-quality-baseline.json');
        const count = (value: number) =>
            JSON.stringify({ 'a.ts': { 'vitest/no-conditional-expect': { count: value } } });
        writeFileSync(budgetPath, count(2));
        commit('quality base');
        const base = git('rev-parse', 'HEAD').trim();
        writeFileSync(budgetPath, count(3));
        writeBaseline(['a.ts', 'b.ts', 'z.ts'], { 'a.ts': 700, 'b.ts': 800, 'z.ts': 950 });
        commit('head grows the size and quality baselines');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        expect(checkSizeBaselineShrinks(dir)).toEqual([]);
        expect(await checkQualityBudgetShrinks(dir)).toEqual([]);
        expect(checkSizeBaselineShrinks(dir, base)).toContain(
            'z.ts: added to the native size warning list; no file is ever added. Split the file below the size rules instead.'
        );
        expect(checkSizeBaselineShrinks(dir, 'HEAD^1')).toEqual(checkSizeBaselineShrinks(dir, base));
        expect(await checkQualityBudgetShrinks(dir, base)).toContain(
            'a.ts: vitest/no-conditional-expect budget increased from 2 to 3 in oxlint-quality-baseline.json.'
        );
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            await expect(runSizeBaselineCheck(dir, base)).resolves.toBe(1);
            const reported = stderr.mock.calls.map((call) => String(call[0])).join('');
            expect(reported).toContain('z.ts: added to the native size warning list');
            expect(reported).toContain(
                'a.ts: vitest/no-conditional-expect budget increased from 2 to 3 in oxlint-quality-baseline.json.'
            );
            stderr.mockClear();
            await expect(runSizeBaselineCheck(dir, 'HEAD')).resolves.toBe(1);
            expect(stderr.mock.calls.map((call) => String(call[0])).join('')).toContain(
                'must be a strict ancestor of HEAD'
            );
        } finally {
            stderr.mockRestore();
        }
    });

    it('fails closed when an explicit base is empty or does not resolve to a commit', async () => {
        expect(() => checkSizeBaselineShrinks(dir, 'missing-base')).toThrow(
            'SOURDAW_SIZE_BASELINE_BASE "missing-base" does not resolve to a commit.'
        );
        await expect(checkQualityBudgetShrinks(dir, 'missing-base')).rejects.toThrow(
            'SOURDAW_SIZE_BASELINE_BASE "missing-base" does not resolve to a commit.'
        );
        expect(() => checkSizeBaselineShrinks(dir, '   ')).toThrow('SOURDAW_SIZE_BASELINE_BASE must name a commit');
    });

    it('requires the explicit base to be a strict ancestor of HEAD', async () => {
        expect(() => checkSizeBaselineShrinks(dir, 'HEAD')).toThrow('must be a strict ancestor of HEAD');
        await expect(checkQualityBudgetShrinks(dir, 'HEAD')).rejects.toThrow('must be a strict ancestor of HEAD');
        const originalBranch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
        git('checkout', '-q', '-b', 'side');
        writeFileSync(join(dir, 'side.txt'), 'x\n');
        commit('side');
        const side = git('rev-parse', 'HEAD').trim();
        git('checkout', '-q', originalBranch);
        expect(() => checkSizeBaselineShrinks(dir, side)).toThrow('is not an ancestor of HEAD');
        await expect(checkQualityBudgetShrinks(dir, side)).rejects.toThrow('is not an ancestor of HEAD');
    });

    describe('as a command', () => {
        function runNode(
            args: string[],
            env?: NodeJS.ProcessEnv
        ): { status: number | null; stdout: string; stderr: string } {
            return runBoundedNode(args, dir, CHILD_TIMEOUT_MS, env);
        }

        function runCli(env?: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
            mkdirSync(join(dir, 'scripts'), { recursive: true });
            for (const name of [
                'checkSizeBaselineShrinks.ts',
                'lintSizeCeilings.ts',
                'lintQualityBudget.ts',
                'rustSizeCeilings.ts',
            ]) {
                copyFileSync(resolve(__dirname, '..', name), join(dir, 'scripts', name));
            }
            writeFileSync(join(dir, 'oxlint-quality-baseline.json'), '{}\n');
            const result = runNode(['scripts/checkSizeBaselineShrinks.ts'], env);
            return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
        }

        // Each case boots a node subprocess (the real module loader, which Vitest's in-process import cannot
        // stand in for) that spawns the native complexity scorer; measured 0.8 to 1.2 s idle, 5.2 s under load.
        describe('existing native complexity findings', { timeout: CASE_TIMEOUT_MS }, () => {
            beforeEach(() => {
                seedValidRecordedState(['a.ts', 'b.ts'], { 'a.ts': 700, 'b.ts': 800 });
            });

            function runFixtureCli(): { status: number | null; stdout: string; stderr: string } {
                const entry = pathToFileURL(join(repoRoot, 'scripts/checkSizeBaselineShrinks.ts')).href;
                return runNode([
                    '--input-type=module',
                    '--eval',
                    `import { runSizeBaselineCheck } from ${JSON.stringify(entry)};
                        process.exitCode = await runSizeBaselineCheck(process.cwd());`,
                ]);
            }

            function body(score: number): string {
                const branches = Array.from({ length: score - 1 }, (_, index) => `if (value === ${index}) return 0;`);
                return `{ ${branches.join(' ')} return value; }`;
            }

            function declaration(name: string, score: number): string {
                return `export function ${name}(value: number) ${body(score)}`;
            }

            function writeCode(file: string, ...parts: string[]): void {
                writeFileSync(join(dir, file), `${parts.join('\n')}\n`);
            }

            function setBase(count: number, file = 'a.ts'): void {
                writeFileSync(
                    join(dir, 'oxlint-quality-baseline.json'),
                    JSON.stringify({
                        [file]: { 'eslint/complexity': { count } },
                    })
                );
                writeFileSync(
                    join(dir, '.oxlint-quality.json'),
                    JSON.stringify({
                        overrides: [{ files: ['**/*.{ts,tsx}'], rules: { complexity: ['error', 15] } }],
                    })
                );
                commit('base with native complexity findings');
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
            }

            it('rejects higher complexity with the same count in the committed merge-base comparison', () => {
                writeCode('a.ts', declaration('apply', 16));
                setBase(1);
                const base = git('rev-parse', 'HEAD').trim();
                writeCode('a.ts', declaration('apply', 19));
                commit('main moves on');
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
                git('checkout', '-q', '-b', 'feature', base);
                writeCode('a.ts', '// 🎚', declaration('apply', 17));
                commit('head with same count and higher complexity');
                writeCode('a.ts', declaration('apply', 16));
                expect(runFixtureCli()).toMatchObject({
                    status: 1,
                    stderr: 'a.ts: function apply complexity increased from 16 to 17 (maximum 15).\n',
                });
            });

            it('accepts reductions, reordering, comments and renamed or nested functions', () => {
                const nested = (score: number) =>
                    `function outer(value: number) { function stable(value: number) ${body(score)} return stable(value); }`;
                writeCode(
                    'a.ts',
                    declaration('stable', 16),
                    declaration('reduce', 17),
                    declaration('rename', 16),
                    nested(16)
                );
                setBase(4);
                writeCode(
                    'a.ts',
                    '// 🎚',
                    nested(19),
                    declaration('renamed', 18),
                    declaration('reduce', 16),
                    declaration('stable', 16)
                );
                commit('reorder, reduce and rename');
                expect(runFixtureCli()).toMatchObject({ status: 0, stderr: '' });
            });

            it('tracks a unique overload implementation and a direct const arrow by identifier and kind', () => {
                const arrow = (name: string, score: number) =>
                    `export const ${name} = (value: number) => ${body(score)};`;
                const overload = 'export function apply(value: number): number;';
                writeCode('a.ts', overload, declaration('apply', 16), arrow('convert', 16), arrow('shape', 16));
                setBase(3);
                writeCode('a.ts', overload, declaration('apply', 17), arrow('convert', 18), declaration('shape', 19));
                commit('grow the same implementation and arrow');
                expect(runFixtureCli()).toMatchObject({
                    status: 1,
                    stderr: 'a.ts: function apply complexity increased from 16 to 17 (maximum 15).\na.ts: const convert arrow complexity increased from 16 to 18 (maximum 15).\n',
                });
            });

            it('distinguishes a nested concise arrow from its const binding when they share an end', () => {
                const nested = (score: number) => `const outer = () => (value: number) => ${body(score)};`;
                const bound = (score: number) => `export const view = function (value: number) ${body(score)};`;
                writeCode('a.tsx', nested(16), bound(17), 'export const label = <span>🎚</span>;');
                setBase(2, 'a.tsx');
                writeCode('a.tsx', 'export const label = <span>🎚</span>;', bound(18), nested(19));
                commit('grow the inner arrow and the direct function expression');
                expect(runFixtureCli()).toMatchObject({
                    status: 1,
                    stderr: 'a.tsx: const view function complexity increased from 17 to 18 (maximum 15).\n',
                });
            });

            it('fails when native scoring reports a parser diagnostic', () => {
                writeCode('a.ts', declaration('apply', 16));
                setBase(1);
                writeCode('a.ts', 'export function broken( {');
                commit('unparseable head content');
                const result = runFixtureCli();
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('Unexpected Oxlint complexity diagnostic in a.ts');
            });

            it('accepts a decrease that eliminates the last native finding', () => {
                writeCode('a.ts', declaration('apply', 16));
                setBase(1);
                writeCode('a.ts', declaration('apply', 15));
                writeFileSync(join(dir, 'oxlint-quality-baseline.json'), '{}\n');
                commit('eliminate the last finding');
                expect(runFixtureCli()).toMatchObject({ status: 0, stderr: '' });
            });

            it('skips unchanged, moved, and previously unbudgeted files', () => {
                writeCode('a.ts', declaration('apply', 16));
                writeCode('src.ts', declaration('apply', 17));
                setBase(1);
                writeCode('src.ts', declaration('apply', 18));
                chmodSync(join(dir, 'a.ts'), 0o755);
                rmSync(join(dir, '.oxlint-quality.json'));
                commit('only an unbudgeted source file changes');
                writeCode('a.ts', declaration('apply', 17));
                expect(runFixtureCli()).toMatchObject({ status: 0, stderr: '' });
                git('mv', 'a.ts', 'moved.ts');
                const exemptPaths = GENERATED_SIZE_EXEMPTIONS.map((exemption) => exemption.path);
                writeBaseline(['b.ts', ...exemptPaths].sort(), { 'b.ts': 800 });
                commit('move the budgeted file');
                expect(runFixtureCli()).toMatchObject({ status: 0, stderr: '' });
            });
        });

        // The four cases below each boot node on the real script (runCli, or the symlinked entry), which
        // Vitest's 5 s default cannot bound under host load: an added path, a concat-appended path, the
        // symlinked entry and a clean head.
        describe('node subprocess cases', { timeout: CASE_TIMEOUT_MS }, () => {
            beforeEach(() => {
                seedValidRecordedState(['a.ts', 'b.ts'], { 'a.ts': 700, 'b.ts': 800 });
                commit('seed valid recorded state');
            });

            it('should exit 1 and print the finding for an added path', () => {
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
                writeBaseline(['a.ts', 'b.ts', 'z.ts'], { 'a.ts': 700, 'b.ts': 800, 'z.ts': 950 });
                const { status, stderr } = runCli();
                expect({
                    status,
                    mentionsPath: stderr.includes('z.ts: added to the native size warning list'),
                }).toEqual({
                    status: 1,
                    mentionsPath: true,
                });
            });

            it('should exit 1 and report over-ceiling when a baselined file grows past its ceiling without touching the baseline', () => {
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
                writeLines('a.ts', 701);
                const { status, stderr } = runCli();
                expect(status).toBe(1);
                expect(stderr).toContain('a.ts: 701 lines exceeds its ceiling of 700 by 1');
            });

            it('should still check when started through a symlink to the checkout', () => {
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
                writeBaseline(['a.ts', 'b.ts', 'z.ts'], { 'a.ts': 700, 'b.ts': 800, 'z.ts': 950 });
                runCli();
                const link = `${dir}-link`;
                symlinkSync(dir, link);
                try {
                    const result = runNode([join(link, 'scripts/checkSizeBaselineShrinks.ts')]);
                    expect({ status: result.status, mentionsPath: result.stderr.includes('z.ts: added') }).toEqual({
                        status: 1,
                        mentionsPath: true,
                    });
                } finally {
                    rmSync(link, { force: true });
                }
            });

            it('should exit 0 and print the success line for a clean head', () => {
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
                const { status, stdout } = runCli();
                expect({ status, stdout }).toEqual({
                    status: 0,
                    stdout: 'Size and lint quality baselines only shrink against the merge base.\n',
                });
            });

            it('reads SOURDAW_SIZE_BASELINE_BASE from the environment', () => {
                const base = git('rev-parse', 'HEAD').trim();
                seedValidRecordedState(['a.ts', 'b.ts', 'z.ts'], { 'a.ts': 700, 'b.ts': 800, 'z.ts': 950 });
                commit('head grows the baseline');
                git('update-ref', 'refs/remotes/origin/main', 'HEAD');
                expect(runCli().status).toBe(0);
                const explicit = runCli({ SOURDAW_SIZE_BASELINE_BASE: base });
                expect(explicit.status).toBe(1);
                expect(explicit.stderr).toContain('z.ts: added to the native size warning list');
            });
        });
    });
});

describe('native size warning reader', () => {
    const warning = { 'max-lines': 'warn', 'max-lines-per-function': 'warn', 'max-depth': 'warn', complexity: 'warn' };
    const config = (overrides: unknown[], rules = {}) => JSON.stringify({ rules, overrides });
    it('accepts a retired override and an empty exact list', () => {
        expect(parseNativeSizeBaseline(config([]))).toEqual([]);
        expect(listUnreadableCeilingLines('{}\n')).toEqual([]);
        expect(parseNativeSizeBaseline(config([{ files: [], rules: warning }]))).toEqual([]);
        expect(
            findSizeCeilingViolations({ baselineFiles: [], ceilings: {}, exemptFiles: [], lineCount: () => 0 })
        ).toEqual([]);
    });
    it.each([
        config([], { complexity: 'warn' }),
        config([], { 'eslint/complexity': 'warn' }),
        config([{ files: ['a.ts'], rules: { 'eslint/complexity': 'warn' } }]),
        config([{ files: ['**/*.ts'], rules: warning }]),
        config([{ files: ['src/[ab].ts'], rules: warning }]),
        config([{ files: ['src/\\file.ts'], rules: warning }]),
        config([{ files: ['a.ts'], rules: { complexity: 'warn' } }]),
        config([{ files: ['a.ts'], excludeFiles: ['a.ts'], rules: warning }]),
        config([
            { files: ['a.ts'], rules: warning },
            { files: ['b.ts'], rules: warning },
        ]),
        '{}',
        JSON.stringify({ rules: {}, overrides: [], extends: './other.json' }),
    ])('rejects unsupported or ambiguous warning scope', (text) => {
        expect(() => parseNativeSizeBaseline(text)).toThrow();
    });
});

describe('live Rust size-ceiling ledger', () => {
    it('has zero findings on the repository and baselines parameter_registry.rs', { timeout: 30_000 }, () => {
        expect(findRecordedRustSizeCeilingFindings(repoRoot)).toEqual([]);
        const ceilings = readRustSizeCeilings(repoRoot);
        expect(ceilings['crates/daw-dsp/src/proof/parameter_registry.rs']).toBeGreaterThan(600);
    });
});

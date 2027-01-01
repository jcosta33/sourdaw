/**
 * Per-file production line ceilings for Rust crates under `crates/`. Counts newline-delimited lines
 * excluding inline `#[cfg(test)] mod ... { ... }` blocks, enforces the 600-line floor for unbaselined
 * files and recorded ceilings in `scripts/rustSizeCeilings.json`, and refuses new entries or raised
 * ceilings against the comparison base.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    expectedSizeCeiling,
    listUnreadableCeilingLines,
    listWrittenCeilingKeys,
    SIZE_CEILING_FLOOR,
    SIZE_CEILING_HEADROOM,
    SIZE_CEILING_SLACK,
} from './lintSizeCeilings.ts';

export const RUST_SIZE_CEILINGS_PATH = 'scripts/rustSizeCeilings.json';
export const RUST_CRATES_ROOT = 'crates';

const SKIPPED_DIRECTORIES = new Set(['target', 'node_modules']);
const CHARACTER_LITERAL = /^'(?:[^'\\\r\n]|\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|['"\\nrt0]))'/u;
const LIFETIME = /^'(?:r#[_\p{XID_Start}][_\p{XID_Continue}]*|[_\p{XID_Start}][_\p{XID_Continue}]*)/u;
const RAW_IDENTIFIER = /^r#[_\p{XID_Start}][_\p{XID_Continue}]*/u;
const RAW_STRING_START = /^(?:br|cr|r)(#*)"/u;
const IDENTIFIER = /^[_\p{XID_Start}][_\p{XID_Continue}]*/u;
const WHITESPACE = /^\s+/u;
const IDENT_CONTINUE = /[_\p{XID_Continue}]/u;

type LexState =
    | { kind: 'code' }
    | { kind: 'block'; depth: number }
    | { kind: 'string' }
    | { kind: 'raw'; hashes: number };
type Token = { kind: 'ident' | 'punct' | 'other'; text: string; line: number };
type Stage = 'idle' | 'hash' | 'attr' | 'cfg' | 'pub' | 'scope' | 'scoped' | 'mod' | 'name' | 'body';
type SpanStart = { line: number; token: number };
type Tracker = { stage: Stage; cfg: SpanStart | null; depth: number; attr: string[]; mod: SpanStart };
type ExclusionSpan = { tokens: Token[]; excludedTokenCount: number[]; inExcludedSpan: boolean[] };

/** Whether `path` is a measured Rust production source under `crates/`. */
export function isMeasuredRustProductionPath(path: string): boolean {
    if (!path.startsWith(`${RUST_CRATES_ROOT}/`) || !path.endsWith('.rs')) {
        return false;
    }
    const segments = path.split('/');
    const fileName = segments.at(-1) ?? '';
    const nonProdDir = segments
        .slice(0, -1)
        .some((seg) => seg === 'tests' || seg === 'benches' || seg === 'examples' || seg.endsWith('_tests'));
    return !nonProdDir && fileName !== 'tests.rs' && !fileName.endsWith('_tests.rs') && !fileName.endsWith('_test.rs');
}

/** Whether a change to `path` requires running the Rust size-ceiling check. */
export function isRustSizeCeilingTriggerPath(path: string): boolean {
    return (
        (path.startsWith(`${RUST_CRATES_ROOT}/`) && path.endsWith('.rs')) ||
        path === RUST_SIZE_CEILINGS_PATH ||
        path === 'scripts/rustSizeCeilings.ts'
    );
}

function advanceNonCodeState(
    line: string,
    startCol: number,
    state: Exclude<LexState, { kind: 'code' }>
): { col: number; state: LexState } {
    let col = startCol;
    if (state.kind === 'raw') {
        const closing = `"${'#'.repeat(state.hashes)}`;
        const closeAt = line.indexOf(closing, col);
        if (closeAt === -1) {
            return { col: line.length, state };
        }
        return { col: closeAt + closing.length, state: { kind: 'code' } };
    }
    if (state.kind === 'string') {
        while (col < line.length) {
            if (line[col] === '\\') {
                col += 2;
            } else if (line[col] === '"') {
                return { col: col + 1, state: { kind: 'code' } };
            } else {
                col += 1;
            }
        }
        return { col, state };
    }
    let depth = state.depth;
    while (col < line.length) {
        if (line.startsWith('/*', col)) {
            depth += 1;
            col += 2;
        } else if (line.startsWith('*/', col)) {
            depth -= 1;
            col += 2;
            if (depth === 0) {
                return { col, state: { kind: 'code' } };
            }
        } else {
            col += 1;
        }
    }
    return { col, state: { kind: 'block', depth } };
}

function readCodeStep(
    line: string,
    col: number,
    lineIndex: number
): { col: number; nextState?: LexState; token?: Token } {
    const rest = line.slice(col);
    const space = WHITESPACE.exec(rest);
    if (space !== null) {
        return { col: col + space[0].length };
    }
    if (rest.startsWith('//')) {
        return { col: line.length };
    }
    if (rest.startsWith('/*')) {
        return { col: col + 2, nextState: { kind: 'block', depth: 1 } };
    }
    if (!(col > 0 && IDENT_CONTINUE.test(line[col - 1] ?? ''))) {
        const byteChar = rest.startsWith("b'") ? CHARACTER_LITERAL.exec(rest.slice(1)) : null;
        if (byteChar !== null) {
            return { col: col + 1 + byteChar[0].length, token: { kind: 'other', text: 'bchar', line: lineIndex } };
        }
        const rawIdent = RAW_IDENTIFIER.exec(rest);
        if (rawIdent !== null) {
            return { col: col + rawIdent[0].length, token: { kind: 'ident', text: rawIdent[0], line: lineIndex } };
        }
        const rawStart = RAW_STRING_START.exec(rest);
        if (rawStart?.[1] !== undefined) {
            return {
                col: col + rawStart[0].length,
                nextState: { kind: 'raw', hashes: rawStart[1].length },
                token: { kind: 'other', text: 'raw', line: lineIndex },
            };
        }
    }
    const charLiteral = CHARACTER_LITERAL.exec(rest);
    if (charLiteral !== null) {
        return { col: col + charLiteral[0].length, token: { kind: 'other', text: 'char', line: lineIndex } };
    }
    if (rest[0] === "'") {
        const lifetime = LIFETIME.exec(rest);
        const len = lifetime === null ? 1 : lifetime[0].length;
        return { col: col + len, token: { kind: 'other', text: 'lifetime', line: lineIndex } };
    }
    if (rest[0] === '"') {
        const token: Token = { kind: 'other', text: 'string', line: lineIndex };
        return { col: col + 1, nextState: { kind: 'string' }, token };
    }
    const ident = IDENTIFIER.exec(rest);
    if (ident !== null) {
        return { col: col + ident[0].length, token: { kind: 'ident', text: ident[0], line: lineIndex } };
    }
    return { col: col + 1, token: { kind: 'punct', text: rest[0] ?? '', line: lineIndex } };
}

function scanLexedRustTokens(lines: readonly string[], onToken: (token: Token) => void): void {
    let state: LexState = { kind: 'code' };
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex] ?? '';
        let col = 0;
        while (col < line.length) {
            if (state.kind !== 'code') {
                const next = advanceNonCodeState(line, col, state);
                col = next.col;
                state = next.state;
                continue;
            }
            const step = readCodeStep(line, col, lineIndex);
            col = step.col;
            if (step.nextState !== undefined) {
                state = step.nextState;
            }
            if (step.token !== undefined) {
                onToken(step.token);
            }
        }
    }
}

function startOrReset(tracker: Tracker, token: Token, tokenIndex: number): void {
    if (token.kind === 'punct' && token.text === '#') {
        tracker.mod = { line: token.line, token: tokenIndex };
        tracker.stage = 'hash';
        return;
    }
    tracker.cfg = null;
    tracker.stage = 'idle';
}

function stepAttrBody(tracker: Tracker, token: Token): void {
    if (token.kind === 'punct' && token.text === '[') {
        tracker.depth += 1;
        tracker.attr.push('[');
        return;
    }
    if (token.kind !== 'punct' || token.text !== ']') {
        tracker.attr.push(token.text);
        return;
    }
    tracker.depth -= 1;
    if (tracker.depth > 0) {
        tracker.attr.push(']');
    } else if (tracker.cfg !== null) {
        tracker.stage = 'cfg';
    } else if (tracker.attr.join(' ') === 'cfg ( test )') {
        tracker.cfg = { line: tracker.mod.line, token: tracker.mod.token };
        tracker.stage = 'cfg';
    } else {
        tracker.stage = 'idle';
    }
}

function stepModHeader(tracker: Tracker, token: Token, tokenIndex: number): void {
    if (tracker.stage === 'cfg' && token.kind === 'ident' && token.text === 'pub') {
        tracker.stage = 'pub';
    } else if (tracker.stage === 'pub' && token.kind === 'punct' && token.text === '(') {
        tracker.depth = 1;
        tracker.stage = 'scope';
    } else if (
        (tracker.stage === 'cfg' || tracker.stage === 'pub' || tracker.stage === 'scoped') &&
        token.kind === 'ident' &&
        token.text === 'mod'
    ) {
        tracker.stage = 'mod';
    } else if (tracker.stage === 'mod' && token.kind === 'ident') {
        tracker.stage = 'name';
    } else if (tracker.stage === 'name' && token.kind === 'punct' && token.text === '{') {
        tracker.depth = 1;
        tracker.mod = tracker.cfg ?? { line: token.line, token: tokenIndex };
        tracker.cfg = null;
        tracker.stage = 'body';
    } else {
        startOrReset(tracker, token, tokenIndex);
    }
}

function markExcludedSpan(span: ExclusionSpan, start: SpanStart, endLine: number, endToken: number): void {
    span.inExcludedSpan.fill(true, start.line, endLine + 1);
    for (let idx = start.token; idx <= endToken; idx += 1) {
        const spanToken = span.tokens[idx];
        if (spanToken !== undefined) {
            span.excludedTokenCount[spanToken.line] = (span.excludedTokenCount[spanToken.line] ?? 0) + 1;
        }
    }
}

function stepTracker(tracker: Tracker, token: Token, tokenIndex: number, span: ExclusionSpan): void {
    if (tracker.stage === 'body') {
        if (token.kind === 'punct' && token.text === '{') {
            tracker.depth += 1;
        } else if (token.kind === 'punct' && token.text === '}') {
            tracker.depth -= 1;
            if (tracker.depth === 0) {
                markExcludedSpan(span, tracker.mod, token.line, tokenIndex);
                tracker.stage = 'idle';
            }
        }
        return;
    }
    if (tracker.stage === 'idle') {
        startOrReset(tracker, token, tokenIndex);
    } else if (tracker.stage === 'hash') {
        if (token.kind === 'punct' && token.text === '[') {
            tracker.depth = 1;
            tracker.attr = [];
            tracker.stage = 'attr';
        } else {
            startOrReset(tracker, token, tokenIndex);
        }
    } else if (tracker.stage === 'attr') {
        stepAttrBody(tracker, token);
    } else if (tracker.stage === 'scope') {
        if (token.kind === 'punct' && token.text === '(') {
            tracker.depth += 1;
        } else if (token.kind === 'punct' && token.text === ')') {
            tracker.depth -= 1;
            if (tracker.depth === 0) {
                tracker.stage = 'scoped';
            }
        }
    } else {
        stepModHeader(tracker, token, tokenIndex);
    }
}

/** Counts newline-based production lines excluding inline `#[cfg(test)] mod ... { ... }` blocks. */
export function countRustProductionLines(path: string, source: string): number {
    const normalized = source.replace(/^\uFEFF/u, '');
    if (normalized === '') {
        return 0;
    }
    const lines = normalized.split(/\r\n|\n/u);
    if (lines.at(-1) === '') {
        lines.pop();
    }
    const tokens: Token[] = [];
    const lineTokenCount = Array.from({ length: lines.length }, () => 0);
    const span: ExclusionSpan = {
        tokens,
        excludedTokenCount: Array.from({ length: lines.length }, () => 0),
        inExcludedSpan: Array.from({ length: lines.length }, () => false),
    };
    const tracker: Tracker = { stage: 'idle', cfg: null, depth: 0, attr: [], mod: { line: 0, token: 0 } };
    scanLexedRustTokens(lines, (token) => {
        const tokenIndex = tokens.length;
        tokens.push(token);
        lineTokenCount[token.line] = (lineTokenCount[token.line] ?? 0) + 1;
        stepTracker(tracker, token, tokenIndex, span);
    });
    if (tracker.stage === 'body') {
        throw new Error(`${path}: unclosed #[cfg(test)] module.`);
    }
    return lines.filter(
        (_, i) => !(span.inExcludedSpan[i] === true && span.excludedTokenCount[i] === lineTokenCount[i])
    ).length;
}

/** Lists sorted repo-relative POSIX paths of measured Rust production files under `crates/`. */
export function listRustProductionFiles(repoRoot: string): string[] {
    const cratesDir = resolve(repoRoot, RUST_CRATES_ROOT);
    if (!existsSync(cratesDir)) {
        return [];
    }
    const collected: string[] = [];
    const walk = (dirPath: string, prefix: string) => {
        for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
            const relPath = posix.join(prefix, entry.name);
            if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_DIRECTORIES.has(entry.name)) {
                walk(resolve(dirPath, entry.name), relPath);
            } else if (entry.isFile() && isMeasuredRustProductionPath(relPath)) {
                collected.push(relPath);
            }
        }
    };
    walk(cratesDir, RUST_CRATES_ROOT);
    return collected.sort();
}

function isCeilingRecord(value: unknown): value is Record<string, number> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    return Object.values(value).every((entry) => typeof entry === 'number');
}

/** Parses `scripts/rustSizeCeilings.json` text and verifies its shape. */
export function parseRustSizeCeilingsText(text: string): Record<string, number> {
    const parsed: unknown = JSON.parse(text);
    if (!isCeilingRecord(parsed)) {
        throw new Error(`${RUST_SIZE_CEILINGS_PATH} must be one flat object mapping each path to a number.`);
    }
    return parsed;
}

/** Reads `scripts/rustSizeCeilings.json` from `repoRoot`. */
export function readRustSizeCeilings(repoRoot: string): Record<string, number> {
    return parseRustSizeCeilingsText(readFileSync(resolve(repoRoot, RUST_SIZE_CEILINGS_PATH), 'utf8'));
}

export type RustSizeCeilingViolation =
    | { kind: 'over-floor'; path: string; lines: number }
    | { kind: 'over-ceiling'; path: string; lines: number; ceiling: number }
    | { kind: 'stale-ceiling'; path: string; lines: number; ceiling: number }
    | { kind: 'unneeded-ceiling'; path: string; lines: number }
    | { kind: 'below-floor'; path: string; ceiling: number }
    | { kind: 'non-production-ceiling'; path: string }
    | { kind: 'missing-file-ceiling'; path: string };

export type RustSizeCeilingInputs = {
    productionFiles: readonly string[];
    ceilings: Readonly<Record<string, number>>;
    lineCount: (path: string) => number;
};

function checkProductionFile(path: string, inputs: RustSizeCeilingInputs): RustSizeCeilingViolation | undefined {
    const ceiling = Object.hasOwn(inputs.ceilings, path) ? inputs.ceilings[path] : undefined;
    const lines = inputs.lineCount(path);
    if (ceiling === undefined) {
        return lines > SIZE_CEILING_FLOOR ? { kind: 'over-floor', path, lines } : undefined;
    }
    if (!Number.isSafeInteger(ceiling) || ceiling < SIZE_CEILING_FLOOR) {
        return { kind: 'below-floor', path, ceiling };
    }
    if (lines <= SIZE_CEILING_FLOOR) {
        return { kind: 'unneeded-ceiling', path, lines };
    }
    if (lines > ceiling) {
        return { kind: 'over-ceiling', path, lines, ceiling };
    }
    if (ceiling - expectedSizeCeiling(lines) > SIZE_CEILING_SLACK) {
        return { kind: 'stale-ceiling', path, lines, ceiling };
    }
    return undefined;
}

/** Computes every disagreement between measured Rust production files and recorded ceilings. */
export function findRustSizeCeilingViolations(inputs: RustSizeCeilingInputs): RustSizeCeilingViolation[] {
    const productionSet = new Set(inputs.productionFiles);
    const fileViolations = inputs.productionFiles.flatMap((path) => checkProductionFile(path, inputs) ?? []);
    const strayCeilings = Object.keys(inputs.ceilings).flatMap((path): RustSizeCeilingViolation[] => {
        if (!isMeasuredRustProductionPath(path)) {
            return [{ kind: 'non-production-ceiling', path }];
        }
        return productionSet.has(path) ? [] : [{ kind: 'missing-file-ceiling', path }];
    });
    return [...fileViolations, ...strayCeilings];
}

/** Formats one Rust size-ceiling violation into an actionable error message. */
export function describeRustSizeCeilingViolation(violation: RustSizeCeilingViolation): string {
    switch (violation.kind) {
        case 'over-floor':
            return `${violation.path}: ${violation.lines} production lines exceeds the ${SIZE_CEILING_FLOOR}-line limit by ${violation.lines - SIZE_CEILING_FLOOR}; split into a smaller module (new files are never added to ${RUST_SIZE_CEILINGS_PATH}).`;
        case 'over-ceiling':
            return `${violation.path}: ${violation.lines} production lines exceeds its ceiling of ${violation.ceiling} by ${violation.lines - violation.ceiling}; move code into a smaller module until it has at most ${violation.ceiling} production lines. Ceilings are never raised (even if another PR also grew this file on main, code must move out).`;
        case 'stale-ceiling':
            return `${violation.path}: ceiling ${violation.ceiling} sits more than ${SIZE_CEILING_SLACK} above ${expectedSizeCeiling(violation.lines)}, the ceiling its ${violation.lines} production lines earn; lower it to ${expectedSizeCeiling(violation.lines)} in ${RUST_SIZE_CEILINGS_PATH}.`;
        case 'unneeded-ceiling':
            return `${violation.path}: has ${violation.lines} production lines (within the ${SIZE_CEILING_FLOOR}-line limit); remove its entry from ${RUST_SIZE_CEILINGS_PATH}.`;
        case 'below-floor':
            return `${violation.path}: ceiling ${violation.ceiling} is not a whole number of at least ${SIZE_CEILING_FLOOR}; record the ceiling the file's length earns: its production line count plus ${SIZE_CEILING_HEADROOM} when over ${SIZE_CEILING_FLOOR} lines, else ${SIZE_CEILING_FLOOR}.`;
        case 'non-production-ceiling':
            return `${violation.path}: is not a measured Rust production path; remove its entry from ${RUST_SIZE_CEILINGS_PATH}.`;
        case 'missing-file-ceiling':
            return `${violation.path}: listed in ${RUST_SIZE_CEILINGS_PATH} but missing on disk; remove the entry.`;
        default: {
            const unreachable: never = violation;
            throw new Error(`unhandled Rust size ceiling violation: ${JSON.stringify(unreachable)}`);
        }
    }
}

function checkRustCeilingsFileIntegrity(repoRoot: string): { findings: string[]; ceilings: Record<string, number> } {
    const text = readFileSync(resolve(repoRoot, RUST_SIZE_CEILINGS_PATH), 'utf8');
    const findings = listUnreadableCeilingLines(text).map(
        (line) => `${RUST_SIZE_CEILINGS_PATH}: unreadable ceiling line ${JSON.stringify(line)}.`
    );
    const ceilings = parseRustSizeCeilingsText(text);
    const written = listWrittenCeilingKeys(text);
    const parsedKeys = Object.keys(ceilings);
    if (written.length !== parsedKeys.length || !written.every((key, index) => key === parsedKeys[index])) {
        findings.push(
            `${RUST_SIZE_CEILINGS_PATH}: written keys do not match parsed JSON keys; keep one plain "path": number entry per line.`
        );
    }
    for (const key of new Set(written.filter((item, index) => written.indexOf(item) !== index))) {
        findings.push(`${key}: duplicate key in ${RUST_SIZE_CEILINGS_PATH}; keep each ceiling once.`);
    }
    const sorted = [...written].sort();
    if (!written.every((key, index) => key === sorted[index])) {
        findings.push(`${RUST_SIZE_CEILINGS_PATH}: ceiling keys must be sorted.`);
    }
    return { findings, ceilings };
}

/** Checks the live checkout's Rust production files and `scripts/rustSizeCeilings.json`. */
export function findRecordedRustSizeCeilingFindings(repoRoot: string): string[] {
    const hasCrates = existsSync(resolve(repoRoot, RUST_CRATES_ROOT));
    const hasCeilings = existsSync(resolve(repoRoot, RUST_SIZE_CEILINGS_PATH));
    if (!hasCrates && !hasCeilings) {
        return [];
    }
    if (!hasCeilings) {
        return [`${RUST_SIZE_CEILINGS_PATH}: missing Rust size ceilings file.`];
    }
    const recorded = checkRustCeilingsFileIntegrity(repoRoot);
    const productionFiles = listRustProductionFiles(repoRoot);
    const violations = findRustSizeCeilingViolations({
        productionFiles,
        ceilings: recorded.ceilings,
        lineCount: (path) => countRustProductionLines(path, readFileSync(resolve(repoRoot, path), 'utf8')),
    });
    return [...recorded.findings, ...violations.map(describeRustSizeCeilingViolation)];
}

export type RustSizeBaselineGrowth = {
    addedCeilingKeys: string[];
    raisedCeilings: { path: string; from: number; to: number }[];
    removedOverFloorKeys: string[];
};

/** Computes additions, raises, and over-floor removals in `scripts/rustSizeCeilings.json`. */
export function findRustSizeBaselineGrowth(
    baseCeilings: Readonly<Record<string, number>>,
    headCeilings: Readonly<Record<string, number>>,
    headLinesByPath?: Readonly<Record<string, number>>
): RustSizeBaselineGrowth {
    const headKeys = Object.keys(headCeilings);
    const addedCeilingKeys = headKeys.filter((path) => !Object.hasOwn(baseCeilings, path));
    const raisedCeilings = headKeys.flatMap((path) => {
        const from = Object.hasOwn(baseCeilings, path) ? baseCeilings[path] : undefined;
        const to = headCeilings[path];
        return from !== undefined && to !== undefined && to > from ? [{ path, from, to }] : [];
    });
    const removedOverFloorKeys: string[] = [];
    if (headLinesByPath !== undefined) {
        for (const path of Object.keys(baseCeilings)) {
            const lines = headLinesByPath[path];
            if (lines !== undefined && lines > SIZE_CEILING_FLOOR && !Object.hasOwn(headCeilings, path)) {
                removedOverFloorKeys.push(path);
            }
        }
    }
    return { addedCeilingKeys, raisedCeilings, removedOverFloorKeys };
}

/** Formats baseline growth findings in `scripts/rustSizeCeilings.json`. */
export function describeRustSizeBaselineGrowth(growth: RustSizeBaselineGrowth): string[] {
    return [
        ...growth.addedCeilingKeys.map(
            (path) =>
                `${path}: new ceiling in ${RUST_SIZE_CEILINGS_PATH}; no file is ever added to ${RUST_SIZE_CEILINGS_PATH}.`
        ),
        ...growth.raisedCeilings.map(
            ({ path, from, to }) =>
                `${path}: ceiling raised from ${from} to ${to} in ${RUST_SIZE_CEILINGS_PATH}; ceilings are never raised.`
        ),
        ...growth.removedOverFloorKeys.map(
            (path) =>
                `${path}: ceiling removed from ${RUST_SIZE_CEILINGS_PATH} while still over ${SIZE_CEILING_FLOOR} production lines.`
        ),
    ];
}

function git(root: string, args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

/** Compares head `scripts/rustSizeCeilings.json` against `comparisonBase`. */
export function rustSizeBaselineFindings(repoRoot: string, comparisonBase: string): string[] {
    const headExists = existsSync(resolve(repoRoot, RUST_SIZE_CEILINGS_PATH));
    const headCeilings = headExists ? readRustSizeCeilings(repoRoot) : {};
    const hasBaseCeilings =
        git(repoRoot, ['ls-tree', '--name-only', comparisonBase, '--', RUST_SIZE_CEILINGS_PATH]).trim() !== '';
    if (!hasBaseCeilings) {
        if (!headExists) {
            return [];
        }
        const basePaths = new Set(
            git(repoRoot, ['ls-tree', '-r', '--name-only', '-z', comparisonBase]).split('\0').filter(Boolean)
        );
        return Object.keys(headCeilings)
            .filter((path) => !basePaths.has(path))
            .map((path) => `${path}: cannot seed a Rust size ceiling for a path absent at the merge base.`);
    }
    const baseCeilings = parseRustSizeCeilingsText(
        git(repoRoot, ['show', `${comparisonBase}:${RUST_SIZE_CEILINGS_PATH}`])
    );
    return describeRustSizeBaselineGrowth(findRustSizeBaselineGrowth(baseCeilings, headCeilings));
}

function runCli(argv: readonly string[]): number {
    const root = process.cwd();
    const baseIndex = argv.indexOf('--base');
    let base: string | undefined;
    if (baseIndex !== -1) {
        base = argv[baseIndex + 1];
        if (!base) {
            throw new Error('--base requires a commit argument.');
        }
    }
    const findings: string[] = [];
    if (base !== undefined) {
        findings.push(...rustSizeBaselineFindings(root, base));
    }
    findings.push(...findRecordedRustSizeCeilingFindings(root));
    if (findings.length > 0) {
        process.stderr.write(`${findings.join('\n')}\n`);
        return 1;
    }
    process.stdout.write('Rust production files are within their size ceilings.\n');
    return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    try {
        process.exitCode = runCli(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}

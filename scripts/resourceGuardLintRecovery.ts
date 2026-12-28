import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

import { FILTER_ESLINT_TARGETS_FLAG } from './lintTargets.ts';
import { canonicalPath, containsPath } from './prContract.ts';

import type { GuardFailureReceipt } from './guardFailureReceipt.ts';

const QUALITY_CONFIG = '.oxlint-quality.json';

const PNPM_PREFIX_MARKERS = [
    'node_modules',
    'package.json',
    'package.json5',
    'package.yaml',
    'pnpm-workspace.yaml',
] as const;

const REJECTED_PNPM_VALUE_FLAGS = new Set(['-C', '--dir', '-F', '--filter', '--filter-prod']);
const REJECTED_PNPM_EQUALS_PREFIXES = ['-C=', '--dir=', '-F=', '--filter=', '--filter-prod='] as const;
const SAFE_PNPM_VALUE_FLAGS = new Set(['--reporter', '--loglevel']);
const SAFE_PNPM_BOOLEAN_FLAGS = new Set(['--silent', '-s', '--stream', '-w', '--workspace-root']);

const INERT_OXLINT_VALUE_FLAGS = new Set(['--threads', '-f', '--format']);
const INERT_OXLINT_VALUE_PREFIXES = ['--threads=', '-f=', '--format='] as const;
const INERT_OXLINT_BOOLEAN_FLAGS = new Set([
    '--disable-nested-config',
    '--no-error-on-unmatched-pattern',
    '--quiet',
    '--silent',
    '--type-aware',
]);

export type LintTargetReplacement = {
    oldTarget: string;
    newTarget: string;
};

export type ParsedRawQualityOxlintCommand = {
    targets: string[];
};

export type ResolvedRecoveryLintCommand = {
    command: string;
    args: string[];
    translatedFromRawQualityOxlint: boolean;
};

export function parseLintTargetReplacement(value: string | undefined): LintTargetReplacement {
    const separator = value?.indexOf('=') ?? -1;
    if (value === undefined || separator <= 0 || separator === value.length - 1) {
        throw new Error('--replace-lint-target requires OLD=NEW');
    }
    return {
        oldTarget: value.slice(0, separator),
        newTarget: value.slice(separator + 1),
    };
}

export function hasTraversal(path: string): boolean {
    return path.split(/[\\/]/).includes('..');
}

export function hasGlob(path: string): boolean {
    return /[*?[\]{}]/.test(path);
}

export function assertRecoveryTargetShape(target: string, label: 'OLD' | 'NEW'): void {
    if (target.startsWith('-')) {
        throw new Error(`--replace-lint-target ${label} cannot be a flag`);
    }
    if (hasGlob(target)) {
        throw new Error(`--replace-lint-target ${label} cannot be a glob`);
    }
    if (hasTraversal(target)) {
        throw new Error(`--replace-lint-target ${label} cannot contain path traversal`);
    }
}

function findPnpmPackageDirectory(cwd: string, laneRoot: string): { directory: string } | { error: string } {
    const canonicalLaneRoot = realpathSync(laneRoot);
    let currentDirectory = realpathSync(cwd);

    while (basename(currentDirectory) === 'node_modules' && currentDirectory !== canonicalLaneRoot) {
        currentDirectory = dirname(currentDirectory);
    }

    while (containsPath(canonicalLaneRoot, currentDirectory)) {
        const directoryEntries = new Set(readdirSync(currentDirectory));
        const prefixMarkers = PNPM_PREFIX_MARKERS.filter((marker) => directoryEntries.has(marker));
        if (prefixMarkers.length > 0) {
            if (!directoryEntries.has('package.json')) {
                return {
                    error: `--replace-lint-target cannot validate pnpm package owner from prefix marker: ${prefixMarkers.join(', ')}`,
                };
            }
            try {
                if (statSync(join(currentDirectory, 'package.json')).isFile()) {
                    return { directory: currentDirectory };
                }
            } catch {
                return { error: '--replace-lint-target found a pnpm package manifest that is not a regular file' };
            }
            return { error: '--replace-lint-target found a pnpm package manifest that is not a regular file' };
        }
        if (currentDirectory === canonicalLaneRoot) {
            break;
        }
        currentDirectory = dirname(currentDirectory);
    }

    return { error: '--replace-lint-target cannot resolve the pnpm package directory from the recorded cwd' };
}

export function resolvePnpmPackageDirectory(cwd: string, laneRoot: string): string {
    const resolved = findPnpmPackageDirectory(cwd, laneRoot);
    if ('error' in resolved) {
        throw new Error(resolved.error);
    }
    return resolved.directory;
}

function tryResolvePnpmPackageDirectory(cwd: string, laneRoot: string): string | undefined {
    const resolved = findPnpmPackageDirectory(cwd, laneRoot);
    return 'directory' in resolved ? resolved.directory : undefined;
}

function skipSafePnpmFlags(args: readonly string[]): number | undefined {
    let index = 0;
    while (index < args.length) {
        const arg = args[index];
        if (arg === undefined || arg === '--') {
            return undefined;
        }
        if (REJECTED_PNPM_VALUE_FLAGS.has(arg) || REJECTED_PNPM_EQUALS_PREFIXES.some((p) => arg.startsWith(p))) {
            return undefined;
        }
        if (SAFE_PNPM_VALUE_FLAGS.has(arg)) {
            if (index + 1 >= args.length) {
                return undefined;
            }
            index += 2;
            continue;
        }
        if (arg.startsWith('--reporter=') || arg.startsWith('--loglevel=') || SAFE_PNPM_BOOLEAN_FLAGS.has(arg)) {
            index += 1;
            continue;
        }
        if (arg.startsWith('-')) {
            return undefined;
        }
        return index;
    }
    return undefined;
}

function extractRawOxlintArgs(command: string, args: readonly string[]): readonly string[] | undefined {
    if (command === 'oxlint') {
        return args;
    }
    if (command !== 'pnpm') {
        return undefined;
    }

    const subIndex = skipSafePnpmFlags(args);
    if (subIndex === undefined) {
        return undefined;
    }

    const sub = args[subIndex];
    if (sub === 'exec') {
        let execIndex = subIndex + 1;
        if (args[execIndex] === '--') {
            execIndex += 1;
        }
        if (args[execIndex] !== 'oxlint') {
            return undefined;
        }
        return args.slice(execIndex + 1);
    }
    if (sub === 'oxlint') {
        return args.slice(subIndex + 1);
    }
    return undefined;
}

function canonicalizePathCheckingAncestors(targetPath: string): string {
    const absolute = resolve(targetPath);
    if (existsSync(absolute)) {
        return realpathSync(absolute);
    }
    const trailing: string[] = [];
    let current = absolute;
    while (!existsSync(current)) {
        const parent = dirname(current);
        if (parent === current) {
            return absolute;
        }
        trailing.unshift(basename(current));
        current = parent;
    }
    return join(realpathSync(current), ...trailing);
}

function parseValueFlag(
    arg: string,
    nextArg: string | undefined,
    valueFlags: ReadonlySet<string>,
    equalsPrefixes: readonly string[]
): { value: string; advance: number } | null | undefined {
    if (valueFlags.has(arg)) {
        return nextArg === undefined || nextArg.length === 0 ? null : { value: nextArg, advance: 1 };
    }
    for (const prefix of equalsPrefixes) {
        if (arg.startsWith(prefix)) {
            const value = arg.slice(prefix.length);
            return value.length === 0 ? null : { value, advance: 0 };
        }
    }
    return undefined;
}

const OXLINT_CONFIG_VALUE_FLAGS = new Set(['--config', '-c']);
const OXLINT_CONFIG_EQUALS_PREFIXES = ['--config=', '-c='] as const;

function parseRawOxlintArgs(oxlintArgs: readonly string[]): { configValues: string[]; targets: string[] } | undefined {
    const configValues: string[] = [];
    const targets: string[] = [];
    let afterDoubleDash = false;

    for (let index = 0; index < oxlintArgs.length; index += 1) {
        const arg = oxlintArgs[index];
        if (arg === undefined) {
            return undefined;
        }
        if (afterDoubleDash) {
            targets.push(arg);
            continue;
        }
        if (arg === '--') {
            afterDoubleDash = true;
            continue;
        }
        const configFlag = parseValueFlag(
            arg,
            oxlintArgs[index + 1],
            OXLINT_CONFIG_VALUE_FLAGS,
            OXLINT_CONFIG_EQUALS_PREFIXES
        );
        if (configFlag === null) {
            return undefined;
        }
        if (configFlag !== undefined) {
            configValues.push(configFlag.value);
            index += configFlag.advance;
            continue;
        }
        const inertValueFlag = parseValueFlag(
            arg,
            oxlintArgs[index + 1],
            INERT_OXLINT_VALUE_FLAGS,
            INERT_OXLINT_VALUE_PREFIXES
        );
        if (inertValueFlag === null) {
            return undefined;
        }
        if (inertValueFlag !== undefined) {
            index += inertValueFlag.advance;
            continue;
        }
        if (INERT_OXLINT_BOOLEAN_FLAGS.has(arg)) {
            continue;
        }
        if (arg.startsWith('-')) {
            return undefined;
        }
        targets.push(arg);
    }

    return { configValues, targets };
}

export function parseRawQualityOxlintCommand(input: {
    command: string;
    args: readonly string[];
    cwd: string;
    laneRoot: string;
}): ParsedRawQualityOxlintCommand | undefined {
    const oxlintArgs = extractRawOxlintArgs(input.command, input.args);
    if (oxlintArgs === undefined) {
        return undefined;
    }

    const canonicalLaneRoot = canonicalizePathCheckingAncestors(input.laneRoot);
    const canonicalCwd = canonicalizePathCheckingAncestors(input.cwd);
    if (!containsPath(canonicalLaneRoot, canonicalCwd)) {
        return undefined;
    }

    const parsed = parseRawOxlintArgs(oxlintArgs);
    if (parsed === undefined || parsed.configValues.length === 0) {
        return undefined;
    }

    const expectedQualityConfig = canonicalizePathCheckingAncestors(join(canonicalLaneRoot, QUALITY_CONFIG));
    const hasInvalidConfig = parsed.configValues.some(
        (value) => canonicalizePathCheckingAncestors(resolve(canonicalCwd, value)) !== expectedQualityConfig
    );
    const hasInvalidTarget = parsed.targets.some(
        (target) =>
            target.length === 0 ||
            hasGlob(target) ||
            hasTraversal(target) ||
            !containsPath(canonicalLaneRoot, canonicalizePathCheckingAncestors(resolve(canonicalCwd, target)))
    );
    if (hasInvalidConfig || hasInvalidTarget) {
        return undefined;
    }

    return { targets: parsed.targets };
}

function applyLintTargetReplacements(input: {
    targets: readonly { argument: string; index: number }[];
    replacements: readonly LintTargetReplacement[];
    targetDirectory: string;
    laneRoot: string;
}): Map<number, LintTargetReplacement> {
    const replacementsByIndex = new Map<number, LintTargetReplacement>();
    const seenOldTargets = new Set<string>();
    const seenNewTargets = new Set<string>();

    for (const replacement of input.replacements) {
        assertRecoveryTargetShape(replacement.oldTarget, 'OLD');
        assertRecoveryTargetShape(replacement.newTarget, 'NEW');
        const oldPath = resolve(input.targetDirectory, replacement.oldTarget);
        if (!containsPath(input.laneRoot, oldPath)) {
            throw new Error(`--replace-lint-target OLD is outside the author lane: ${replacement.oldTarget}`);
        }
        if (seenOldTargets.has(oldPath)) {
            throw new Error(`--replace-lint-target repeats OLD: ${replacement.oldTarget}`);
        }
        seenOldTargets.add(oldPath);

        const recordedMatches = input.targets.filter(({ argument }) => argument === replacement.oldTarget);
        const [recordedMatch] = recordedMatches;
        if (recordedMatches.length !== 1 || recordedMatch === undefined) {
            throw new Error(
                `--replace-lint-target OLD must match exactly one recorded lint file target: ${replacement.oldTarget}`
            );
        }
        if (existsSync(oldPath)) {
            throw new Error(`--replace-lint-target OLD still exists: ${replacement.oldTarget}`);
        }

        const oldExtension = extname(replacement.oldTarget);
        const newExtension = extname(replacement.newTarget);
        if (oldExtension === '' || oldExtension !== newExtension) {
            throw new Error(
                `--replace-lint-target requires the same source extension: ${replacement.oldTarget} -> ${replacement.newTarget}`
            );
        }

        const newPath = resolve(input.targetDirectory, replacement.newTarget);
        let canonicalNewPath: string;
        try {
            canonicalNewPath = realpathSync(newPath);
        } catch {
            throw new Error(`--replace-lint-target NEW must be an existing regular file: ${replacement.newTarget}`);
        }
        if (!containsPath(input.laneRoot, canonicalNewPath) || !statSync(canonicalNewPath).isFile()) {
            throw new Error(
                containsPath(input.laneRoot, canonicalNewPath)
                    ? `--replace-lint-target NEW must be an existing regular file: ${replacement.newTarget}`
                    : `--replace-lint-target NEW is outside the author lane: ${replacement.newTarget}`
            );
        }
        if (seenNewTargets.has(canonicalNewPath)) {
            throw new Error(`--replace-lint-target NEW duplicates another replacement: ${replacement.newTarget}`);
        }
        seenNewTargets.add(canonicalNewPath);
        replacementsByIndex.set(recordedMatch.index, replacement);
    }

    for (const { argument, index } of input.targets) {
        if (replacementsByIndex.has(index)) {
            continue;
        }
        const retainedPath = canonicalPath(resolve(input.targetDirectory, argument), realpathSync);
        if (seenNewTargets.has(retainedPath)) {
            throw new Error(`--replace-lint-target NEW aliases retained lint target: ${argument}`);
        }
    }

    return replacementsByIndex;
}

export function resolveRecoveryLintArgs(input: {
    receipt: GuardFailureReceipt;
    replacements: LintTargetReplacement[];
    cwd: string;
    laneRoot: string;
}): string[] {
    if (input.replacements.length === 0) {
        return input.receipt.args;
    }
    if (input.receipt.command !== 'pnpm' || input.receipt.args[0] !== 'lint') {
        throw new Error('--replace-lint-target is only valid when recovering a recorded pnpm lint command');
    }

    const laneRoot = realpathSync(input.laneRoot);
    const targetDirectory = resolvePnpmPackageDirectory(input.cwd, laneRoot);
    const fileTargetIndexes = input.receipt.args
        .map((argument, index) => ({ argument, index }))
        .filter(({ argument, index }) => index > 0 && argument !== '--' && !argument.startsWith('-'));
    const replacementsByIndex = applyLintTargetReplacements({
        targets: fileTargetIndexes,
        replacements: input.replacements,
        targetDirectory,
        laneRoot,
    });

    return input.receipt.args.map((argument, index) => replacementsByIndex.get(index)?.newTarget ?? argument);
}

function targetsIncludeLaneRoot(targets: readonly string[], cwd: string, laneRoot: string): boolean {
    return targets.some((target) => canonicalizePathCheckingAncestors(resolve(cwd, target)) === laneRoot);
}

export function resolveRecoveryLintCommand(input: {
    receipt: GuardFailureReceipt;
    replacements: LintTargetReplacement[];
    cwd: string;
    laneRoot: string;
}): ResolvedRecoveryLintCommand {
    const rawQualityOxlint = parseRawQualityOxlintCommand({
        command: input.receipt.command,
        args: input.receipt.args,
        cwd: input.cwd,
        laneRoot: input.laneRoot,
    });
    if (rawQualityOxlint === undefined) {
        return {
            command: input.receipt.command,
            args: resolveRecoveryLintArgs(input),
            translatedFromRawQualityOxlint: false,
        };
    }

    const canonicalLaneRoot = realpathSync(input.laneRoot);
    const packageDir = tryResolvePnpmPackageDirectory(input.cwd, canonicalLaneRoot);
    if (packageDir !== canonicalLaneRoot) {
        return {
            command: input.receipt.command,
            args: resolveRecoveryLintArgs(input),
            translatedFromRawQualityOxlint: false,
        };
    }

    const canonicalCwd = realpathSync(input.cwd);
    if (
        rawQualityOxlint.targets.length === 0 ||
        targetsIncludeLaneRoot(rawQualityOxlint.targets, canonicalCwd, canonicalLaneRoot)
    ) {
        if (input.replacements.length > 0) {
            throw new Error(
                `--replace-lint-target OLD must match exactly one recorded lint file target: ${input.replacements[0]?.oldTarget ?? ''}`
            );
        }
        return {
            command: 'pnpm',
            args: ['lint:full'],
            translatedFromRawQualityOxlint: true,
        };
    }

    const targetEntries = rawQualityOxlint.targets.map((argument, index) => ({ argument, index }));
    let replacementsByIndex = new Map<number, LintTargetReplacement>();
    if (input.replacements.length > 0) {
        replacementsByIndex = applyLintTargetReplacements({
            targets: targetEntries,
            replacements: input.replacements,
            targetDirectory: canonicalCwd,
            laneRoot: canonicalLaneRoot,
        });
    }

    const resolvedTargets = rawQualityOxlint.targets.map((target, index) => {
        const nextTarget = replacementsByIndex.get(index)?.newTarget ?? target;
        if (canonicalCwd !== packageDir) {
            return relative(packageDir, resolve(canonicalCwd, nextTarget));
        }
        return nextTarget;
    });

    return {
        command: 'pnpm',
        args: ['lint', ...resolvedTargets],
        translatedFromRawQualityOxlint: true,
    };
}

type ParsedRunLintOptions = {
    files: string[];
    full: boolean;
};

function parseRunLintArgs(args: readonly string[]): ParsedRunLintOptions | undefined {
    const files: string[] = [];
    let fix = false;
    let full = false;
    let filterEslintTargets = false;

    for (const argument of args) {
        if (argument === '--') {
            continue;
        }
        if (argument === '--fix') {
            fix = true;
            continue;
        }
        if (argument === '--full') {
            full = true;
            continue;
        }
        if (argument === FILTER_ESLINT_TARGETS_FLAG) {
            filterEslintTargets = true;
            continue;
        }
        if (argument.startsWith('-')) {
            return undefined;
        }
        files.push(argument);
    }

    if ((full && files.length > 0) || (!full && files.length === 0) || (fix && full) || (full && filterEslintTargets)) {
        return undefined;
    }

    return { files, full };
}

function parseBaselineAwareLintCommand(input: {
    command: string;
    args: readonly string[];
    commandCwd: string;
    laneRoot: string;
}): ParsedRunLintOptions | undefined {
    if (input.command === 'node') {
        const scriptArg = input.args[0];
        if (scriptArg === undefined || input.commandCwd !== input.laneRoot) {
            return undefined;
        }
        const expectedScriptPath = canonicalPath(join(input.laneRoot, 'scripts', 'runLint.ts'), realpathSync);
        if (canonicalPath(resolve(input.commandCwd, scriptArg), realpathSync) !== expectedScriptPath) {
            return undefined;
        }
        return parseRunLintArgs(input.args.slice(1));
    }

    if (input.command !== 'pnpm') {
        return undefined;
    }

    let subIndex = skipSafePnpmFlags(input.args);
    if (subIndex === undefined) {
        return undefined;
    }
    if (input.args[subIndex] === 'run') {
        subIndex += 1;
    }

    const script = input.args[subIndex];
    const rest = input.args.slice(subIndex + 1);
    const prefixFlags: Record<string, readonly string[]> = { lint: [], 'lint:full': ['--full'], 'lint:fix': ['--fix'] };
    const prefix = script === undefined ? undefined : prefixFlags[script];
    if (prefix === undefined || tryResolvePnpmPackageDirectory(input.commandCwd, input.laneRoot) !== input.laneRoot) {
        return undefined;
    }

    return parseRunLintArgs([...prefix, ...rest]);
}

function resolveCoveredLintTargets(files: readonly string[], laneRoot: string): string[] | undefined {
    const covered: string[] = [];
    for (const lintTarget of files) {
        if (lintTarget.length === 0 || hasGlob(lintTarget) || hasTraversal(lintTarget)) {
            return undefined;
        }
        const resolved = resolve(laneRoot, lintTarget);
        if (!existsSync(resolved) || realpathSync(resolved) !== resolved || !containsPath(laneRoot, resolved)) {
            return undefined;
        }
        covered.push(resolved);
    }
    return covered;
}

function recordedTargetsAreCovered(targets: readonly string[], cwd: string, covered: readonly string[]): boolean {
    let checked = 0;
    for (const target of targets) {
        const abs = resolve(cwd, target);
        if (!existsSync(abs)) {
            continue;
        }
        checked += 1;
        const canonical = realpathSync(abs);
        if (!covered.some((lintTarget) => containsPath(lintTarget, canonical))) {
            return false;
        }
    }
    return checked > 0;
}

export function doesBaselineAwareLintDischargeReceipt(input: {
    receipt: GuardFailureReceipt;
    command: string;
    args: readonly string[];
    commandCwd: string;
    laneRoot: string;
}): boolean {
    if (input.receipt.cwd === undefined || !existsSync(input.laneRoot) || !existsSync(input.receipt.cwd)) {
        return false;
    }
    const canonicalLaneRoot = realpathSync(input.laneRoot);
    const canonicalReceiptCwd = realpathSync(input.receipt.cwd);
    if (canonicalReceiptCwd !== input.receipt.cwd || !containsPath(canonicalLaneRoot, canonicalReceiptCwd)) {
        return false;
    }
    if (tryResolvePnpmPackageDirectory(canonicalReceiptCwd, canonicalLaneRoot) !== canonicalLaneRoot) {
        return false;
    }
    const canonicalCommandCwd = canonicalizePathCheckingAncestors(input.commandCwd);
    if (!containsPath(canonicalLaneRoot, canonicalCommandCwd)) {
        return false;
    }
    const rawQualityOxlint = parseRawQualityOxlintCommand({
        command: input.receipt.command,
        args: input.receipt.args,
        cwd: canonicalReceiptCwd,
        laneRoot: canonicalLaneRoot,
    });
    const parsedLint = parseBaselineAwareLintCommand({
        command: input.command,
        args: input.args,
        commandCwd: canonicalCommandCwd,
        laneRoot: canonicalLaneRoot,
    });
    if (rawQualityOxlint === undefined || parsedLint === undefined) {
        return false;
    }
    if (parsedLint.full) {
        return true;
    }
    if (
        rawQualityOxlint.targets.length === 0 ||
        targetsIncludeLaneRoot(rawQualityOxlint.targets, canonicalReceiptCwd, canonicalLaneRoot)
    ) {
        return false;
    }
    const coveredTargets = resolveCoveredLintTargets(parsedLint.files, canonicalLaneRoot);
    if (coveredTargets === undefined) {
        return false;
    }
    return recordedTargetsAreCovered(rawQualityOxlint.targets, canonicalReceiptCwd, coveredTargets);
}

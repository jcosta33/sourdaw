// @vitest-environment node
import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

type WorkflowTarget = {
    label: string;
    workflowPath: string;
    jobKey: string;
    stepName: string;
    tempPrefix: string;
    scannerKind: 'history-script' | 'gitleaks-bin';
};

const WORKFLOW_TARGETS: readonly WorkflowTarget[] = [
    {
        label: 'nightly secret-scan positive control',
        workflowPath: '.github/workflows/nightly.yml',
        jobKey: 'secrets',
        stepName: 'Validate secret scanner positive control',
        tempPrefix: 'gitleaks-positive-control.',
        scannerKind: 'history-script',
    },
    {
        label: 'validation pr-secrets positive control',
        workflowPath: '.github/workflows/validation.yml',
        jobKey: 'pr-secrets',
        stepName: 'Validate PR merge diff secret scanner',
        tempPrefix: 'gitleaks-pr-merge-control.',
        scannerKind: 'gitleaks-bin',
    },
];

const EXPECTED_LEAK_EXIT_CODE = '79';
const MAX_OUTPUT_BYTES = 64 * 1024;
const CHILD_TIMEOUT_MS = 20_000;

const TRACKED_GIT_ENV_VARS = [
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_GLOBAL',
    'GIT_TRACE2_EVENT',
    'GIT_TERMINAL_PROMPT',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_TEMPLATE_DIR',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_COMMON_DIR',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_TRACE',
    'GIT_TRACE_SETUP',
    'GIT_TRACE_PERFORMANCE',
    'GIT_TRACE_PACKET',
    'GIT_TRACE2',
    'GIT_TRACE2_PERF',
    'GIT_TRACE2_BRIEF',
] as const;

function asRecord(value: unknown): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('expected a YAML mapping object');
    }
    return Object.fromEntries(Object.entries(value));
}

function asString(value: unknown): string {
    if (typeof value !== 'string') {
        throw new TypeError('expected a YAML string');
    }
    return value;
}

function loadStepRun(target: WorkflowTarget): string {
    const document = parseDocument(readFileSync(resolve(target.workflowPath), 'utf8'));
    expect(document.errors).toEqual([]);
    const workflow = asRecord(document.toJS());
    const jobs = asRecord(workflow.jobs);
    const job = asRecord(jobs[target.jobKey]);
    if (!Array.isArray(job.steps)) {
        throw new TypeError(`expected steps array in ${target.workflowPath} jobs.${target.jobKey}`);
    }
    const matches = job.steps.map((value: unknown) => asRecord(value)).filter((step) => step.name === target.stepName);
    expect(matches, `${target.workflowPath} -> ${target.stepName}`).toHaveLength(1);
    const step = matches[0];
    if (!step) {
        throw new Error(`missing step ${target.stepName}`);
    }
    return asString(step.run);
}

function writeExecutable(path: string, content: string): void {
    writeFileSync(path, content, { mode: 0o755 });
    chmodSync(path, 0o755);
}

function readObservedEnv(path: string): Record<string, string> {
    const lines = readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0);
    const env: Record<string, string> = {};
    for (const line of lines) {
        const separator = line.indexOf('=');
        if (separator > 0) {
            env[line.slice(0, separator)] = line.slice(separator + 1);
        }
    }
    return env;
}

function createDecoyRepo(parentDir: string): { decoyDir: string; initialHead: string } {
    const decoyDir = join(parentDir, 'decoy-repo');
    mkdirSync(decoyDir, { recursive: true });
    const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
    };
    const run = (args: string[]) => {
        const result = spawnSync('git', ['-C', decoyDir, ...args], { cwd: decoyDir, env: gitEnv, encoding: 'utf8' });
        if (result.error || result.status !== 0) {
            throw new Error(`decoy git ${args.join(' ')} failed: ${String(result.error)} ${result.stderr}`);
        }
        return result.stdout.trim();
    };
    run(['init', '--initial-branch=main']);
    run(['config', 'user.email', 'decoy@example.invalid']);
    run(['config', 'user.name', 'Decoy']);
    writeFileSync(join(decoyDir, 'sentinel.txt'), 'decoy untouched\n');
    run(['add', 'sentinel.txt']);
    run(['commit', '-m', 'decoy initial']);
    return { decoyDir, initialHead: run(['rev-parse', 'HEAD']) };
}

type SandboxOptions = {
    rmFailCount?: number;
    failSleep?: boolean;
};

function createSandbox(target: WorkflowTarget, options: SandboxOptions = {}) {
    const rmFailCount = options.rmFailCount ?? 0;
    const failSleep = options.failSleep ?? false;
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-posctrl-spec-'));
    const workspace = join(root, 'workspace');
    const runnerTemp = join(root, 'runner-temp');
    const binDir = join(root, 'bin');
    const hooksDir = join(root, 'hostile-hooks');
    const templateDir = join(root, 'hostile-template');
    const templateHooksDir = join(templateDir, 'hooks');
    const markersDir = join(root, 'markers');
    const traceDir = join(root, 'trace');
    const envLog = join(root, 'scanner-env.log');
    const repoInspectionLog = join(root, 'repo-inspection.log');
    const rmCountFile = join(root, 'rm-count.txt');
    const rmTargetFile = join(root, 'rm-target.txt');
    const sleepCountFile = join(root, 'sleep-count.txt');
    const hostileConfig = join(root, 'hostile.gitconfig');

    for (const dir of [workspace, runnerTemp, binDir, hooksDir, templateHooksDir, markersDir, traceDir]) {
        mkdirSync(dir, { recursive: true });
    }

    const { decoyDir, initialHead: decoyInitialHead } = createDecoyRepo(root);

    const fsmonitorMarker = join(markersDir, 'fsmonitor-global');
    const envFsmonitorMarker = join(markersDir, 'fsmonitor-env');
    const hookMarker = join(markersDir, 'hook');
    const templateHookMarker = join(markersDir, 'template-hook');
    const templateFsmonitorMarker = join(markersDir, 'template-fsmonitor');
    const templateGpgMarker = join(markersDir, 'template-gpg');

    const fsmonitorScript = join(hooksDir, 'fsmonitor.sh');
    const envFsmonitorScript = join(hooksDir, 'fsmonitor-env.sh');
    const hookScript = join(hooksDir, 'pre-commit');
    const templateHookScript = join(templateHooksDir, 'pre-commit');
    const templateFsmonitorScript = join(templateDir, 'fsmonitor.sh');
    const templateGpgScript = join(templateDir, 'gpg.sh');

    const traceFiles = {
        GIT_TRACE: join(traceDir, 'trace.log'),
        GIT_TRACE_SETUP: join(traceDir, 'trace-setup.log'),
        GIT_TRACE_PERFORMANCE: join(traceDir, 'trace-performance.log'),
        GIT_TRACE_PACKET: join(traceDir, 'trace-packet.log'),
        GIT_TRACE2_EVENT: join(traceDir, 'trace2.event'),
        GIT_TRACE2: join(traceDir, 'trace2.log'),
        GIT_TRACE2_PERF: join(traceDir, 'trace2.perf'),
        GIT_TRACE2_BRIEF: join(traceDir, 'trace2.brief'),
    };

    writeExecutable(fsmonitorScript, `#!/bin/sh\necho fired >> "${fsmonitorMarker}"\nexit 0\n`);
    writeExecutable(envFsmonitorScript, `#!/bin/sh\necho fired >> "${envFsmonitorMarker}"\nexit 0\n`);
    writeExecutable(hookScript, `#!/bin/sh\necho fired >> "${hookMarker}"\nexit 0\n`);
    writeExecutable(templateHookScript, `#!/bin/sh\necho fired >> "${templateHookMarker}"\nexit 0\n`);
    writeExecutable(templateFsmonitorScript, `#!/bin/sh\necho fired >> "${templateFsmonitorMarker}"\nexit 0\n`);
    writeExecutable(templateGpgScript, `#!/bin/sh\necho fired >> "${templateGpgMarker}"\nexit 0\n`);

    writeFileSync(
        join(templateDir, 'config'),
        [
            '[core]',
            `\tfsmonitor = ${templateFsmonitorScript}`,
            '[commit]',
            '\tgpgsign = true',
            '[gpg]',
            `\tprogram = ${templateGpgScript}`,
            '',
        ].join('\n')
    );

    writeFileSync(
        hostileConfig,
        [
            '[core]',
            `\tfsmonitor = ${fsmonitorScript}`,
            `\thooksPath = ${hooksDir}`,
            '[gc]',
            '\tauto = 1',
            '\tautoDetach = true',
            '[maintenance]',
            '\tauto = true',
            '\tautoDetach = true',
            '[commit]',
            '\tgpgsign = true',
            '[gpg]',
            `\tprogram = ${templateGpgScript}`,
            '',
        ].join('\n')
    );

    const recordEnvLines = [
        '#!/bin/sh',
        '{',
        ...TRACKED_GIT_ENV_VARS.map((name) => `  printf "${name}=%s\\n" "\${${name}-__UNSET__}"`),
        `} > "${envLog}"`,
        'repo_git=""',
        'for arg in "$@"; do repo_git="$arg"; done',
        '{',
        '  if [ -e "$repo_git/hooks/pre-commit" ]; then echo "template_hook=PRESENT"; else echo "template_hook=ABSENT"; fi',
        '  if [ -f "$repo_git/config" ]; then cat "$repo_git/config"; fi',
        `} > "${repoInspectionLog}"`,
    ];

    if (target.scannerKind === 'history-script') {
        const scriptDir = join(workspace, 'trusted-scanner', 'scripts');
        mkdirSync(scriptDir, { recursive: true });
        writeExecutable(
            join(scriptDir, 'run-gitleaks-history-scan.sh'),
            [...recordEnvLines, 'exit "${GITLEAKS_EXIT_CODE:-1}"', ''].join('\n')
        );
    } else {
        writeExecutable(
            join(binDir, 'gitleaks'),
            [...recordEnvLines, `exit ${EXPECTED_LEAK_EXIT_CODE}`, ''].join('\n')
        );
    }

    if (rmFailCount > 0) {
        const realRm = spawnSync('bash', ['-c', 'command -v rm'], { encoding: 'utf8' }).stdout.trim();
        writeExecutable(
            join(binDir, 'rm'),
            [
                '#!/bin/sh',
                'is_target=0',
                'matched_path=""',
                'for arg in "$@"; do',
                '  case "$arg" in',
                `    "${runnerTemp}/${target.tempPrefix}"*)`,
                '      is_target=1',
                '      matched_path="$arg"',
                '      ;;',
                '  esac',
                'done',
                'if [ "$is_target" -eq 1 ]; then',
                '  count=0',
                `  if [ -f "${rmCountFile}" ]; then count=$(cat "${rmCountFile}"); fi`,
                '  count=$((count + 1))',
                `  printf "%s" "$count" > "${rmCountFile}"`,
                `  printf "%s" "$matched_path" > "${rmTargetFile}"`,
                `  if [ "$count" -le ${rmFailCount} ]; then`,
                '    printf "rm: %s: Directory not empty\\n" "$matched_path" >&2',
                '    exit 1',
                '  fi',
                'fi',
                `exec "${realRm}" "$@"`,
                '',
            ].join('\n')
        );
    }

    if (failSleep) {
        writeExecutable(
            join(binDir, 'sleep'),
            [
                '#!/bin/sh',
                'count=0',
                `if [ -f "${sleepCountFile}" ]; then count=$(cat "${sleepCountFile}"); fi`,
                'count=$((count + 1))',
                `printf "%s" "$count" > "${sleepCountFile}"`,
                'printf "sleep: simulated failure\\n" >&2',
                'exit 1',
                '',
            ].join('\n')
        );
    }

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: runnerTemp,
        GITLEAKS_EXPECTED_LEAK_EXIT_CODE: EXPECTED_LEAK_EXIT_CODE,
        GIT_CONFIG_GLOBAL: hostileConfig,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: envFsmonitorScript,
        GIT_CONFIG_PARAMETERS: `'core.fsmonitor=${envFsmonitorScript}'`,
        GIT_TEMPLATE_DIR: templateDir,
        GIT_DIR: join(decoyDir, '.git'),
        GIT_WORK_TREE: decoyDir,
        GIT_INDEX_FILE: join(decoyDir, '.git', 'index'),
        GIT_OBJECT_DIRECTORY: join(decoyDir, '.git', 'objects'),
        GIT_COMMON_DIR: join(decoyDir, '.git'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(decoyDir, '.git', 'objects'),
        ...traceFiles,
    };

    function runStep() {
        const script = loadStepRun(target);
        return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
            cwd: workspace,
            env,
            encoding: 'utf8',
            timeout: CHILD_TIMEOUT_MS,
            maxBuffer: MAX_OUTPUT_BYTES,
        });
    }

    function tempDirsMatchingPrefix(): string[] {
        return readdirSync(runnerTemp).filter((name) => name.startsWith(target.tempPrefix));
    }

    function markerFiles(): string[] {
        return readdirSync(markersDir);
    }

    function traceBytes(): number {
        let total = 0;
        for (const file of Object.values(traceFiles)) {
            if (existsSync(file)) {
                total += readFileSync(file).length;
            }
        }
        return total;
    }

    function decoyState() {
        const head = spawnSync('git', ['-C', decoyDir, 'rev-parse', 'HEAD'], {
            cwd: decoyDir,
            env: {
                ...process.env,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
            },
            encoding: 'utf8',
        }).stdout.trim();
        const entries = readdirSync(decoyDir).sort();
        return { head, entries, initialHead: decoyInitialHead };
    }

    function rmInvocations(): number {
        if (!existsSync(rmCountFile)) {
            return 0;
        }
        return Number(readFileSync(rmCountFile, 'utf8').trim());
    }

    function sleepInvocations(): number {
        if (!existsSync(sleepCountFile)) {
            return 0;
        }
        return Number(readFileSync(sleepCountFile, 'utf8').trim());
    }

    function rmTargetPath(): string {
        if (!existsSync(rmTargetFile)) {
            return '';
        }
        return readFileSync(rmTargetFile, 'utf8').trim();
    }

    return {
        root,
        runnerTemp,
        envLog,
        repoInspectionLog,
        runStep,
        tempDirsMatchingPrefix,
        markerFiles,
        traceBytes,
        decoyState,
        rmInvocations,
        sleepInvocations,
        rmTargetPath,
    };
}

describe.each(WORKFLOW_TARGETS)('$label', (target) => {
    it('isolates git config, template, repo pointers, and trace env from hostile ambient settings', () => {
        const sandbox = createSandbox(target);
        try {
            const result = sandbox.runStep();
            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(sandbox.markerFiles()).toEqual([]);
            expect(sandbox.traceBytes()).toBe(0);
            expect(sandbox.tempDirsMatchingPrefix()).toEqual([]);

            const decoy = sandbox.decoyState();
            expect(decoy.head).toBe(decoy.initialHead);
            expect(decoy.entries).toEqual(['.git', 'sentinel.txt']);

            const repoInspection = readFileSync(sandbox.repoInspectionLog, 'utf8');
            expect(repoInspection).toContain('template_hook=ABSENT');
            expect(repoInspection).not.toContain('fsmonitor');
            expect(repoInspection).not.toContain('gpgsign');

            const observed = readObservedEnv(sandbox.envLog);
            expect(observed).toEqual({
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TRACE2_EVENT: '0',
                GIT_TERMINAL_PROMPT: '0',
                GIT_CONFIG_COUNT: '__UNSET__',
                GIT_CONFIG_PARAMETERS: '__UNSET__',
                GIT_TEMPLATE_DIR: '__UNSET__',
                GIT_DIR: '__UNSET__',
                GIT_WORK_TREE: '__UNSET__',
                GIT_INDEX_FILE: '__UNSET__',
                GIT_OBJECT_DIRECTORY: '__UNSET__',
                GIT_COMMON_DIR: '__UNSET__',
                GIT_ALTERNATE_OBJECT_DIRECTORIES: '__UNSET__',
                GIT_TRACE: '__UNSET__',
                GIT_TRACE_SETUP: '__UNSET__',
                GIT_TRACE_PERFORMANCE: '__UNSET__',
                GIT_TRACE_PACKET: '__UNSET__',
                GIT_TRACE2: '__UNSET__',
                GIT_TRACE2_PERF: '__UNSET__',
                GIT_TRACE2_BRIEF: '__UNSET__',
            });
        } finally {
            rmSync(sandbox.root, { recursive: true, force: true });
        }
    });

    it('retries transient Directory not empty errors and succeeds on attempt 3', () => {
        const sandbox = createSandbox(target, { rmFailCount: 2 });
        try {
            const result = sandbox.runStep();
            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(sandbox.rmInvocations()).toBe(3);
            expect(sandbox.tempDirsMatchingPrefix()).toEqual([]);
        } finally {
            rmSync(sandbox.root, { recursive: true, force: true });
        }
    });

    it('fails with diagnostic stderr naming the repo path after 5 failed cleanup attempts', () => {
        const sandbox = createSandbox(target, { rmFailCount: 5 });
        try {
            const result = sandbox.runStep();
            expect(result.error).toBeUndefined();
            expect(result.status).not.toBe(0);
            expect(sandbox.rmInvocations()).toBe(5);
            const targetPath = sandbox.rmTargetPath();
            expect(targetPath).toContain(target.tempPrefix);
            expect(result.stderr).toContain(
                `failed to remove positive control repository ${targetPath} after 5 attempts:`
            );
            expect(result.stderr).toContain('Directory not empty');
        } finally {
            rmSync(sandbox.root, { recursive: true, force: true });
        }
    });

    it('keeps retrying cleanup and preserves diagnostics when sleep fails', () => {
        const sandbox = createSandbox(target, { rmFailCount: 5, failSleep: true });
        try {
            const result = sandbox.runStep();
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(sandbox.rmInvocations()).toBe(5);
            expect(sandbox.sleepInvocations()).toBe(4);
            const targetPath = sandbox.rmTargetPath();
            expect(targetPath).toContain(target.tempPrefix);
            expect(result.stderr).toContain(
                `failed to remove positive control repository ${targetPath} after 5 attempts:`
            );
            expect(result.stderr).toContain('Directory not empty');
        } finally {
            rmSync(sandbox.root, { recursive: true, force: true });
        }
    });
});

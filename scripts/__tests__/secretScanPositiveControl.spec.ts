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

function createSandbox(target: WorkflowTarget, rmFailCount = 0) {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-posctrl-spec-'));
    const workspace = join(root, 'workspace');
    const runnerTemp = join(root, 'runner-temp');
    const binDir = join(root, 'bin');
    const hooksDir = join(root, 'hostile-hooks');
    const markersDir = join(root, 'markers');
    const traceDir = join(root, 'trace');
    const envLog = join(root, 'scanner-env.log');
    const rmCountFile = join(root, 'rm-count.txt');
    const rmTargetFile = join(root, 'rm-target.txt');
    const hostileConfig = join(root, 'hostile.gitconfig');

    for (const dir of [workspace, runnerTemp, binDir, hooksDir, markersDir, traceDir]) {
        mkdirSync(dir, { recursive: true });
    }

    const fsmonitorMarker = join(markersDir, 'fsmonitor-global');
    const envFsmonitorMarker = join(markersDir, 'fsmonitor-env');
    const hookMarker = join(markersDir, 'hook');
    const fsmonitorScript = join(hooksDir, 'fsmonitor.sh');
    const envFsmonitorScript = join(hooksDir, 'fsmonitor-env.sh');
    const hookScript = join(hooksDir, 'pre-commit');
    const trace2EventFile = join(traceDir, 'trace2.event');
    const trace2File = join(traceDir, 'trace2.log');
    const trace2PerfFile = join(traceDir, 'trace2.perf');

    writeExecutable(fsmonitorScript, `#!/bin/sh\necho fired >> "${fsmonitorMarker}"\nexit 0\n`);
    writeExecutable(envFsmonitorScript, `#!/bin/sh\necho fired >> "${envFsmonitorMarker}"\nexit 0\n`);
    writeExecutable(hookScript, `#!/bin/sh\necho fired >> "${hookMarker}"\nexit 0\n`);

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
            '',
        ].join('\n')
    );

    const recordEnvLines = [
        '#!/bin/sh',
        '{',
        '  printf "GIT_CONFIG_NOSYSTEM=%s\\n" "${GIT_CONFIG_NOSYSTEM-__UNSET__}"',
        '  printf "GIT_CONFIG_GLOBAL=%s\\n" "${GIT_CONFIG_GLOBAL-__UNSET__}"',
        '  printf "GIT_TRACE2_EVENT=%s\\n" "${GIT_TRACE2_EVENT-__UNSET__}"',
        '  printf "GIT_TERMINAL_PROMPT=%s\\n" "${GIT_TERMINAL_PROMPT-__UNSET__}"',
        '  printf "GIT_CONFIG_COUNT=%s\\n" "${GIT_CONFIG_COUNT-__UNSET__}"',
        '  printf "GIT_CONFIG_PARAMETERS=%s\\n" "${GIT_CONFIG_PARAMETERS-__UNSET__}"',
        '  printf "GIT_TRACE2=%s\\n" "${GIT_TRACE2-__UNSET__}"',
        '  printf "GIT_TRACE2_PERF=%s\\n" "${GIT_TRACE2_PERF-__UNSET__}"',
        `} > "${envLog}"`,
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
                `  count=0`,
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
        GIT_TRACE2_EVENT: trace2EventFile,
        GIT_TRACE2: trace2File,
        GIT_TRACE2_PERF: trace2PerfFile,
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
        for (const file of [trace2EventFile, trace2File, trace2PerfFile]) {
            if (existsSync(file)) {
                total += readFileSync(file).length;
            }
        }
        return total;
    }

    function rmInvocations(): number {
        if (!existsSync(rmCountFile)) {
            return 0;
        }
        return Number(readFileSync(rmCountFile, 'utf8').trim());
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
        runStep,
        tempDirsMatchingPrefix,
        markerFiles,
        traceBytes,
        rmInvocations,
        rmTargetPath,
    };
}

describe.each(WORKFLOW_TARGETS)('$label', (target) => {
    it('isolates git config and trace2 environment from hostile ambient settings', () => {
        const sandbox = createSandbox(target);
        try {
            const result = sandbox.runStep();
            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
            expect(sandbox.markerFiles()).toEqual([]);
            expect(sandbox.traceBytes()).toBe(0);
            expect(sandbox.tempDirsMatchingPrefix()).toEqual([]);

            const observed = readObservedEnv(sandbox.envLog);
            expect(observed).toEqual({
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TRACE2_EVENT: '0',
                GIT_TERMINAL_PROMPT: '0',
                GIT_CONFIG_COUNT: '__UNSET__',
                GIT_CONFIG_PARAMETERS: '__UNSET__',
                GIT_TRACE2: '__UNSET__',
                GIT_TRACE2_PERF: '__UNSET__',
            });
        } finally {
            rmSync(sandbox.root, { recursive: true, force: true });
        }
    });

    it('retries transient Directory not empty errors and succeeds on attempt 3', () => {
        const sandbox = createSandbox(target, 2);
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
        const sandbox = createSandbox(target, 5);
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
});

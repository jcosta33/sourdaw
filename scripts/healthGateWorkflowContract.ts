/**
 * Registry and YAML parser for the repository's GitHub Actions workflows,
 * shared by the health-gate contract tests and security-surface assertions.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseDocument } from 'yaml';

export const HEALTH_GATE_WORKFLOW_FILES = [
    'health-gates.yml',
    'validation.yml',
    'nightly.yml',
    'nightly-evidence-report.yml',
    'quantum-measurements.yml',
    'wasm-artifacts.yml',
    'cargo-dependency-seed.yml',
    'guest-kernel-cache.yml',
    'desktop-package-smoke.yml',
    'ledger-measurement.yml',
] as const;

export type WorkflowSnapshot = Record<string, unknown>;

export function parseHealthGateWorkflows(repositoryRoot: string): WorkflowSnapshot {
    const snapshot: WorkflowSnapshot = {};
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const document = parseDocument(readFileSync(join(repositoryRoot, '.github/workflows', file), 'utf8'));
        if (document.errors.length > 0) {
            throw new Error(`${file} is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
        }
        snapshot[file] = document.toJS();
    }
    return snapshot;
}

export function listWorkflowFiles(repositoryRoot: string): string[] {
    return readdirSync(join(repositoryRoot, '.github/workflows'))
        .filter((entry) => entry.endsWith('.yml') || entry.endsWith('.yaml'))
        .sort();
}

export function assertRegisteredWorkflowInventory(repositoryRoot: string): void {
    const registeredFiles: readonly string[] = HEALTH_GATE_WORKFLOW_FILES;
    const liveFiles = listWorkflowFiles(repositoryRoot);
    for (const file of liveFiles) {
        if (!registeredFiles.includes(file)) {
            throw new Error(
                `${file} is not in HEALTH_GATE_WORKFLOW_FILES: an unregistered workflow can mint a Gate check no contract reads`
            );
        }
    }
    for (const file of registeredFiles) {
        if (!liveFiles.includes(file)) {
            throw new Error(`${file} is listed in HEALTH_GATE_WORKFLOW_FILES but missing from .github/workflows`);
        }
    }
}

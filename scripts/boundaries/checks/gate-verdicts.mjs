import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { collectCausalEdges, compareRows, keyOf, sortRows } from './gate-rows.mjs';
import { judgeModuleTierRows } from './module-tier-gate.mjs';
import { root } from './source-environment.mjs';

export const gates = {
    main: {
        baseline: null,
    },
    contractReexports: {
        baseline: '.dependency-cruiser-known-violations-contract-reexports.json',
        static: true,
    },
    workerSpawns: {
        baseline: null,
        static: true,
    },
    reachability: {
        baseline: null,
        config: 'scripts/boundaries/dependency-cruiser.reachability.cjs',
        causal: true,
    },
    types: {
        baseline: null,
        config: 'scripts/boundaries/dependency-cruiser.types.cjs',
    },
    tests: {
        baseline: null,
        config: 'scripts/boundaries/dependency-cruiser.tests.cjs',
        roots: ['src', 'tests', 'scripts/__tests__'],
    },
};

function depcruiseBin() {
    const localBinary = resolve(root, 'node_modules/.bin/depcruise');
    return existsSync(localBinary) ? localBinary : 'depcruise';
}

const maxCruiseErrorDetailChars = 4096;

function formatCruiseErrorDetail(stderr, stdout) {
    const detail = stderr.trim() || stdout.trim();
    if (detail.length <= maxCruiseErrorDetailChars) {
        return detail;
    }
    return `${detail.slice(0, maxCruiseErrorDetailChars)}... [truncated ${detail.length - maxCruiseErrorDetailChars} chars]`;
}

export function runCruise(gate, { spawn = spawnSync } = {}) {
    const args = [...(gate.roots ?? ['src'])];
    if (gate.config) {
        args.push('--config', resolve(root, gate.config));
    }
    args.push('--output-type', 'json', '--no-cache');

    const result = spawn(depcruiseBin(), args, {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, FORCE_COLOR: '0' },
        maxBuffer: 128 * 1024 * 1024,
        shell: false,
    });
    if (result.error) {
        throw result.error;
    }

    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    if (result.signal || result.status !== 0) {
        const outcome = result.signal
            ? `signal ${result.signal} (status ${String(result.status)})`
            : `status ${String(result.status)}`;
        const detail = formatCruiseErrorDetail(stderr, stdout);
        const message = detail
            ? `dependency-cruiser failed with ${outcome}: ${detail}`
            : `dependency-cruiser failed with ${outcome}`;
        throw new Error(message);
    }

    const jsonStart = stdout.indexOf('{');
    if (jsonStart < 0) {
        const detail = formatCruiseErrorDetail(stderr, stdout);
        const message = detail
            ? `dependency-cruiser produced no JSON (status ${String(result.status)}): ${detail}`
            : `dependency-cruiser produced no JSON (status ${String(result.status)})`;
        throw new Error(message);
    }
    return JSON.parse(stdout.slice(jsonStart));
}

function currentRows(gate, cruise) {
    if (gate.static) {
        return sortRows(cruise);
    }
    if (gate.causal) {
        return collectCausalEdges(cruise);
    }
    return sortRows((cruise.summary?.violations ?? []).filter((entry) => entry.rule?.severity === 'error'));
}

function readBaseline(gate, repositoryRoot = root) {
    if (gate.baseline === null) {
        return [];
    }
    const rows = JSON.parse(readFileSync(resolve(repositoryRoot, gate.baseline), 'utf8'));
    if (!Array.isArray(rows)) {
        throw new Error(`Invalid baseline: ${gate.baseline}`);
    }
    return rows;
}

function describeRow(row, rowDetails) {
    if (row.type === 'module-cycle') {
        return `module cycle {${row.members.join(', ')}}`;
    }
    const description = `${row.from} → ${row.to} (${row.rule?.name ?? row.rule ?? row.type})`;
    const detail = rowDetails.get(keyOf(row));
    return detail ? `${description}: ${detail}` : description;
}

function printRows(label, rows, rowDetails) {
    for (const row of rows) {
        console.error(`  ${label}: ${describeRow(row, rowDetails)}`);
    }
}

export function gateVerdict(name, cruise, repositoryRoot = root) {
    const gate = gates[name];
    if (!gate) {
        throw new Error(`Unknown gate: ${name}`);
    }
    const current = currentRows(gate, cruise);
    const known = readBaseline(gate, repositoryRoot);
    return { current, ...compareRows({ current, known }) };
}

export function validateGate(name, cruise, rowDetails) {
    const { current, novel, stale } = gateVerdict(name, cruise);
    if (novel.length > 0 || stale.length > 0) {
        printRows('NEW', novel, rowDetails);
        printRows('STALE', stale, rowDetails);
        return false;
    }

    const warningCount = (cruise.summary?.violations ?? []).filter((entry) => entry.rule?.severity === 'warn').length;
    const warningSuffix = warningCount > 0 ? `; ${warningCount} warning(s) remain visible` : '';
    const success = name === 'contractReexports' ? `${current.length} exact ledger row(s)` : 'zero errors';
    console.log(`✔ ${name}: ${success}${warningSuffix}`);
    return true;
}

// The gate passes only when no row is novel and no allowance is stale; `main` exits on this verdict.
export function moduleTiersVerdict({ rows, manifest }) {
    const { novel, stale } = judgeModuleTierRows({ rows, manifest });
    return { ok: novel.length === 0 && stale.length === 0, novel, stale };
}

// Only the contract re-export ledger permits an explicit baseline write.
export function refusesBaselineWrite(name) {
    return name !== 'contractReexports';
}

export function validateModuleTiers(moduleTierState, manifest, rowDetails) {
    const { ok, novel, stale } = moduleTiersVerdict({ rows: moduleTierState.rows, manifest });
    if (!ok) {
        printRows('NEW', novel, rowDetails);
        printRows('STALE', stale, rowDetails);
        return false;
    }
    console.log(`✔ moduleTiers: ${moduleTierState.rows.length} row(s), each an exact manifest allowance`);
    return true;
}

export function writeBaseline(name, gate, cruise) {
    const rows = currentRows(gate, cruise);
    writeFileSync(resolve(root, gate.baseline), `${JSON.stringify(rows, null, 2)}\n`);
    console.log(`Wrote ${rows.length} ${name} baseline row(s) to ${gate.baseline}`);
}

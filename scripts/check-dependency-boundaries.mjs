#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';

import { WARNING_CENSUS_PATH } from './boundaries/dependency-warning-census.mjs';
import { findContractReexportFindings } from './boundaries/checks/contract-reexport-gate.mjs';
import { collectCausalEdges, compareRows } from './boundaries/checks/gate-rows.mjs';
import {
    gateVerdict,
    gates,
    moduleTiersVerdict,
    refusesBaselineWrite,
    runCruise,
    validateGate,
    validateModuleTiers,
    writeBaseline,
} from './boundaries/checks/gate-verdicts.mjs';
import {
    collectModuleTierState,
    computeModuleTierRows,
    findModuleTierState,
    judgeModuleTierRows,
    loadModuleTierManifest,
    moduleTierManifestPath,
} from './boundaries/checks/module-tier-gate.mjs';
import {
    buildStaticGuardState,
    findModelCasingFindings,
    findMixedTypeValueExports,
    findStaticGuardFindings,
    isModuleRootIndex,
    isUseCaseBarrel,
} from './boundaries/checks/static-scan.mjs';
import { root } from './boundaries/checks/source-environment.mjs';
import {
    currentWarningCensusRows,
    validateWarningCensus,
    writeWarningCensus,
} from './boundaries/checks/warning-census-gate.mjs';
import { computeWorkerSpawnRows, findWorkerSpawnState } from './boundaries/checks/worker-spawn-gate.mjs';

export { collectCausalEdges, compareRows };
export { findContractReexportFindings };
export { computeModuleTierRows, findModuleTierState, judgeModuleTierRows };
export {
    findMixedTypeValueExports,
    findModelCasingFindings,
    findStaticGuardFindings,
    isModuleRootIndex,
    isUseCaseBarrel,
};
export { computeWorkerSpawnRows, findWorkerSpawnState };
export { gateVerdict, gates, moduleTiersVerdict, refusesBaselineWrite, runCruise };
export { validateWarningCensus };

// Node defaults to ~4 GiB old space on 16 GiB hosted runners and aborts with OOM on the repository graph,
// while any ceiling already passed via NODE_OPTIONS or CLI flags must be obeyed rather than overridden.
const BOUNDARIES_HEAP_MIB = 8_192;
const NODE_OPTIONS_HEAP_FLAG = /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s+)([1-9]\d*)(?=$|\s)/;
const EXEC_ARGV_HEAP_FLAG = /^--max[-_]old[-_]space[-_]size=([1-9]\d*)$/;
const EXEC_ARGV_HEAP_NAME = /^--max[-_]old[-_]space[-_]size$/;
const POSITIVE_INTEGER = /^[1-9]\d*$/;

function hasExecArgvHeapFlag(execArgv) {
    for (let index = 0; index < execArgv.length; index += 1) {
        const arg = execArgv[index] ?? '';
        if (EXEC_ARGV_HEAP_FLAG.test(arg)) {
            return true;
        }
        if (EXEC_ARGV_HEAP_NAME.test(arg) && POSITIVE_INTEGER.test(execArgv[index + 1] ?? '')) {
            return true;
        }
    }
    return false;
}

export function boundariesEnvironment(source = process.env, execArgv = process.execArgv) {
    const current = (source.NODE_OPTIONS ?? '').trim();
    if (NODE_OPTIONS_HEAP_FLAG.test(current) || hasExecArgvHeapFlag(execArgv)) {
        return { env: { ...source }, raised: false };
    }

    const nodeOptions = [current, `--max-old-space-size=${BOUNDARIES_HEAP_MIB}`].filter(Boolean).join(' ');
    return { env: { ...source, NODE_OPTIONS: nodeOptions }, raised: true };
}

export function retainWarningViolations(cruise) {
    return {
        summary: {
            violations: (cruise?.summary?.violations ?? []).filter((entry) => entry?.rule?.severity === 'warn'),
        },
    };
}

function toMib(bytes) {
    return Math.round(bytes / 1024 ** 2);
}

function createPeakHeapTracker() {
    let peakHeapBytes = process.memoryUsage().heapUsed;
    return {
        sample() {
            peakHeapBytes = Math.max(peakHeapBytes, process.memoryUsage().heapUsed);
        },
        peak() {
            return Math.max(peakHeapBytes, process.memoryUsage().heapUsed);
        },
    };
}

function installPeakHeapReporter(tracker) {
    process.on('exit', () => {
        const limit = getHeapStatistics().heap_size_limit;
        // maxRSS is reported in KiB and covers this parent process only because each cruise runs in its own child
        // process. Heap is sampled synchronously at phase boundaries because main never yields to the event loop.
        const resident = process.resourceUsage().maxRSS * 1024;
        process.stdout.write(
            `deps:validate peak sampled heap ${toMib(tracker.peak())} MiB of ${toMib(limit)} MiB (peak resident memory ${toMib(resident)} MiB)\n`
        );
    });
}

export function ensureHeapCeiling({
    env = process.env,
    execArgv = process.execArgv,
    scriptPath = fileURLToPath(import.meta.url),
    argv = process.argv.slice(2),
    spawn = spawnSync,
    exit = process.exit,
    kill = process.kill,
} = {}) {
    const { env: nextEnv, raised } = boundariesEnvironment(env, execArgv);
    if (!raised) {
        return;
    }

    const result = spawn(process.execPath, [...execArgv, scriptPath, ...argv], { stdio: 'inherit', env: nextEnv });
    if (result.error) {
        console.error(String(result.error.message ?? result.error));
        exit(1);
        return;
    }
    if (result.signal) {
        kill(process.pid, result.signal);
        exit(1);
        return;
    }
    exit(result.status ?? 1);
}

function collectStaticState(sampleHeap) {
    const {
        findings: guardFindings,
        contractReexportRows,
        files,
        sourceFiles,
        sourceFileFor,
    } = buildStaticGuardState(root);
    sampleHeap();
    const moduleTierManifest = loadModuleTierManifest(root);
    const moduleTierState = collectModuleTierState({
        repositoryRoot: root,
        files,
        sourceFileFor,
        manifest: moduleTierManifest,
    });
    sampleHeap();
    const workerSpawnState = computeWorkerSpawnRows({ files: sourceFiles, sourceFileFor, repositoryRoot: root });
    sampleHeap();

    // Return only rows and findings so sourceFileFor, TypeScript ASTs, and the checker graph can be collected before
    // any cruise runs.
    return {
        staticFindings: [...guardFindings, ...moduleTierState.findings],
        contractReexportRows,
        workerSpawnRows: workerSpawnState.rows,
        moduleTierManifest,
        moduleTierState: { rows: moduleTierState.rows },
        rowDetails: new Map([...moduleTierState.details, ...workerSpawnState.details]),
    };
}

function main() {
    const writeIndex = process.argv.indexOf('--write-baseline');
    const writeWarningCensusIndex = process.argv.indexOf('--write-warning-census');
    if (writeIndex >= 0 && writeWarningCensusIndex >= 0) {
        console.error('Pass only one of --write-baseline and --write-warning-census.');
        process.exit(1);
    }
    if (writeIndex >= 0 && refusesBaselineWrite(process.argv[writeIndex + 1])) {
        console.error('Only contractReexports has a writable baseline. Fix violations in the owning gate.');
        process.exit(1);
    }
    ensureHeapCeiling();

    const heapTracker = createPeakHeapTracker();
    installPeakHeapReporter(heapTracker);
    const {
        staticFindings,
        contractReexportRows,
        workerSpawnRows,
        moduleTierManifest,
        moduleTierState,
        rowDetails,
    } = collectStaticState(heapTracker.sample);
    heapTracker.sample();
    const staticRows = {
        contractReexports: contractReexportRows,
        workerSpawns: workerSpawnRows,
    };
    if (staticFindings.length > 0) {
        for (const finding of staticFindings) {
            console.error(`${finding.file}:${finding.line}: ${finding.reason}`);
        }
        process.exit(1);
    }

    if (writeWarningCensusIndex >= 0) {
        const cruise = runCruise(gates.main);
        heapTracker.sample();
        const rows = currentWarningCensusRows(cruise, root);
        writeWarningCensus(rows, root);
        return;
    }

    if (writeIndex >= 0) {
        const name = process.argv[writeIndex + 1];
        writeBaseline(name, gates.contractReexports, contractReexportRows);
        return;
    }

    const afterStatic = process.memoryUsage();
    console.log(
        `deps:validate memory after static scan: heap ${toMib(afterStatic.heapUsed)} MiB, rss ${toMib(afterStatic.rss)} MiB`
    );

    let valid = true;
    let mainWarnings = null;
    for (const [name, gate] of Object.entries(gates)) {
        const cruise = gate.static ? staticRows[name] : runCruise(gate);
        heapTracker.sample();
        if (name === 'main') {
            // Retain only warning rows so the full main graph can be collected before the remaining cruises run.
            mainWarnings = retainWarningViolations(cruise);
        }
        valid = validateGate(name, cruise, rowDetails) && valid;
        heapTracker.sample();
    }
    const moduleTiersValid = validateModuleTiers(moduleTierState, moduleTierManifest, rowDetails);
    const warningCensusValid = validateWarningCensus(mainWarnings, root);
    heapTracker.sample();
    if (!valid) {
        console.error(
            '\nFix violations in the owning gate. For an intentional contract re-export ledger change, use --write-baseline contractReexports.'
        );
    }
    if (!moduleTiersValid) {
        console.error(
            `\nmoduleTiers: declare, shrink or delete the allowance in ${moduleTierManifestPath}, with its reason.`
        );
    }
    if (!warningCensusValid) {
        console.error(`\nwarning census: reconcile ${WARNING_CENSUS_PATH} or restore the warning.`);
    }
    if (!valid || !moduleTiersValid || !warningCensusValid) {
        process.exit(1);
    }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    main();
}

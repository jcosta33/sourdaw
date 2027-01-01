#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { constants, PerformanceObserver } from 'node:perf_hooks';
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
const HEAP_FLAG = /--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/;

export function boundariesEnvironment(source = process.env, execArgv = process.execArgv) {
    const current = source.NODE_OPTIONS ?? '';
    if (HEAP_FLAG.test(current) || HEAP_FLAG.test(execArgv.join(' '))) {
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

function isMajorCollection(entry) {
    return (
        'detail' in entry &&
        typeof entry.detail === 'object' &&
        entry.detail !== null &&
        'kind' in entry.detail &&
        entry.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR
    );
}

function installPeakHeapReporter() {
    let peakAfterMajorCollection = 0;
    const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            if (isMajorCollection(entry)) {
                peakAfterMajorCollection = Math.max(peakAfterMajorCollection, process.memoryUsage().heapUsed);
            }
        }
    });
    observer.observe({ entryTypes: ['gc'] });

    process.on('exit', () => {
        observer.disconnect();
        const peak = peakAfterMajorCollection > 0 ? peakAfterMajorCollection : process.memoryUsage().heapUsed;
        const limit = getHeapStatistics().heap_size_limit;
        // maxRSS is reported in KiB and covers this parent process only because each cruise runs in its own child
        // process.
        const resident = process.resourceUsage().maxRSS * 1024;
        process.stdout.write(
            `deps:validate peak heap ${toMib(peak)} MiB of ${toMib(limit)} MiB (peak resident memory ${toMib(resident)} MiB)\n`
        );
    });
}

function ensureHeapCeiling() {
    const { env, raised } = boundariesEnvironment(process.env, process.execArgv);
    if (!raised) {
        return false;
    }

    const result = spawnSync(
        process.execPath,
        [...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
        { stdio: 'inherit', env }
    );
    if (result.error) {
        console.error(String(result.error.message ?? result.error));
        process.exit(1);
    }
    if (result.signal) {
        process.kill(process.pid, result.signal);
        process.exit(1);
    }
    process.exit(result.status ?? 1);
}

function collectStaticState() {
    const {
        findings: guardFindings,
        contractReexportRows,
        files,
        sourceFiles,
        sourceFileFor,
    } = buildStaticGuardState(root);
    const moduleTierManifest = loadModuleTierManifest(root);
    const moduleTierState = collectModuleTierState({
        repositoryRoot: root,
        files,
        sourceFileFor,
        manifest: moduleTierManifest,
    });
    const workerSpawnState = computeWorkerSpawnRows({ files: sourceFiles, sourceFileFor, repositoryRoot: root });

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
    if (ensureHeapCeiling()) {
        return;
    }

    installPeakHeapReporter();
    const {
        staticFindings,
        contractReexportRows,
        workerSpawnRows,
        moduleTierManifest,
        moduleTierState,
        rowDetails,
    } = collectStaticState();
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
        if (name === 'main') {
            // Retain only warning rows so the full main graph can be collected before the remaining cruises run.
            mainWarnings = retainWarningViolations(cruise);
        }
        valid = validateGate(name, cruise, rowDetails) && valid;
    }
    const moduleTiersValid = validateModuleTiers(moduleTierState, moduleTierManifest, rowDetails);
    const warningCensusValid = validateWarningCensus(mainWarnings, root);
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

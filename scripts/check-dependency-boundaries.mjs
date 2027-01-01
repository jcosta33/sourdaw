#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
    const staticFindings = [...guardFindings, ...moduleTierState.findings];
    const workerSpawnState = computeWorkerSpawnRows({ files: sourceFiles, sourceFileFor, repositoryRoot: root });
    const staticRows = {
        contractReexports: contractReexportRows,
        workerSpawns: workerSpawnState.rows,
    };
    const rowDetails = new Map([...moduleTierState.details, ...workerSpawnState.details]);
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

    let valid = true;
    let mainCruise = null;
    for (const [name, gate] of Object.entries(gates)) {
        const cruise = gate.static ? staticRows[name] : runCruise(gate);
        if (name === 'main') {
            mainCruise = cruise;
        }
        valid = validateGate(name, cruise, rowDetails) && valid;
    }
    const moduleTiersValid = validateModuleTiers(moduleTierState, moduleTierManifest, rowDetails);
    const warningCensusValid = validateWarningCensus(mainCruise, root);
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

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';

import { compareRows, keyOf, sortRows } from './gate-rows.mjs';
import {
    collectModuleSpecifiers,
    comparePaths,
    moduleSpecifierRepoPath,
    root,
    scriptKindFor,
    sourceFilePath,
    specFilePath,
    toPosixPath,
    ts,
    walkFiles,
} from './source-environment.mjs';

const require = createRequire(import.meta.url);

// Module tiers: the tier manifest places every module in a tier and says which tiers it may depend
// on. File-level `no-circular` cannot see a cycle that runs through many modules,
// so this gate aggregates imports to module pairs and checks the pairs, not the files.
//
// The edge set is every import, re-export, dynamic `import()` and `import()` type from production
// code of one module into another. Type-only edges stay in: measurement showed that value-only
// edges give the same cycle, and a type edge still couples the modules' languages. Presentation
// code on either end is excluded because a presentation projection is a layer allowed to read
// widely, and tests, test helpers and specs are not shipped.
//
// The gate has no baseline file. Its only known rows are the manifest's `allowedCycles` and
// `acceptedTierEdges`, each carrying its reason, so an allowance is a reviewed manifest change and
// `--write-baseline` cannot bless a new cycle or edge.
export const moduleTierManifestPath = 'scripts/boundaries/dependency-cruiser.module-tiers.cjs';
const moduleFilePath = /^src\/modules\/([^/]+)(?:\/(.*))?$/;

const nonProductionModuleSegment = /(?:^|\/)(?:__tests__|testing|presentations)\//;
const presentationModuleSegment = /(?:^|\/)presentations(?:\/|$)/;

function moduleLocation(repoPath) {
    const match = moduleFilePath.exec(repoPath);
    return match ? { module: match[1], innerPath: match[2] ?? '' } : null;
}

function isModuleEdgeOrigin(repoPath) {
    const location = moduleLocation(repoPath);
    return (
        location !== null &&
        sourceFilePath.test(repoPath) &&
        !specFilePath.test(repoPath) &&
        !nonProductionModuleSegment.test(location.innerPath)
    );
}

// Returns one `{ from, to, example }` per module pair; the example is the first `file:line`
// in path order, which keeps failure messages stable between runs.
function collectModuleEdges({ files, sourceFileFor }) {
    const edgesByKey = new Map();
    for (const { absolutePath, repoPath } of files) {
        if (!isModuleEdgeOrigin(repoPath)) {
            continue;
        }
        const sourceFile = sourceFileFor(absolutePath);
        if (!sourceFile) {
            continue;
        }
        const from = moduleLocation(repoPath).module;
        for (const { text, line } of collectModuleSpecifiers(sourceFile)) {
            const targetPath = moduleSpecifierRepoPath(text, repoPath);
            const target = targetPath ? moduleLocation(targetPath) : null;
            if (!target || target.module === from || presentationModuleSegment.test(target.innerPath)) {
                continue;
            }
            const key = `${from}\u0000${target.module}`;
            if (!edgesByKey.has(key)) {
                edgesByKey.set(key, { from, to: target.module, example: `${repoPath}:${line}` });
            }
        }
    }
    return [...edgesByKey.values()];
}

function findModuleManifestFindings({ moduleNames, manifest }) {
    const tierNames = new Set(manifest.tiers.map((tier) => tier.name));
    const findings = [];
    for (const tier of manifest.tiers) {
        for (const allowed of tier.mayDependOn) {
            if (!tierNames.has(allowed)) {
                findings.push(`tier "${tier.name}" may depend on unknown tier "${allowed}"`);
            }
        }
    }
    for (const [name, entry] of Object.entries(manifest.modules)) {
        if (!moduleNames.includes(name)) {
            findings.push(`module ${name} has a tier but no src/modules/${name} directory`);
        } else if (!tierNames.has(entry.tier)) {
            findings.push(`module ${name} names unknown tier "${entry.tier}"`);
        }
    }
    for (const name of moduleNames) {
        if (!Object.hasOwn(manifest.modules, name)) {
            findings.push(`module ${name} has no tier`);
        }
    }
    findings.push(...findAllowedCycleFindings(manifest), ...findAcceptedTierEdgeFindings(manifest));
    return findings.map((reason) => ({ file: moduleTierManifestPath, line: 1, reason }));
}

// Allowances: the manifest's `allowedCycles` and `acceptedTierEdges` are the only rows the gate
// accepts. An absent list allows nothing. Each entry must say why it stands, so an empty or
// missing reason is a manifest finding, never a silently accepted row.
function isNonEmptyText(value) {
    return typeof value === 'string' && value.trim() !== '';
}

function allowedCyclesOf(manifest) {
    return manifest.allowedCycles ?? [];
}

function acceptedTierEdgesOf(manifest) {
    return manifest.acceptedTierEdges ?? [];
}

function findAllowedCycleFindings(manifest) {
    const findings = [];
    const names = new Set();
    for (const [index, cycle] of allowedCyclesOf(manifest).entries()) {
        const label = isNonEmptyText(cycle.name) ? `allowed cycle "${cycle.name}"` : `allowed cycle #${index + 1}`;
        if (!isNonEmptyText(cycle.name)) {
            findings.push(`${label} has no name`);
        } else if (names.has(cycle.name)) {
            findings.push(`${label} is declared twice`);
        }
        names.add(cycle.name);
        const members = Array.isArray(cycle.members) ? cycle.members : [];
        if (new Set(members).size < 2 || new Set(members).size !== members.length) {
            findings.push(`${label} must list at least two distinct members`);
        }
        for (const member of members.filter((candidate) => !Object.hasOwn(manifest.modules, candidate))) {
            findings.push(`${label} names module ${member}, which has no tier`);
        }
        if (!isNonEmptyText(cycle.reason)) {
            findings.push(`${label} has no reason`);
        }
        if (!isNonEmptyText(cycle.retiredBy)) {
            findings.push(`${label} names no decision that would retire it`);
        }
    }
    return findings;
}

function findAcceptedTierEdgeFindings(manifest) {
    const findings = [];
    const seen = new Set();
    for (const edge of acceptedTierEdgesOf(manifest)) {
        const label = `accepted tier edge ${edge.from} → ${edge.to}`;
        const key = `${edge.from}\u0000${edge.to}`;
        if (seen.has(key)) {
            findings.push(`${label} is declared twice`);
        }
        seen.add(key);
        for (const end of [edge.from, edge.to].filter((name) => !Object.hasOwn(manifest.modules, name))) {
            findings.push(`${label} names module ${end}, which has no tier`);
        }
        if (!isNonEmptyText(edge.reason)) {
            findings.push(`${label} has no reason`);
        }
    }
    return findings;
}

function isTierEdgeAllowed(manifest, from, to) {
    const fromTier = manifest.modules[from]?.tier;
    const toTier = manifest.modules[to]?.tier;
    if (fromTier === toTier) {
        return true;
    }
    const tier = manifest.tiers.find((candidate) => candidate.name === fromTier);
    return tier?.mayDependOn.includes(toTier) ?? false;
}

// Tarjan's algorithm. Recursion depth is bounded by the module count.
function findStronglyConnectedComponents(nodes, successorsOf) {
    const indexOf = new Map();
    const lowLinkOf = new Map();
    const stack = [];
    const onStack = new Set();
    const components = [];

    const connect = (node) => {
        indexOf.set(node, indexOf.size);
        lowLinkOf.set(node, indexOf.get(node));
        stack.push(node);
        onStack.add(node);
        for (const successor of successorsOf(node)) {
            if (!indexOf.has(successor)) {
                connect(successor);
                lowLinkOf.set(node, Math.min(lowLinkOf.get(node), lowLinkOf.get(successor)));
            } else if (onStack.has(successor)) {
                lowLinkOf.set(node, Math.min(lowLinkOf.get(node), indexOf.get(successor)));
            }
        }
        if (lowLinkOf.get(node) !== indexOf.get(node)) {
            return;
        }
        const component = [];
        let member;
        do {
            member = stack.pop();
            onStack.delete(member);
            component.push(member);
        } while (member !== node);
        components.push(component);
    };

    for (const node of nodes) {
        if (!indexOf.has(node)) {
            connect(node);
        }
    }
    return components;
}

// Rows carry no file or line, so moving an import never stales an allowance; the example
// edge travels separately in `details`, keyed like the rows, for the failure message only.
export function computeModuleTierRows({ edges, manifest }) {
    const details = new Map();
    const tierRows = edges
        .filter(({ from, to }) => !isTierEdgeAllowed(manifest, from, to))
        .map(({ from, to, example }) => {
            const row = { type: 'module-tier', from, to };
            const fromTier = manifest.modules[from]?.tier;
            const toTier = manifest.modules[to]?.tier;
            details.set(keyOf(row), `${fromTier} may not depend on ${toTier}; e.g. ${example}`);
            return row;
        });

    const successors = new Map();
    for (const { from, to } of edges) {
        successors.set(from, [...(successors.get(from) ?? []), to]);
        successors.set(to, successors.get(to) ?? []);
    }
    const nodes = [...successors.keys()].sort(comparePaths);
    const cycleRows = findStronglyConnectedComponents(nodes, (node) => successors.get(node))
        .filter((component) => component.length > 1)
        .map((component) => ({ type: 'module-cycle', members: [...component].sort(comparePaths) }));

    return { rows: sortRows([...tierRows, ...cycleRows]), details };
}

function allowanceRows(manifest) {
    const cycleRows = allowedCyclesOf(manifest).map(({ members }) => ({
        type: 'module-cycle',
        members: [...members].sort(comparePaths),
    }));
    const tierRows = acceptedTierEdgesOf(manifest).map(({ from, to }) => ({ type: 'module-tier', from, to }));
    return sortRows([...tierRows, ...cycleRows]);
}

// The manifest's allowances are the gate's only known rows, compared exactly: a cycle that gains or
// loses a member is a different row, so it reports as novel beside its allowance reported as stale.
export function judgeModuleTierRows({ rows, manifest }) {
    return compareRows({ current: rows, known: allowanceRows(manifest) });
}

export function collectModuleTierState({ repositoryRoot, files, sourceFileFor, manifest }) {
    const moduleNames = readdirSync(resolve(repositoryRoot, 'src/modules'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(comparePaths);
    const findings = findModuleManifestFindings({ moduleNames, manifest });
    const edges = collectModuleEdges({ files, sourceFileFor });
    return { findings, ...computeModuleTierRows({ edges, manifest }) };
}

export function loadModuleTierManifest(repositoryRoot) {
    return require(resolve(repositoryRoot, moduleTierManifestPath));
}

export function findModuleTierState(repositoryRoot = root, manifest = loadModuleTierManifest(repositoryRoot)) {
    const files = walkFiles(resolve(repositoryRoot, 'src/modules')).map((absolutePath) => ({
        absolutePath,
        repoPath: toPosixPath(relative(repositoryRoot, absolutePath)),
    }));
    const sourceFileFor = (absolutePath) =>
        ts.createSourceFile(
            absolutePath,
            readFileSync(absolutePath, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            scriptKindFor(absolutePath)
        );
    return collectModuleTierState({ repositoryRoot, files, sourceFileFor, manifest });
}

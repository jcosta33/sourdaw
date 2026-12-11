import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { digest } from '#/utils/canonicalDigest';

import { getAgentProtocolManifest } from '../getAgentProtocolManifest';

const REPOSITORY_ROOT = resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * The evidence manifest is parsed with a local, minimal type rather than the generator's own
 * `parseEvidenceManifest`: nothing under `src/` may import from `scripts/`, since `scripts/`
 * already imports `src/` and `tsconfig.test.json` scopes its program to `src`.
 */
const EVIDENCE_MANIFEST_PATH = 'evidence/agent-campaign/manifest.json';

const CAPABILITY_INVENTORY_PATH = 'evidence/agent-campaign/capability-inventory.txt';

const REGENERATE_INVENTORY = 'pnpm test:run src/app/__tests__/agentCampaignBaseline.spec.ts --update';

type LocalEvidenceManifest = {
    schemaVersion: number;
    thresholds: { path: string; digest: string };
    capabilityInventory: { source: string; path: string };
    environment: readonly string[];
    tasks: readonly { id: string; gates: readonly string[] }[];
    suites: readonly { id: string; task: string }[];
    collisions: readonly { path: string; suites: readonly string[] }[];
};

/**
 * The exact collision list the committed manifest's suites produce, written by hand from that
 * manifest's fixtures rather than recomputed: recomputing with the production `sharedFixturePaths`
 * would prove the function agrees with itself, not that the committed manifest is correct.
 */
const EXPECTED_COLLISIONS: LocalEvidenceManifest['collisions'] = [
    {
        path: 'src/modules/AiRuntime/useCases/__tests__/agentRunRecovery.spec.ts',
        suites: ['AC-019', 'AC-024'],
    },
    {
        path: 'src/modules/AiRuntime/useCases/__tests__/agentRunWorkLease.spec.ts',
        suites: ['AC-019', 'AC-020'],
    },
];

/**
 * The build configuration is read as text rather than imported: it is outside every `tsconfig`
 * project, so importing it pulls an unchecked file into this spec's typecheck program.
 */
const VITE_CONFIG_PATH = 'vite.config.ts';

const TEST_ONLY_CHANNEL = /e2e|test-only|debug/iu;

const manifest = JSON.parse(
    readFileSync(resolve(REPOSITORY_ROOT, EVIDENCE_MANIFEST_PATH), 'utf8')
) as LocalEvidenceManifest;

function fileSha256(path: string): string {
    return createHash('sha256')
        .update(readFileSync(resolve(REPOSITORY_ROOT, path)))
        .digest('hex');
}

function requirementIds(): readonly string[] {
    return Array.from({ length: 63 }, (_unused, index) => `AC-${String(index + 1).padStart(3, '0')}`);
}

/** Keys of the `define` block, read from the build configuration's source. */
function defineKeys(source: string): readonly string[] {
    const block = /\n {4}define: \{\n(?<body>(?: {8}.*\n)*) {4}\},\n/u.exec(source);
    if (block?.groups?.body === undefined) {
        throw new Error(`${VITE_CONFIG_PATH}: no define block found`);
    }
    const keys: string[] = [];
    for (const match of block.groups.body.matchAll(/^ {8}(?<key>[A-Za-z_$][\w$]*):/gmu)) {
        keys.push(match.groups?.key ?? '');
    }
    return keys;
}

type InventoryEntry = { key: string; value: string };

type InventoryDrift = { added: readonly string[]; removed: readonly string[]; changed: readonly string[] };

function inventoryToken(token: string): string {
    if (/\s/u.test(token) || token.length === 0) {
        throw new Error(`capability inventory token ${JSON.stringify(token)} is empty or carries whitespace`);
    }
    return token;
}

/**
 * One entry per contract, carrying the digest of the contract without its operations, and one entry
 * per operation. A contract's digest would otherwise move with every operation it gains, so every
 * command registration would rewrite the same line.
 */
function liveInventory(): readonly InventoryEntry[] {
    return getAgentProtocolManifest().flatMap(({ operations, ...contract }) => [
        { key: `contract ${inventoryToken(contract.id)}`, value: digest(contract) },
        ...operations.map((operation) => ({
            key: `operation ${inventoryToken(contract.id)} ${inventoryToken(operation.name)}`,
            value: `${inventoryToken(operation.version)} ${inventoryToken(operation.availability)}`,
        })),
    ]);
}

function inventoryText(entries: readonly InventoryEntry[]): string {
    const lines = entries.map(({ key, value }) => `${key} ${value}`).sort();
    return `${lines.join('\n')}\n`;
}

/** A contract line's key is its first two tokens; an operation line's is its first three. */
function parseInventoryLine(line: string): InventoryEntry {
    const tokens = line.split(' ');
    const keyLength = tokens[0] === 'operation' ? 3 : 2;
    return { key: tokens.slice(0, keyLength).join(' '), value: tokens.slice(keyLength).join(' ') };
}

function committedInventory(): readonly InventoryEntry[] {
    const absolute = resolve(REPOSITORY_ROOT, CAPABILITY_INVENTORY_PATH);
    if (!existsSync(absolute)) {
        return [];
    }
    const lines = readFileSync(absolute, 'utf8').split('\n');
    return lines.filter((line) => line.length > 0).map(parseInventoryLine);
}

function inventoryDrift(committed: readonly InventoryEntry[], live: readonly InventoryEntry[]): InventoryDrift {
    const recorded = new Map(committed.map(({ key, value }) => [key, value]));
    const published = new Map(live.map(({ key, value }) => [key, value]));
    return {
        added: Array.from(published.keys())
            .filter((key) => !recorded.has(key))
            .sort(),
        removed: Array.from(recorded.keys())
            .filter((key) => !published.has(key))
            .sort(),
        changed: Array.from(published.keys())
            .filter((key) => recorded.has(key) && recorded.get(key) !== published.get(key))
            .sort(),
    };
}

function listedKeys(keys: readonly string[]): string {
    if (keys.length === 0) {
        return 'none';
    }
    return keys.join(', ');
}

function describeDrift({ added, removed, changed }: InventoryDrift): string {
    return [
        `${CAPABILITY_INVENTORY_PATH} differs from the live capability inventory`,
        `added: ${listedKeys(added)}`,
        `removed: ${listedKeys(removed)}`,
        `changed: ${listedKeys(changed)}`,
        `regenerate it with \`${REGENERATE_INVENTORY}\``,
    ].join('\n');
}

function stringLiterals(source: string): readonly string[] {
    const literals: string[] = [];
    for (const match of source.matchAll(/'([^'\\\n]*)'|"([^"\\\n]*)"/gu)) {
        literals.push(match[1] ?? match[2] ?? '');
    }
    return literals;
}

describe('agent campaign evidence baseline', () => {
    it('declares every requirement once, under exactly one task', () => {
        const ids = manifest.suites.map(({ id }) => id);

        expect(manifest.schemaVersion).toBe(2);
        expect(ids).toEqual(requirementIds());
        expect(new Set(ids).size).toBe(ids.length);
        expect(manifest.tasks.flatMap(({ gates }) => gates).sort()).toEqual(requirementIds());
        for (const suite of manifest.suites) {
            const owning = manifest.tasks.filter(({ gates }) => gates.includes(suite.id));
            expect(owning.map(({ id }) => id)).toEqual([suite.task]);
        }
    });

    it('names the capability inventory file rather than pinning its digest', () => {
        expect(manifest.capabilityInventory).toEqual({
            source: 'src/app/getAgentProtocolManifest.ts',
            path: CAPABILITY_INVENTORY_PATH,
        });
    });

    it('commits a non-empty capability inventory file', () => {
        const absolute = resolve(REPOSITORY_ROOT, CAPABILITY_INVENTORY_PATH);

        expect(existsSync(absolute), `${CAPABILITY_INVENTORY_PATH} is missing`).toBe(true);
        expect(readFileSync(absolute, 'utf8').trim()).not.toBe('');
    });

    it('commits the capability inventory the application publishes, one entry per line', async () => {
        const live = liveInventory();

        await expect(inventoryText(live)).toMatchFileSnapshot(
            resolve(REPOSITORY_ROOT, CAPABILITY_INVENTORY_PATH),
            describeDrift(inventoryDrift(committedInventory(), live))
        );
    });

    it('records the live digest of the thresholds and the environment inputs by path', () => {
        expect(manifest.thresholds.path).toBe('docs/architecture/agent-release-gates.md');
        expect(manifest.thresholds.digest).toBe(fileSha256(manifest.thresholds.path));
        expect(manifest.environment).toEqual([
            'package.json',
            'pnpm-lock.yaml',
            'Cargo.lock',
            'tsconfig.json',
            'vite.config.ts',
        ]);
    });

    it('records every fixture path more than one suite reads', () => {
        expect(manifest.collisions).toEqual(EXPECTED_COLLISIONS);
        expect(manifest.collisions.length).toBeGreaterThan(0);
    });
});

describe('agent campaign harness boundary', () => {
    it('ships no build-time define beyond the application version', () => {
        const source = readFileSync(resolve(REPOSITORY_ROOT, VITE_CONFIG_PATH), 'utf8');

        expect(defineKeys(source)).toEqual(['__APP_VERSION__']);
    });

    it('declares no test-only desktop channel', () => {
        const literals = stringLiterals(readFileSync(resolve(REPOSITORY_ROOT, 'electron/channels.ts'), 'utf8'));

        expect(literals.length).toBeGreaterThan(20);
        expect(literals.filter((literal) => TEST_ONLY_CHANNEL.test(literal))).toEqual([]);
    });
});

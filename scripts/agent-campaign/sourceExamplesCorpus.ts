import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { asRecord } from './evidenceManifest.ts';

/** The AC-056 corpus is pinned in the manifest and also read by release evaluation. */
export const SOURCE_EXAMPLES_CORPUS_PATH = 'evidence/agent-campaign/corpora/source-examples.json';

const SOURCE_EXAMPLE_DISPOSITIONS = ['recovered', 'adopted', 'withdrawn', 'deferred', 'unrecovered'] as const;

type SourceExampleDisposition = (typeof SOURCE_EXAMPLE_DISPOSITIONS)[number];

type SourceExample = { id: string; disposition: SourceExampleDisposition };

function isNonemptyText(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isCalendarDate(value: unknown): boolean {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
        return false;
    }
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateSourceExampleDecision(value: unknown, label: string): void {
    const { issue, date } = asRecord(value, label);
    if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1) {
        throw new TypeError(`${label}.issue: expected a positive issue number`);
    }
    if (!isCalendarDate(date)) {
        throw new TypeError(`${label}.date: expected a calendar date in YYYY-MM-DD form`);
    }
}

function validateAdoptedSourceExample(
    entry: Record<string, unknown>,
    label: string,
    scenarioSpecs: readonly string[]
): void {
    validateSourceExampleDecision(entry.decision, `${label}.decision`);
    if (!isNonemptyText(entry.prompt)) {
        throw new TypeError(`${label}.prompt: expected the adopted request text`);
    }
    if (typeof entry.spec !== 'string' || !entry.spec.endsWith('.spec.ts') || !scenarioSpecs.includes(entry.spec)) {
        throw new TypeError(`${label}.spec: expected a scenario spec run by AC-056`);
    }
    if (
        !Array.isArray(entry.actionTypes) ||
        entry.actionTypes.length === 0 ||
        !entry.actionTypes.every(isNonemptyText)
    ) {
        throw new TypeError(`${label}.actionTypes: expected at least one command name`);
    }
    if (
        !Array.isArray(entry.risk) ||
        entry.risk.length !== entry.actionTypes.length ||
        !entry.risk.every(isNonemptyText)
    ) {
        throw new TypeError(`${label}.risk: expected one descriptor risk per action`);
    }
}

function validateWithdrawnSourceExample(entry: Record<string, unknown>, label: string): void {
    validateSourceExampleDecision(entry.decision, `${label}.decision`);
    if (!isNonemptyText(entry.reason)) {
        throw new TypeError(`${label}.reason: expected the reason for withdrawal`);
    }
    if (
        entry.spec !== null ||
        !Array.isArray(entry.actionTypes) ||
        entry.actionTypes.length > 0 ||
        !Array.isArray(entry.risk) ||
        entry.risk.length > 0 ||
        entry.prompt !== undefined
    ) {
        throw new TypeError(`${label}: a withdrawn example must carry no prompt, spec, actions or risks`);
    }
}

function parseSourceExample(value: unknown, label: string, scenarioSpecs: readonly string[]): SourceExample {
    const entry = asRecord(value, label);
    if (typeof entry.id !== 'string' || !/^(?:EX|MF)-\d{2,}$/u.test(entry.id)) {
        throw new TypeError(`${label}.id: expected an EX or MF example ID`);
    }
    const disposition = SOURCE_EXAMPLE_DISPOSITIONS.find((candidate) => candidate === entry.disposition);
    if (disposition === undefined) {
        throw new Error(`${label}.disposition: unknown disposition ${JSON.stringify(entry.disposition)}`);
    }
    if (disposition === 'adopted') {
        validateAdoptedSourceExample(entry, label, scenarioSpecs);
    }
    if (disposition === 'withdrawn') {
        validateWithdrawnSourceExample(entry, label);
    }
    return { id: entry.id, disposition };
}

/** Parses the corpus with the same strict, throw-on-shape-mismatch style as `evidenceManifest.ts`. */
function parseSourceExamplesCorpus(text: string, scenarioSpecs: readonly string[]): readonly SourceExample[] {
    const root = asRecord(JSON.parse(text), SOURCE_EXAMPLES_CORPUS_PATH);
    if (root.schemaVersion !== 2) {
        throw new TypeError(`${SOURCE_EXAMPLES_CORPUS_PATH}.schemaVersion: expected 2`);
    }
    if (!Array.isArray(root.examples) || root.examples.length === 0) {
        throw new TypeError(`${SOURCE_EXAMPLES_CORPUS_PATH}.examples: expected a nonempty array`);
    }
    const ids = new Set<string>();
    return root.examples.map((example, index) => {
        const label = `${SOURCE_EXAMPLES_CORPUS_PATH}.examples[${index}]`;
        const parsed = parseSourceExample(example, label, scenarioSpecs);
        if (ids.has(parsed.id)) {
            throw new TypeError(`${label}: duplicate source example ID ${parsed.id}`);
        }
        ids.add(parsed.id);
        return parsed;
    });
}

/**
 * Undecided source examples and an absent corpus block release in addition to the suite records.
 */
export function readSourceExampleReleaseBlockers(root: string, scenarioSpecs: readonly string[]): readonly string[] {
    const absolute = resolve(root, SOURCE_EXAMPLES_CORPUS_PATH);
    if (!existsSync(absolute)) {
        return ['source examples corpus missing'];
    }
    return parseSourceExamplesCorpus(readFileSync(absolute, 'utf8'), scenarioSpecs)
        .filter((example) => example.disposition === 'unrecovered')
        .map((example) => `source-example ${example.id}: unrecovered`);
}

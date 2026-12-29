import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
    GRAND_BOULE_MEASUREMENT_SOURCE_FILES,
    grandBouleMeasurementSourcePaths,
} from '../../crates/daw-dsp/benches/wasm/measurementCensus.mjs';
import { assertGeneratedRegionMatches } from '../../crates/daw-dsp/benches/wasm/renderTable.mjs';

const FULL_HEXADECIMAL_GIT_REVISION = /^[0-9a-f]{40}$/u;

function assertGrandBouleRevisionIsCommit(root: string, revision: string): void {
    const objectType = execFileSync('git', ['cat-file', '-t', revision], { cwd: root, encoding: 'utf8' }).trim();
    if (objectType !== 'commit') {
        throw new Error(`Grand Boule measurement source revision is a ${objectType} object`);
    }
}

type GrandBouleRevisionProbe =
    | { status: 'commit' }
    | { error: unknown; status: 'not-commit' };

type GrandBouleMeasurementVerification = {
    ok?: boolean;
    detail?: string;
};

type GrandBouleMeasurementRow = {
    id?: string;
    costSite?: string;
    warmVerify?: GrandBouleMeasurementVerification;
    lateVerify?: GrandBouleMeasurementVerification;
    stats?: { n?: number };
    sampleCount?: number;
};

type GrandBouleMeasurementData = {
    sourceRevision?: string;
    sourceDigests?: Record<string, string>;
    machine?: { gitSha?: string; workingTree?: string; takenAt?: string };
    options?: { measureQuanta?: number };
    rows?: GrandBouleMeasurementRow[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
    return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
    return value === undefined || typeof value === 'number';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
    return value === undefined || typeof value === 'boolean';
}

function isStringRecord(value: unknown): value is Record<string, string> {
    if (!isRecord(value)) {
        return false;
    }
    return Object.values(value).every((entry) => typeof entry === 'string');
}

function isGrandBouleMeasurementMachine(
    value: unknown
): value is { gitSha?: string; workingTree?: string; takenAt?: string } | undefined {
    if (value === undefined) {
        return true;
    }
    if (!isRecord(value)) {
        return false;
    }
    return (
        isOptionalString(value.gitSha) &&
        isOptionalString(value.workingTree) &&
        isOptionalString(value.takenAt)
    );
}

function isGrandBouleMeasurementOptions(value: unknown): value is { measureQuanta?: number } | undefined {
    if (value === undefined) {
        return true;
    }
    if (!isRecord(value)) {
        return false;
    }
    return isOptionalNumber(value.measureQuanta);
}

function isGrandBouleMeasurementVerification(
    value: unknown
): value is GrandBouleMeasurementVerification | undefined {
    if (value === undefined) {
        return true;
    }
    if (!isRecord(value)) {
        return false;
    }
    return isOptionalBoolean(value.ok) && isOptionalString(value.detail);
}

function isGrandBouleMeasurementStats(value: unknown): value is { n?: number } | undefined {
    if (value === undefined) {
        return true;
    }
    if (!isRecord(value)) {
        return false;
    }
    return isOptionalNumber(value.n);
}

function isGrandBouleMeasurementRow(value: unknown): value is GrandBouleMeasurementRow {
    if (!isRecord(value)) {
        return false;
    }
    return (
        isOptionalString(value.id) &&
        isOptionalString(value.costSite) &&
        isGrandBouleMeasurementVerification(value.warmVerify) &&
        isGrandBouleMeasurementVerification(value.lateVerify) &&
        isGrandBouleMeasurementStats(value.stats) &&
        isOptionalNumber(value.sampleCount)
    );
}

function isGrandBouleMeasurementRows(value: unknown): value is GrandBouleMeasurementRow[] | undefined {
    if (value === undefined) {
        return true;
    }
    return Array.isArray(value) && value.every(isGrandBouleMeasurementRow);
}

function isGrandBouleMeasurementData(value: unknown): value is GrandBouleMeasurementData {
    if (!isRecord(value)) {
        return false;
    }
    return (
        isOptionalString(value.sourceRevision) &&
        (value.sourceDigests === undefined || isStringRecord(value.sourceDigests)) &&
        isGrandBouleMeasurementMachine(value.machine) &&
        isGrandBouleMeasurementOptions(value.options) &&
        isGrandBouleMeasurementRows(value.rows)
    );
}

function probeGrandBouleRevision(root: string, revision: string): GrandBouleRevisionProbe {
    try {
        assertGrandBouleRevisionIsCommit(root, revision);
        return { status: 'commit' };
    } catch (error) {
        return { error, status: 'not-commit' };
    }
}

function fetchGrandBouleRevision(root: string, revision: string): GrandBouleRevisionProbe {
    try {
        execFileSync(
            'git',
            ['-c', 'credential.interactive=false', 'fetch', '--no-tags', '--depth', '1', 'origin', revision],
            {
                cwd: root,
                env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
                stdio: 'ignore',
                timeout: 10_000,
            }
        );
    } catch {
        return probeGrandBouleRevision(root, revision);
    }
    return probeGrandBouleRevision(root, revision);
}

/**
 * A shallow checkout (`actions/checkout` defaults to `fetch-depth: 1`) keeps only the tip
 * commit's object graph, so an older `sourceRevision` an earlier commit pinned is genuinely
 * absent even though it is a real ancestor of HEAD. `git show` cannot materialize a commit it
 * has never fetched, so deepen just that one revision on demand before reading it. A developer
 * clone, and any checkout that already fetched full history, already has the object and this is
 * a no-op probe.
 */
function ensureGrandBouleRevisionFetched(root: string, revision: string): void {
    if (probeGrandBouleRevision(root, revision).status === 'commit') {
        return;
    }
    const probe = fetchGrandBouleRevision(root, revision);
    if (probe.status === 'not-commit') {
        throw probe.error;
    }
}

function assertGrandBouleMeasurementPopulation(data: GrandBouleMeasurementData): void {
    const measureQuanta = data.options?.measureQuanta;
    if (typeof measureQuanta !== 'number' || !Number.isInteger(measureQuanta) || measureQuanta < 1) {
        throw new Error('Grand Boule measurement options.measureQuanta must be a positive integer');
    }
    for (const row of data.rows ?? []) {
        if (row.stats?.n === measureQuanta && row.sampleCount === measureQuanta) {
            continue;
        }
        throw new Error(
            `Grand Boule measurement populations disagree for row ${String(row.id)}: stats.n ${String(row.stats?.n)}, sampleCount ${String(row.sampleCount)}, options.measureQuanta ${measureQuanta}`
        );
    }
}

function assertGrandBouleMeasurementRevision(data: GrandBouleMeasurementData): string {
    const revision = data.sourceRevision;
    if (!revision || !FULL_HEXADECIMAL_GIT_REVISION.test(revision)) {
        throw new Error('Grand Boule measurement source revision must be a full hexadecimal commit ID');
    }
    if (revision !== data.machine?.gitSha || data.machine.workingTree !== 'clean') {
        throw new Error('Grand Boule measurement must name one clean implementation source revision');
    }
    return revision;
}

function assertGrandBouleMeasurementCensus(data: GrandBouleMeasurementData, censusPaths: string[]): void {
    const digestPaths = Object.keys(data.sourceDigests ?? {}).sort();
    if (JSON.stringify(digestPaths) !== JSON.stringify(censusPaths)) {
        throw new Error(
            'Grand Boule measurement source-digest census disagrees with the compile-time closure census (#3005); ' +
                'regenerate quantum-cost-table.json by reference-machine re-measurement'
        );
    }
}

function assertGrandBouleMeasurementTimestamp(
    root: string,
    data: GrandBouleMeasurementData,
    revision: string
): void {
    const commitDate = execFileSync('git', ['show', '-s', '--format=%cI', revision], {
        cwd: root,
        encoding: 'utf8',
    }).trim();
    const takenAt = data.machine?.takenAt;
    if (!takenAt || Number.isNaN(Date.parse(takenAt))) {
        throw new Error('Grand Boule measurement must carry a parseable takenAt timestamp');
    }
    if (Date.parse(takenAt) < Date.parse(commitDate)) {
        throw new Error(
            `Grand Boule measurement takenAt ${takenAt} predates its source revision ${revision} (${commitDate}) — ` +
                'the measurement was re-stamped without re-measuring'
        );
    }
}

function assertGrandBouleMeasurementSourceDigests(
    root: string,
    data: GrandBouleMeasurementData,
    revision: string,
    censusPaths: string[]
): void {
    for (const path of censusPaths) {
        let sourceAtRevision: Buffer;
        try {
            sourceAtRevision = execFileSync('git', ['show', `${revision}:${path}`], { cwd: root });
        } catch {
            throw new Error(`Grand Boule measurement source revision ${revision} cannot provide ${path}`);
        }
        const recordedDigest = data.sourceDigests![path]!;
        const revisionDigest = createHash('sha256').update(sourceAtRevision).digest('hex');
        if (recordedDigest !== revisionDigest) {
            throw new Error(`Grand Boule measurement recorded digest does not match source revision for ${path}`);
        }
        const currentDigest = createHash('sha256')
            .update(readFileSync(resolve(root, path)))
            .digest('hex');
        if (recordedDigest !== currentDigest) {
            throw new Error(`Grand Boule measurement current source digest drifted for ${path}`);
        }
    }
}

function assertGrandBouleMeasuredRow(data: GrandBouleMeasurementData): {
    lateDetail: string;
    warmDetail: string;
} {
    const rows = data.rows?.filter((row) => row.id === 'grand_boule') ?? [];
    const row = rows[0];
    const exactVoiceProof = /active_voices\(\)\s*=\s*64,\s*expected\s+64/u;
    const warmDetail = row?.warmVerify?.detail;
    const lateDetail = row?.lateVerify?.detail;
    if (
        rows.length !== 1 ||
        row?.costSite !== 'worker' ||
        row.warmVerify?.ok !== true ||
        row.lateVerify?.ok !== true ||
        warmDetail === undefined ||
        lateDetail === undefined ||
        !exactVoiceProof.test(warmDetail) ||
        !exactVoiceProof.test(lateDetail)
    ) {
        throw new Error('Grand Boule measured row must prove exactly 64 active voices before and after timing');
    }
    return { lateDetail, warmDetail };
}

function assertGrandBouleMeasurementMarkdown(
    data: GrandBouleMeasurementData,
    markdown: string,
    revision: string,
    details: { lateDetail: string; warmDetail: string }
): void {
    assertGeneratedRegionMatches(markdown, data);
    for (const required of [revision, details.warmDetail, details.lateDetail]) {
        if (!markdown.includes(required)) {
            throw new Error(`Grand Boule JSON and Markdown measurement tables disagree on ${required}`);
        }
    }
    for (const [path, digest] of Object.entries(data.sourceDigests ?? {})) {
        if (!markdown.includes(path) || !markdown.includes(`sha256:${digest}`)) {
            throw new Error(`Grand Boule Markdown measurement provenance omits ${path}`);
        }
    }
}

export function assertGrandBouleMeasurementAdmission(root: string): void {
    const jsonPath = 'crates/daw-dsp/benches/quantum-cost-table.json';
    const markdownPath = 'crates/daw-dsp/benches/quantum-cost-table.md';
    const parsed: unknown = JSON.parse(readFileSync(resolve(root, jsonPath), 'utf8'));
    if (!isGrandBouleMeasurementData(parsed)) {
        throw new Error('Grand Boule measurement table has an invalid JSON structure');
    }
    const data = parsed;
    const revision = assertGrandBouleMeasurementRevision(data);
    const censusPaths = grandBouleMeasurementSourcePaths(root);
    assertGrandBouleMeasurementCensus(data, censusPaths);
    try {
        ensureGrandBouleRevisionFetched(root, revision);
    } catch {
        throw new Error(
            `Grand Boule measurement source revision ${revision} cannot provide ${GRAND_BOULE_MEASUREMENT_SOURCE_FILES[0]}`
        );
    }
    assertGrandBouleMeasurementTimestamp(root, data, revision);
    assertGrandBouleMeasurementSourceDigests(root, data, revision, censusPaths);
    const details = assertGrandBouleMeasuredRow(data);
    assertGrandBouleMeasurementPopulation(data);
    const markdown = readFileSync(resolve(root, markdownPath), 'utf8');
    assertGrandBouleMeasurementMarkdown(data, markdown, revision, details);
}

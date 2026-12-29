import { createHash } from 'node:crypto';
import { extname } from 'node:path';

import { DEPENDENCY_LICENSE_REPORT_PATH } from '../dependencyLicenseReport.ts';
import { licenceSnapshotError } from '../releaseInventoryLicenceSnapshots.ts';
import { rustStringLiterals, stringLiterals } from '../releaseInventoryStringLiterals.ts';
import {
    GRAND_BOULE_RELEASE_REGISTRY,
    grandBouleReleaseInventoryContract,
} from './grand-boule-release.ts';
import {
    REQUIRED_SNAPSHOT_PATHS,
    RETENTION_CLASSES,
    SNAPSHOT_DIGEST_SURFACES,
    TRADEMARK_NOTICE_PATH,
    type ExternalReference,
    type ReleaseInventory,
    type ReleaseSurface,
    type RepositorySnapshot,
} from './contracts.ts';
import {
    isCanonicalPathAddress,
    pathAddressedSha256,
    sortedUnique,
} from './repository-read.ts';

const scannedExtensions = new Set(['.js', '.json', '.mjs', '.plist', '.py', '.rs', '.sh', '.ts', '.tsx', '.xml']);
const markExtensions = new Set([...scannedExtensions, '.css', '.html', '.md', '.toml', '.txt', '.yaml', '.yml']);
const ignoredUrlHosts = new Set([
    '127.0.0.1',
    'emscripten.org',
    'localhost',
    'schemas.android.com',
    'schemas.microsoft.com',
    'www.apple.com',
    'www.w3.org',
]);

function digestEntryLabel(entry: string): string {
    return entry.slice(entry.lastIndexOf(':') + 1);
}

// Only Grand Boule's boundaries currently produce tracked-set entries,
// so this is the one place a differing label can resolve to a tracked set of
// paths worth printing; every other surface's digests stay unannotated.
function grandBouleTrackedSetPathspecsForLabel(digestLabel: string): readonly string[] | undefined {
    return GRAND_BOULE_RELEASE_REGISTRY.boundaries.find((boundary) => boundary.digestLabel === digestLabel)
        ?.gitPathspecs;
}

// `recorded` comes straight from parsed JSON, so an element can be anything;
// a typeof guard keeps a non-string entry out of digestEntryLabel instead of
// laundering it through a cast.
function labelableRecordedEntries(recorded: unknown): { entries: string[]; invalidIndexes: number[] } {
    const entries: string[] = [];
    const invalidIndexes: number[] = [];
    if (!Array.isArray(recorded)) {
        return { entries, invalidIndexes };
    }
    for (const [index, entry] of (recorded as unknown[]).entries()) {
        if (typeof entry === 'string') {
            entries.push(entry);
        } else {
            invalidIndexes.push(index);
        }
    }
    return { entries, invalidIndexes };
}

// Folding entries into a Map by label is lossy: a duplicated label keeps only
// its last write, and a pure reordering produces the same Map either way. So
// when assertSurfaceContract has already decided the two arrays differ but no
// per-label line was emitted, the difference is one of those two shapes —
// name it directly rather than leaving a bare header and remedy with nothing
// between them.
function describeUnlabeledDigestsDifference(recordedEntries: readonly string[], current: readonly string[]): string[] {
    const recordedLabels = recordedEntries.map(digestEntryLabel);
    const duplicateLabels = [
        ...new Set(recordedLabels.filter((digestLabel, index) => recordedLabels.indexOf(digestLabel) !== index)),
    ];
    if (duplicateLabels.length > 0) {
        return duplicateLabels.map((digestLabel) => {
            const count = recordedLabels.filter((candidate) => candidate === digestLabel).length;
            return `  ${digestLabel}: recorded ${count} entries where one is expected`;
        });
    }
    return [
        `  recorded order differs from the tree; recorded: [${recordedLabels.join(', ')}] current: [${current
            .map(digestEntryLabel)
            .join(', ')}]`,
    ];
}

// A `digests` mismatch on its own names neither the offending boundary nor the
// remedy, and a stale entry differs from a current one by nothing a caller
// can eyeball in a long list, so `field does not match
// provenance` alone leaves whoever hits it grepping the boundary registry by
// hand. Pairing recorded and current entries by their trailing label instead
// names exactly what drifted and where to fix it.
function formatDigestsMismatch(recorded: unknown, current: readonly string[], label: string): string {
    const { entries: recordedEntries, invalidIndexes } = labelableRecordedEntries(recorded);
    const recordedByLabel = new Map(recordedEntries.map((entry) => [digestEntryLabel(entry), entry]));
    const currentByLabel = new Map(current.map((entry) => [digestEntryLabel(entry), entry]));
    const orderedLabels = [
        ...currentByLabel.keys(),
        ...Array.from(recordedByLabel.keys()).filter((digestLabel) => !currentByLabel.has(digestLabel)),
    ];

    const lines = [`${label} release inventory digests does not match provenance`];
    for (const index of invalidIndexes) {
        lines.push(`  ${index}: recorded entry is not a string`);
    }
    let namedADifference = invalidIndexes.length > 0;
    for (const digestLabel of orderedLabels) {
        const recordedEntry = recordedByLabel.get(digestLabel);
        const currentEntry = currentByLabel.get(digestLabel);
        if (recordedEntry === currentEntry) {
            continue;
        }
        namedADifference = true;
        lines.push(
            `  ${digestLabel}: recorded ${recordedEntry ?? 'nothing'} but the tree now yields ${currentEntry ?? 'nothing'}`
        );
        const trackedSetPathspecs = grandBouleTrackedSetPathspecsForLabel(digestLabel);
        if (trackedSetPathspecs !== undefined) {
            lines.push(`    tracked set: ${trackedSetPathspecs.join(', ')}`);
        }
    }
    if (!namedADifference) {
        lines.push(...describeUnlabeledDigestsDifference(recordedEntries, current));
    }
    lines.push(
        `Replace the recorded entries above in release/open-source-inventory.json (surface "${label}") if the change is intended; a content-pinned tracked-set digest changes when a file in its boundary changes (run pnpm release:restamp:tracked-set), and a label-only tracked-set entry changes only when the boundary registry's labels change.`
    );
    return lines.join('\n');
}

export function assertSurfaceContract(
    surface: Partial<ReleaseSurface> | undefined,
    expected: Partial<ReleaseSurface>,
    label: string
): void {
    for (const [field, value] of Object.entries(expected)) {
        const recorded = surface?.[field as keyof ReleaseSurface];
        if (JSON.stringify(recorded) === JSON.stringify(value)) {
            continue;
        }
        if (field === 'digests' && Array.isArray(value)) {
            throw new Error(formatDigestsMismatch(recorded, value, label));
        }
        throw new Error(`${label} release inventory ${field} does not match provenance`);
    }
}

export function assertGrandBouleReleaseInventory(root: string, surface: Partial<ReleaseSurface> | undefined): void {
    assertSurfaceContract(surface, grandBouleReleaseInventoryContract(root), 'Grand Boule');
}

export function isScannedSource(path: string): boolean {
    if (path === DEPENDENCY_LICENSE_REPORT_PATH) {
        return false;
    }
    if (!['crates/', 'electron/', 'public/', 'scripts/', 'server/', 'src/'].some((root) => path.startsWith(root))) {
        return false;
    }
    if (path.includes('/__tests__/') || path.includes('/tests/') || /\.(spec|test)\./.test(path)) {
        return false;
    }
    if (path.endsWith('package-lock.json')) {
        return false;
    }
    return scannedExtensions.has(extname(path));
}

export function isMarkSource(path: string): boolean {
    if (path === DEPENDENCY_LICENSE_REPORT_PATH) {
        return false;
    }
    if (
        !['README.md', 'index.html'].includes(path) &&
        !['docs/', 'public/', 'src/'].some((root) => path.startsWith(root))
    ) {
        return false;
    }
    if (path.includes('/__tests__/') || path.includes('/tests/') || /\.(spec|test)\./.test(path)) {
        return false;
    }
    return markExtensions.has(extname(path));
}

export function containsMark(contents: string, value: string): boolean {
    const escaped = value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^A-Za-z0-9])${escaped}(?=$|[^A-Za-z0-9])`, 'i').test(contents);
}

function canonicalizeTemplate(value: string): { value: string; templateSha256?: string } {
    let canonical = '';
    let dynamic = false;
    for (let index = 0; index < value.length; index += 1) {
        if (value[index] !== '$' || value[index + 1] !== '{') {
            canonical += value[index];
            continue;
        }

        dynamic = true;
        let depth = 1;
        let quote: string | undefined;
        index += 2;
        for (; index < value.length && depth > 0; index += 1) {
            const character = value[index]!;
            if (quote !== undefined) {
                if (character === '\\') {
                    index += 1;
                } else if (character === quote) {
                    quote = undefined;
                }
            } else if (character === "'" || character === '"' || character === '`') {
                quote = character;
            } else if (character === '{') {
                depth += 1;
            } else if (character === '}') {
                depth -= 1;
            }
        }
        index -= 1;
        canonical += '${slot}';
    }
    if (!dynamic) {
        return { value: canonical };
    }
    return { value: canonical, templateSha256: createHash('sha256').update(value).digest('hex') };
}

function isExternalUrl(value: string): boolean {
    if (value.startsWith('stun:') || value.startsWith('turn:')) {
        return true;
    }
    try {
        const url = new URL(value.replaceAll('${slot}', '1'));
        return (
            !ignoredUrlHosts.has(url.hostname) &&
            !url.hostname.endsWith('.example') &&
            !url.hostname.endsWith('.example.com') &&
            !url.hostname.endsWith('.invalid') &&
            !url.hostname.endsWith('.localhost')
        );
    } catch {
        return false;
    }
}

export function externalReferences(path: string, contents: string): Array<Omit<ExternalReference, 'file'>> {
    const references: Array<Omit<ExternalReference, 'file'>> = [];
    const literals = extname(path) === '.rs' ? rustStringLiterals(contents) : stringLiterals(contents, path);
    for (const literal of literals) {
        const body = literal.replaceAll('\\/', '/');
        const canonical = canonicalizeTemplate(body);
        const urls = canonical.value.match(/(?:https?|wss?):\/\/[^\s'"`<>\\)]+|(?:stun|turn):[^\s'"`<>\\)]+/g) ?? [];
        for (const url of urls) {
            const value = url.replace(/[;,]+$/, '');
            if (isExternalUrl(value)) {
                const reference: Omit<ExternalReference, 'file'> = { value };
                if (canonical.templateSha256) {
                    reference.templateSha256 = canonical.templateSha256;
                }
                references.push(reference);
            }
        }
    }
    if (/\bnew\s+WebSocket\s*\(/.test(contents)) {
        references.push({ value: 'runtime:WebSocket' });
    }
    if (/\bnew\s+WebSocketServer\s*\(/.test(contents)) {
        references.push({ value: 'runtime:WebSocketServer' });
    }
    return references;
}

function pathMatches(rule: string, path: string): boolean {
    if (rule.endsWith('/**')) {
        const directory = rule.slice(0, -3);
        return path === directory || path.startsWith(`${directory}/`);
    }
    if (!rule.includes('*')) {
        return rule === path;
    }
    const expression = rule.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*');
    return new RegExp(`^${expression}$`, 'u').test(path);
}

function surfaceCoversPath(surface: ReleaseSurface, path: string): boolean {
    return surface.paths.some((rule) => pathMatches(rule, path));
}

function formatMissing(label: string, values: string[]): string | undefined {
    return values.length === 0 ? undefined : `${label}:\n${values.map((value) => `- ${value}`).join('\n')}`;
}

export function referenceKey(reference: ExternalReference): string {
    return `${reference.file}\u0000${reference.value}\u0000${reference.templateSha256 ?? ''}`;
}

function formatReferenceKey(key: string): string {
    const [file, value, templateSha256] = key.split('\u0000');
    return `${String(file)} -> ${String(value)}${templateSha256 ? ` [template sha256:${templateSha256}]` : ''}`;
}

type ReleaseInventoryErrors = Array<string | undefined>;

function validateSurfaceFields(surface: ReleaseSurface, errors: ReleaseInventoryErrors): void {
    for (const [field, values] of Object.entries({
        owner: [surface.owner],
        releaseModes: surface.releaseModes,
        paths: surface.paths,
        sources: surface.sources,
        revisions: surface.revisions,
        digests: surface.digests,
        licenses: surface.licenses,
        productSurfaces: surface.productSurfaces,
        evidence: surface.evidence,
        obligations: surface.obligations,
    })) {
        if (!Array.isArray(values) || values.length === 0 || values.some((value) => value.trim() === '')) {
            errors.push(`${surface.id}: ${field} must be non-empty`);
        }
    }
}

function validateSurfacePaths(surface: ReleaseSurface, snapshot: RepositorySnapshot, errors: ReleaseInventoryErrors): void {
    for (const path of surface.paths) {
        if (!snapshot.releaseFiles.some((trackedPath) => pathMatches(path, trackedPath))) {
            errors.push(`${surface.id}: path is not tracked: ${path}`);
        }
    }
}

function validateSurfaceDigests(
    surface: ReleaseSurface,
    snapshot: RepositorySnapshot,
    trackedFiles: ReadonlySet<string>,
    errors: ReleaseInventoryErrors
): void {
    for (const digest of surface.digests) {
        const addressed = pathAddressedSha256(digest);
        if (addressed === undefined) {
            continue;
        }
        if (!isCanonicalPathAddress(addressed.path)) {
            errors.push(`${surface.id}: path-addressed digest path must be normalized and relative: ${addressed.path}`);
        } else if (!trackedFiles.has(addressed.path) || snapshot.fileDigests[addressed.path] === 'missing') {
            errors.push(`${surface.id}: path-addressed digest target is missing or untracked: ${addressed.path}`);
        } else if (snapshot.fileDigests[addressed.path] !== addressed.sha256) {
            errors.push(`${surface.id}: path-addressed digest drifted: ${addressed.path}`);
        }
    }
}

function validateReleaseSurface(
    surface: ReleaseSurface,
    snapshot: RepositorySnapshot,
    trackedFiles: ReadonlySet<string>,
    errors: ReleaseInventoryErrors
): void {
    if (!RETENTION_CLASSES.includes(surface.retention)) {
        errors.push(`${surface.id}: invalid retention class ${String(surface.retention)}`);
    }
    if (surface.retention === 'keep' && surface.licenses.some((license) => license.startsWith('unverified:'))) {
        errors.push(`${surface.id}: keep surfaces cannot carry unverified rights`);
    }
    validateSurfaceFields(surface, errors);
    validateSurfacePaths(surface, snapshot, errors);
    validateSurfaceDigests(surface, snapshot, trackedFiles, errors);
}

function validateSnapshotSurfaceDigests(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    errors: ReleaseInventoryErrors
): void {
    for (const [path, surfaceIdsForSnapshot] of Object.entries(SNAPSHOT_DIGEST_SURFACES)) {
        const expected = `sha256:${snapshot.fileDigests[path] ?? 'missing'}`;
        for (const surfaceId of surfaceIdsForSnapshot) {
            const surface = inventory.surfaces.find((candidate) => candidate.id === surfaceId);
            if (surface !== undefined && !surface.digests.includes(expected)) {
                errors.push(`${surfaceId}: digest must match ${path} snapshot (${expected})`);
            }
        }
    }
}

function validateUnclassifiedReleaseFiles(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    errors: ReleaseInventoryErrors
): void {
    const uncoveredReleaseFiles = snapshot.releaseFiles.filter(
        (path) => !inventory.surfaces.some((surface) => surfaceCoversPath(surface, path))
    );
    errors.push(formatMissing('unclassified release files', uncoveredReleaseFiles));
}

function validateRequiredComponentPaths(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    requiredComponentPaths: Readonly<Record<string, readonly string[]>>,
    errors: ReleaseInventoryErrors
): void {
    for (const [surfaceId, paths] of Object.entries(requiredComponentPaths)) {
        const surface = inventory.surfaces.find((candidate) => candidate.id === surfaceId);
        if (surface === undefined) {
            errors.push(`required component surface missing: ${surfaceId}`);
            continue;
        }
        errors.push(
            formatMissing(
                `${surfaceId}: required component paths missing`,
                paths.filter((path) => !surface.paths.includes(path))
            )
        );
        for (const path of paths) {
            if (!snapshot.releaseFiles.some((trackedPath) => pathMatches(path, trackedPath))) {
                errors.push(`${surfaceId}: required component path is not tracked: ${path}`);
            }
        }
    }
}

function validateInventorySnapshots(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    errors: ReleaseInventoryErrors
): void {
    if (!Array.isArray(inventory.snapshots)) {
        errors.push('snapshots must be an array');
        return;
    }
    const paths = inventory.snapshots.map((entry) => entry.path);
    errors.push(
        formatMissing(
            'duplicate snapshot paths',
            paths.filter((path, index) => paths.indexOf(path) !== index)
        )
    );
    errors.push(
        formatMissing(
            'required snapshots missing from inventory',
            REQUIRED_SNAPSHOT_PATHS.filter((path) => !paths.includes(path))
        )
    );
    for (const entry of inventory.snapshots) {
        if (!snapshot.releaseFiles.includes(entry.path)) {
            errors.push(`${entry.path}: snapshot path must be tracked`);
        } else if (!/^[0-9a-f]{64}$/.test(entry.sha256)) {
            errors.push(`${entry.path}: snapshot must be a SHA-256 digest`);
        } else {
            const error = licenceSnapshotError(entry, snapshot);
            if (error !== undefined) {
                errors.push(error);
            }
        }
    }
}

function validateInventoryExternalReferences(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    ids: readonly string[],
    errors: ReleaseInventoryErrors
): void {
    const surfaceIds = new Set(ids);
    const surfacesById = new Map(inventory.surfaces.map((surface) => [surface.id, surface]));
    const assignedReferences = Array.isArray(inventory.externalReferences) ? inventory.externalReferences : [];
    if (!Array.isArray(inventory.externalReferences)) {
        errors.push('externalReferences must be an array');
    }
    for (const reference of assignedReferences) {
        if (!surfaceIds.has(reference.surface)) {
            errors.push(`${reference.file}: unknown surface ${reference.surface}`);
        } else if (!surfaceCoversPath(surfacesById.get(reference.surface)!, reference.file)) {
            errors.push(`${reference.file}: ${reference.surface} does not cover the referenced file`);
        }
    }
    const expectedReferenceKeys = sortedUnique(assignedReferences.map(referenceKey));
    const actualReferenceKeys = sortedUnique(snapshot.externalReferences.map(referenceKey));
    errors.push(
        formatMissing(
            'external references missing from inventory',
            actualReferenceKeys.filter((key) => !expectedReferenceKeys.includes(key)).map(formatReferenceKey)
        )
    );
    errors.push(
        formatMissing(
            'stale external-reference assignments',
            expectedReferenceKeys.filter((key) => !actualReferenceKeys.includes(key)).map(formatReferenceKey)
        )
    );
}

function validateInventoryMarkSurface(
    inventory: ReleaseInventory,
    requiredMarks: readonly string[],
    errors: ReleaseInventoryErrors
): void {
    if (requiredMarks.length === 0) {
        return;
    }
    const markSurface = inventory.surfaces.find((surface) => surface.id === 'third-party-marks');
    if (markSurface === undefined) {
        errors.push('required component surface missing: third-party-marks');
        return;
    }
    const mappedPaths = sortedUnique(inventory.marks.flatMap((mark) => mark.paths));
    const allowedPaths = sortedUnique([...mappedPaths, TRADEMARK_NOTICE_PATH]);
    if (!markSurface.paths.includes(TRADEMARK_NOTICE_PATH)) {
        errors.push(`third-party-marks: required notice missing: ${TRADEMARK_NOTICE_PATH}`);
    }
    errors.push(
        formatMissing(
            'third-party-marks: candidate paths missing from surface',
            mappedPaths.filter((path) => !markSurface.paths.includes(path))
        )
    );
    errors.push(
        formatMissing(
            'third-party-marks: stale surface paths',
            markSurface.paths.filter((path) => !allowedPaths.includes(path))
        )
    );
}

function validateInventoryMarks(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    requiredMarks: readonly string[],
    errors: ReleaseInventoryErrors
): void {
    if (!Array.isArray(inventory.marks)) {
        errors.push('marks must be an array');
        return;
    }
    const values = inventory.marks.map((mark) => mark.value);
    errors.push(
        formatMissing(
            'duplicate mark values',
            values.filter((value, index) => values.indexOf(value) !== index)
        )
    );
    errors.push(
        formatMissing(
            'required marks missing from inventory',
            requiredMarks.filter((value) => !values.includes(value))
        )
    );
    for (const mark of inventory.marks) {
        if (!Array.isArray(mark.paths) || mark.paths.length === 0) {
            errors.push(`${mark.value}: paths must be non-empty`);
            continue;
        }
        const expected = sortedUnique(mark.paths);
        const actual = snapshot.markPaths[mark.value] ?? [];
        errors.push(
            formatMissing(
                `${mark.value}: unclassified mark paths`,
                actual.filter((path) => !expected.includes(path))
            )
        );
        errors.push(
            formatMissing(
                `${mark.value}: stale mark paths`,
                expected.filter((path) => !actual.includes(path))
            )
        );
    }
    validateInventoryMarkSurface(inventory, requiredMarks, errors);
}

export function validateReleaseInventory(
    inventory: ReleaseInventory,
    snapshot: RepositorySnapshot,
    requiredMarks: readonly string[] = [],
    requiredComponentPaths: Readonly<Record<string, readonly string[]>> = {}
): string[] {
    const errors: ReleaseInventoryErrors = [];
    const trackedFiles = new Set(snapshot.releaseFiles);
    if (inventory.schemaVersion !== 1) {
        errors.push('schemaVersion must be 1');
    }
    if (!Array.isArray(inventory.surfaces)) {
        return [...errors.filter((error): error is string => error !== undefined), 'surfaces must be an array'];
    }

    const ids = inventory.surfaces.map((surface) => surface.id);
    errors.push(
        formatMissing(
            'duplicate surface IDs',
            ids.filter((id, index) => ids.indexOf(id) !== index)
        )
    );
    for (const surface of inventory.surfaces) {
        validateReleaseSurface(surface, snapshot, trackedFiles, errors);
    }
    validateSnapshotSurfaceDigests(inventory, snapshot, errors);
    validateUnclassifiedReleaseFiles(inventory, snapshot, errors);
    validateRequiredComponentPaths(inventory, snapshot, requiredComponentPaths, errors);
    validateInventorySnapshots(inventory, snapshot, errors);
    validateInventoryExternalReferences(inventory, snapshot, ids, errors);
    validateInventoryMarks(inventory, snapshot, requiredMarks, errors);
    return errors.filter((error): error is string => error !== undefined);
}

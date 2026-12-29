import { canonicalJson, parseMarkerPayload } from '../canonicalRecord.ts';
import { assertPublicationSafeEvidence } from '../evidenceSafety.ts';
import { REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';
import { isDecimalId, type SupersededPullRequest } from '../supersedePullRequestGh.ts';
import {
    type MarkerSpec,
    type ProofMarker,
    type PullRequestProof,
    type ParentProvenance,
    type BindingIdentity,
    type ReplacementBinding,
    type SupersessionParentBinding,
    type CompletedParentBinding,
    type NestedParentBinding,
    type StackedParentProof,
} from './contracts.ts';
import { proofMarker } from './markers.ts';
import { assertFullCommit } from './validators.ts';

const PARENT_BINDING_MARKER = 'sourdaw-supersession-parent-v1';

const NESTED_PARENT_BINDING_MARKER = 'sourdaw-supersession-parent-v2';

export const PARENT_BINDING_PREFIX = 'sourdaw-supersession-parent-';

export const MAX_PARENT_DEPTH = 32;

const MAX_PARENT_BINDING_BYTES = 60_000;

export function replacementBinding(value: PullRequestProof) {
    assertFullCommit(value.mergeCommit, 'replacement binding merge commit');
    return {
        number: value.number,
        head: value.head,
        branch: value.headRefName,
        base: value.base,
        mergeCommit: value.mergeCommit,
    };
}

export function parentBindingRecord(proof: StackedParentProof): CompletedParentBinding {
    const child = proof.child;
    const parent = proof.parent;
    const parentReplacement = proof.dependency?.parentReplacement ?? proof.replacement;
    assertPublicationSafeEvidence('supersession parent binding', [
        child.headRefName,
        child.base,
        parent.headRefName,
        parent.base,
        proof.replacement.headRefName,
        parentReplacement.headRefName,
    ]);
    const binding: SupersessionParentBinding = {
        format: 'supersession-parent-v1',
        repository: REQUIRED_REPOSITORY,
        child: {
            number: child.number,
            head: child.head,
            branch: child.headRefName,
            base: child.base,
            cachedBase: proof.historicalBase,
            sourceRepository: child.headRepository,
        },
        parent: { number: parent.number, head: parent.head, branch: parent.headRefName, base: parent.base },
        replacement: replacementBinding(proof.replacement),
        parentReplacement: replacementBinding(parentReplacement),
        provenance: proof.provenance,
    };
    if (proof.completion === undefined) {
        return binding;
    }
    return {
        ...binding,
        format: 'supersession-parent-v2',
        parentCompletion: {
            id: proof.completion.marker.id,
            fullDatabaseId: proof.completion.marker.fullDatabaseId,
            binding: proof.completion.binding,
        },
    };
}

export function renderSupersessionParentBinding(record: CompletedParentBinding): string {
    const binding = readSupersessionParentBinding(record);
    assertParentBindingChain(binding);
    const prefix = binding.format === 'supersession-parent-v1' ? PARENT_BINDING_MARKER : NESTED_PARENT_BINDING_MARKER;
    const body = `${prefix} ${canonicalJson(binding)}`;
    assertParentBindingSize(body);
    return body;
}

function assertParentBindingChain(binding: CompletedParentBinding): void {
    const originals = new Set<number>();
    const replacements = new Map<number, ReplacementBinding>();
    let current = binding;
    while (true) {
        if (originals.has(current.child.number)) {
            fail('supersession parent binding contains a cycle');
        }
        originals.add(current.child.number);
        for (const replacement of [current.replacement, current.parentReplacement]) {
            const previous = replacements.get(replacement.number);
            if (previous !== undefined && canonicalJson(previous) !== canonicalJson(replacement)) {
                fail('supersession parent binding has contradictory repeated replacement identities');
            }
            replacements.set(replacement.number, replacement);
        }
        if (originals.has(current.parent.number)) {
            fail('supersession parent binding contains a cycle');
        }
        if (current.format === 'supersession-parent-v1') {
            originals.add(current.parent.number);
            break;
        }
        current = current.parentCompletion.binding;
    }
    if ([...replacements.keys()].some((number) => originals.has(number))) {
        fail('supersession parent binding replacement reuses an original identity');
    }
}

function bindingObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(`supersession parent binding ${label} must be an object`);
    }
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== keys.length || Object.keys(record).some((key) => !keys.includes(key))) {
        fail(`supersession parent binding ${label} has unexpected keys`);
    }
    return record;
}

function bindingString(value: unknown, label: string): string {
    if (typeof value !== 'string') {
        fail(`supersession parent binding ${label} must be a string`);
    }
    assertPublicationSafeEvidence(`supersession parent binding ${label}`, [value]);
    return value;
}

function bindingCommit(value: unknown): string {
    assertFullCommit(value, 'supersession parent binding commit');
    return value;
}

function nullableBindingCommit(value: unknown): string | null {
    return value === null ? null : bindingCommit(value);
}

function bindingSourceRepository(value: unknown): string | null {
    if (value === null) {
        return null;
    }
    return bindingString(value, 'child source repository');
}

const IDENTITY_KEYS = ['number', 'head', 'branch', 'base'];

function readBindingIdentity(value: Record<string, unknown>): BindingIdentity {
    if (typeof value.number !== 'number' || !Number.isSafeInteger(value.number) || value.number <= 0) {
        fail('supersession parent binding PR number must be a positive safe integer');
    }
    return {
        number: value.number,
        head: bindingCommit(value.head),
        branch: bindingString(value.branch, 'branch'),
        base: bindingString(value.base, 'base'),
    };
}

function readReplacementBinding(value: unknown): ReplacementBinding {
    const record = bindingObject(value, [...IDENTITY_KEYS, 'mergeCommit'], 'replacement');
    return { ...readBindingIdentity(record), mergeCommit: bindingCommit(record.mergeCommit) };
}

function readParentProvenance(value: unknown): ParentProvenance {
    const record = bindingObject(value, ['kind', 'forkHead', 'admittedParentHead'], 'provenance');
    if (record.kind !== 'final-parent-head' && record.kind !== 'registered-lane-stack') {
        fail('supersession parent binding provenance kind is invalid');
    }
    const admittedParentHead = nullableBindingCommit(record.admittedParentHead);
    if ((record.kind === 'final-parent-head') !== (admittedParentHead === null)) {
        fail('supersession parent binding provenance admission is contradictory');
    }
    return { kind: record.kind, forkHead: bindingCommit(record.forkHead), admittedParentHead };
}

function assertParentBindingIdentities(record: SupersessionParentBinding): void {
    const { child, parent, replacement, parentReplacement } = record;
    if (record.provenance.kind === 'registered-lane-stack' && child.sourceRepository !== REQUIRED_REPOSITORY) {
        fail('supersession parent binding registered child source repository is invalid');
    }
    if (
        new Set([child.number, parent.number, replacement.number]).size !== 3 ||
        parentReplacement.number === child.number ||
        parentReplacement.number === parent.number ||
        child.base !== parent.branch ||
        parent.base !== replacement.base ||
        parentReplacement.base !== replacement.base
    ) {
        fail('supersession parent binding identities are contradictory');
    }
    if (
        parentReplacement.number === replacement.number &&
        canonicalJson(parentReplacement) !== canonicalJson(replacement)
    ) {
        fail('supersession parent binding replacement identity is contradictory');
    }
}

function readSupersessionParentBinding(value: unknown, depth = 0): CompletedParentBinding {
    if (depth >= MAX_PARENT_DEPTH) {
        fail('supersession parent binding exceeds the maximum depth');
    }
    const nested =
        typeof value === 'object' && value !== null && 'format' in value && value.format === 'supersession-parent-v2';
    const keys = ['format', 'repository', 'child', 'parent', 'replacement', 'parentReplacement', 'provenance'];
    if (nested) {
        keys.push('parentCompletion');
    }
    const record = bindingObject(value, keys, 'record');
    if ((!nested && record.format !== 'supersession-parent-v1') || record.repository !== REQUIRED_REPOSITORY) {
        fail('supersession parent binding format or repository is invalid');
    }
    const child = bindingObject(record.child, [...IDENTITY_KEYS, 'cachedBase', 'sourceRepository'], 'child');
    const parent = readBindingIdentity(bindingObject(record.parent, IDENTITY_KEYS, 'parent'));
    const provenance = readParentProvenance(record.provenance);
    if (provenance.kind === 'final-parent-head' && provenance.forkHead !== parent.head) {
        fail('supersession parent binding final parent is contradictory');
    }
    const binding: SupersessionParentBinding = {
        format: 'supersession-parent-v1',
        repository: REQUIRED_REPOSITORY,
        child: {
            ...readBindingIdentity(child),
            cachedBase: nullableBindingCommit(child.cachedBase),
            sourceRepository: bindingSourceRepository(child.sourceRepository),
        },
        parent,
        replacement: readReplacementBinding(record.replacement),
        parentReplacement: readReplacementBinding(record.parentReplacement),
        provenance,
    };
    if (!nested) {
        assertParentBindingIdentities(binding);
        return binding;
    }
    const completion = bindingObject(record.parentCompletion, ['id', 'fullDatabaseId', 'binding'], 'parent completion');
    const id = bindingString(completion.id, 'parent completion id');
    if (
        id === '' ||
        id.length > 256 ||
        !isDecimalId(completion.fullDatabaseId) ||
        completion.fullDatabaseId.length > 32
    ) {
        fail('supersession parent completion marker identity is invalid');
    }
    const completed = readSupersessionParentBinding(completion.binding, depth + 1);
    const result: NestedParentBinding = {
        ...binding,
        format: 'supersession-parent-v2',
        parentCompletion: { id, fullDatabaseId: completion.fullDatabaseId, binding: completed },
    };
    assertNestedParentBindingIdentities(result);
    return result;
}

function assertNestedParentBindingIdentities(record: NestedParentBinding): void {
    const { child, parent, replacement, parentReplacement, parentCompletion } = record;
    const completedChild = parentCompletion.binding.child;
    if (
        new Set([child.number, parent.number, replacement.number]).size !== 3 ||
        parentReplacement.number === child.number ||
        parentReplacement.number === parent.number ||
        child.base !== parent.branch ||
        parent.base === replacement.base ||
        parentReplacement.base !== replacement.base ||
        canonicalJson(readBindingIdentity(completedChild)) !== canonicalJson(parent) ||
        canonicalJson(parentCompletion.binding.replacement) !== canonicalJson(parentReplacement) ||
        (record.provenance.kind === 'registered-lane-stack' && child.sourceRepository !== REQUIRED_REPOSITORY) ||
        (parentReplacement.number === replacement.number &&
            canonicalJson(parentReplacement) !== canonicalJson(replacement))
    ) {
        fail('nested supersession parent binding identities are contradictory');
    }
}

function assertParentBindingSize(body: string): void {
    if (Buffer.byteLength(body, 'utf8') > MAX_PARENT_BINDING_BYTES) {
        fail('supersession parent binding exceeds the maximum byte size');
    }
}

export function parseSupersessionParentBinding(body: string): CompletedParentBinding {
    assertParentBindingSize(body);
    const marker = body.startsWith(`${PARENT_BINDING_MARKER} `) ? PARENT_BINDING_MARKER : NESTED_PARENT_BINDING_MARKER;
    const prefix = `${marker} `;
    if (!body.startsWith(prefix)) {
        fail('supersession parent binding marker is missing');
    }
    const record = readSupersessionParentBinding(
        parseMarkerPayload(body.slice(prefix.length), 'supersession parent binding')
    );
    if (renderSupersessionParentBinding(record) !== body) {
        fail('supersession parent binding marker is not canonical');
    }
    return record;
}

export function completedParentCompletion(child: SupersededPullRequest): {
    marker: ProofMarker;
    binding: CompletedParentBinding;
} {
    const candidates = child.comments.filter((comment) => comment.body.startsWith(PARENT_BINDING_PREFIX));
    const [marker] = candidates;
    if (candidates.length !== 1 || marker === undefined) {
        fail(`PR #${child.number} does not have exactly one supersession parent binding marker`);
    }
    return {
        marker: proofMarker(marker, 'completed supersession parent binding'),
        binding: parseSupersessionParentBinding(marker.body),
    };
}

export function completedParentBinding(child: SupersededPullRequest): CompletedParentBinding {
    return completedParentCompletion(child).binding;
}

export function stackedParentMarker(proof: StackedParentProof): MarkerSpec {
    return {
        body: renderSupersessionParentBinding(parentBindingRecord(proof)),
        label: 'supersession parent binding marker',
    };
}

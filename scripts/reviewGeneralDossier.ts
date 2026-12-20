import { canonicalJson } from './canonicalRecord.ts';
import { fail } from './prContract.ts';
import {
    appendReviewDossierEvents,
    assertEvidenceSafe,
    assertExactKeys,
    isRecommendation,
    isRecord,
    parseReviewDossier,
    readArray,
    readEventRecord,
    readEvidence,
    readLiteral,
    readNonBlankString,
    readPositiveInteger,
    verifyEventChain,
    type ReviewDossier,
    type ReviewDossierEvent,
    type ReviewDossierEventRecord,
    type ReviewEvidence,
} from './reviewDossier.ts';
import { assertPublicationBindings, collectPublicationBindings } from './reviewDossierBindings.ts';
import {
    REVIEW_DOSSIER_MAX_BYTES,
    authorizedEvidenceDigest,
    chainEvents,
    headDigestOf,
    serializeEventRecord,
    serializeReviewDossier,
    sha256Hex,
} from './reviewDossierChain.ts';

/** A general verdict records public findings and evidence without reviewer dispatch metadata. */
export type GeneralReviewDossier = {
    format: 'dossier-v2';
    pr: number;
    headSha: string;
    baseSha: string;
    events: ReviewDossierEventRecord[];
    evidence: ReviewEvidence[];
    recommendation: 'approve' | 'request-changes';
    headDigest: string;
    dossierDigest: string;
};

type GeneralDossierInput = {
    pr: number;
    headSha: string;
    baseSha: string;
    events: readonly ReviewDossierEvent[];
    evidence: readonly ReviewEvidence[];
    recommendation: 'approve' | 'request-changes';
};

const GENERAL_DOSSIER_KEYS = [
    'format',
    'pr',
    'headSha',
    'baseSha',
    'events',
    'evidence',
    'recommendation',
    'headDigest',
    'dossierDigest',
] as const;

function validateGeneralInput(
    input: GeneralDossierInput
): GeneralDossierInput & { events: ReviewDossierEvent[]; evidence: ReviewEvidence[] } {
    const pr = readPositiveInteger('pr', input.pr);
    const headSha = readNonBlankString('headSha', input.headSha);
    const baseSha = readNonBlankString('baseSha', input.baseSha);
    if (!/^[0-9a-f]{40,64}$/u.test(headSha) || !/^[0-9a-f]{40,64}$/u.test(baseSha)) {
        fail('general review dossier requires full hexadecimal head and base SHAs');
    }
    const recommendation = readLiteral(
        'recommendation',
        input.recommendation,
        isRecommendation,
        'approve or request-changes'
    );
    const evidence = readEvidence(input.evidence);
    assertEvidenceSafe(evidence, []);
    const events = input.events.map((entry, index) => readEventRecord(entry, `event ${index}`, false).event);
    const findings = new Set<string>();
    for (const event of events) {
        if (event.kind === 'finding-accepted') {
            if (event.sources !== undefined || findings.has(event.findingId)) {
                fail('general review dossier findings must be unique and carry no sources');
            }
            findings.add(event.findingId);
        } else if (
            event.kind !== 'review-published' &&
            event.kind !== 'finding-published' &&
            event.kind !== 'delivery-authorized'
        ) {
            fail(`general review dossier cannot carry ${event.kind}`);
        }
    }
    if (recommendation === 'approve' && (findings.size > 0 || evidence.length === 0)) {
        fail('general approval requires evidence and no findings');
    }
    if (recommendation === 'request-changes' && (findings.size === 0 || evidence.length > 0)) {
        fail('general request-changes requires a finding and no approval evidence');
    }
    const bindings = collectPublicationBindings(events);
    assertPublicationBindings(bindings, findings);
    if (
        bindings.authorization !== undefined &&
        (recommendation !== 'approve' || bindings.authorization.unresolvedThreads !== 0)
    ) {
        fail('general delivery authorization requires an approval with no unresolved threads');
    }
    return { pr, headSha, baseSha, events, evidence, recommendation };
}

function generalDossierDigest(input: GeneralDossierInput, headDigest: string): string {
    return sha256Hex(
        canonicalJson({
            format: 'dossier-v2',
            pr: input.pr,
            headSha: input.headSha,
            baseSha: input.baseSha,
            evidence: input.evidence.map(({ observable, verification, observed }) => ({
                observable,
                verification,
                observed,
            })),
            recommendation: input.recommendation,
            headDigest,
        })
    );
}

export function assembleGeneralReviewDossier(input: GeneralDossierInput): GeneralReviewDossier {
    const validated = validateGeneralInput(input);
    const events = chainEvents(validated.events);
    const authorization = events.find((event) => event.kind === 'delivery-authorized');
    if (authorization !== undefined) {
        const preceding = events.slice(0, -1);
        if (
            events.at(-1) !== authorization ||
            authorization.reviewId !== authorization.approvalReviewId ||
            authorization.evidenceManifestDigest !== generalDossierDigest(validated, headDigestOf(preceding))
        ) {
            fail('general delivery authorization must bind the published review and preceding dossier');
        }
    }
    const headDigest = headDigestOf(events);
    const dossier: GeneralReviewDossier = {
        format: 'dossier-v2',
        ...validated,
        events,
        headDigest,
        dossierDigest: generalDossierDigest(validated, headDigest),
    };
    if (Buffer.byteLength(serializeGeneralReviewDossier(dossier), 'utf8') > REVIEW_DOSSIER_MAX_BYTES) {
        fail('general review dossier exceeds size limit');
    }
    return dossier;
}

export function serializeGeneralReviewDossier(dossier: GeneralReviewDossier): string {
    return `${JSON.stringify(
        {
            format: dossier.format,
            pr: dossier.pr,
            headSha: dossier.headSha,
            baseSha: dossier.baseSha,
            events: dossier.events.map(serializeEventRecord),
            evidence: dossier.evidence,
            recommendation: dossier.recommendation,
            headDigest: dossier.headDigest,
            dossierDigest: dossier.dossierDigest,
        },
        null,
        4
    )}\n`;
}

export function parseGeneralReviewDossier(value: unknown): GeneralReviewDossier {
    if (!isRecord(value)) {
        fail('general review dossier must be an object');
    }
    assertExactKeys(value, GENERAL_DOSSIER_KEYS, 'general dossier');
    if (value.format !== 'dossier-v2') {
        fail('general review dossier format must be dossier-v2');
    }
    const records = readArray('events', value.events).map((entry, index) =>
        readEventRecord(entry, `event ${index}`, true)
    );
    const events = verifyEventChain(records);
    const dossier = assembleGeneralReviewDossier({
        pr: readPositiveInteger('pr', value.pr),
        headSha: readNonBlankString('headSha', value.headSha),
        baseSha: readNonBlankString('baseSha', value.baseSha),
        events: records.map((record) => record.event),
        evidence: readEvidence(value.evidence),
        recommendation: readLiteral(
            'recommendation',
            value.recommendation,
            isRecommendation,
            'approve or request-changes'
        ),
    });
    if (value.headDigest !== dossier.headDigest || value.dossierDigest !== dossier.dossierDigest) {
        fail('general review dossier digest does not match its payload');
    }
    return { ...dossier, events };
}

export function appendGeneralReviewDossierEvents(
    dossier: GeneralReviewDossier,
    appended: readonly ReviewDossierEvent[]
): GeneralReviewDossier {
    return assembleGeneralReviewDossier({
        ...dossier,
        events: [
            ...dossier.events.map(({ sequence: _s, previousDigest: _p, digest: _d, ...event }) => event),
            ...appended,
        ],
    });
}

export function generalAuthorizedEvidenceDigest(dossier: GeneralReviewDossier): string {
    const events = dossier.events.filter((event) => event.kind !== 'delivery-authorized');
    if (events.length === dossier.events.length) {
        return dossier.dossierDigest;
    }
    return assembleGeneralReviewDossier({
        ...dossier,
        events: events.map(({ sequence: _s, previousDigest: _p, digest: _d, ...event }) => event),
    }).dossierDigest;
}

/** Version-aware entry points for native publication and delivery. */
export type NativeReviewDossier = ReviewDossier | GeneralReviewDossier;

export function parseNativeReviewDossier(value: unknown): NativeReviewDossier {
    if (isRecord(value) && value.format === 'dossier-v2') {
        return parseGeneralReviewDossier(value);
    }
    return parseReviewDossier(value);
}

export function serializeNativeReviewDossier(dossier: NativeReviewDossier): string {
    if (dossier.format === 'dossier-v2') {
        return serializeGeneralReviewDossier(dossier);
    }
    return serializeReviewDossier(dossier);
}

export function appendNativeReviewDossierEvents(
    dossier: NativeReviewDossier,
    events: readonly ReviewDossierEvent[]
): NativeReviewDossier {
    if (dossier.format === 'dossier-v2') {
        return appendGeneralReviewDossierEvents(dossier, events);
    }
    return appendReviewDossierEvents(dossier, events);
}

export function nativeAuthorizedEvidenceDigest(dossier: NativeReviewDossier): string {
    if (dossier.format === 'dossier-v2') {
        return generalAuthorizedEvidenceDigest(dossier);
    }
    return authorizedEvidenceDigest(dossier);
}

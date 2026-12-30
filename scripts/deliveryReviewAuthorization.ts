import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { parseJson, REQUIRED_BASE_BRANCH } from './githubAppIdentity.ts';
import { fail, TRUSTED_ORIGIN_COMMIT_ENV } from './prContract.ts';
import { afterApprovalRoundPath, reviewBundlePath } from './reviewBundleLocator.ts';
import { deliveryAuthorization, publishedReviewId } from './reviewDossierViews.ts';
import { nativeAuthorizedEvidenceDigest, parseNativeReviewDossier } from './reviewGeneralDossier.ts';
import { readGeneralReviewPolicy } from './reviewPolicyMarker.ts';

import type { DeliveryAuthorizationBinding } from './delivery/contracts.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A plan-less bundle is legacy only when its head-bound manifest says it never generated one.
 * The original producer wrote only pr, baseSha, and headSha. Later producers recorded generated;
 * a present generated list or baseRefName still has to be valid.
 */
function assertLegacyManifest(manifest: unknown, number: number, head: string, manifestPath: string): void {
    if (!isRecord(manifest)) {
        fail(`PR #${number} review bundle manifest at ${manifestPath} has invalid provenance`);
    }
    const generated =
        Array.isArray(manifest.generated) &&
        manifest.generated.every((entry): entry is string => typeof entry === 'string')
            ? manifest.generated
            : undefined;
    const originalManifest =
        Object.keys(manifest).length === 3 &&
        !Object.hasOwn(manifest, 'generated') &&
        !Object.hasOwn(manifest, 'baseRefName');
    if (
        manifest.pr !== number ||
        manifest.headSha !== head ||
        (Object.hasOwn(manifest, 'baseRefName') &&
            (typeof manifest.baseRefName !== 'string' || manifest.baseRefName.trim() === '')) ||
        typeof manifest.baseSha !== 'string' ||
        manifest.baseSha === '' ||
        (generated === undefined && !originalManifest)
    ) {
        fail(`PR #${number} review bundle manifest at ${manifestPath} has invalid provenance`);
    }
}

function assertLegacyReviewBundle(number: number, head: string, bundle: string): void {
    const manifestPath = join(bundle, 'manifest.json');
    let contents: string;
    try {
        contents = readFileSync(manifestPath, 'utf8');
    } catch {
        fail(`PR #${number} review bundle manifest at ${manifestPath} is missing or unreadable`);
    }
    const manifest = parseJson<unknown>(contents, `PR #${number} review bundle manifest at ${manifestPath}`);
    assertLegacyManifest(manifest, number, head, manifestPath);
    if (!isRecord(manifest)) {
        fail('invalid review bundle manifest');
    }
    const generated = Array.isArray(manifest.generated) ? manifest.generated : undefined;
    if (manifest.reviewPolicy === 'general-v1') {
        fail(`PR #${number} general review bundle cannot use legacy admission`);
    }
    if (generated?.includes('risk-plan.json')) {
        fail(
            `missing review risk plan at ${join(bundle, 'risk-plan.json')}; the bundle manifest records generating it`
        );
    }
    if (existsSync(join(bundle, 'dossier.json'))) {
        fail(`PR #${number} review bundle has a dossier but no risk plan at ${join(bundle, 'risk-plan.json')}`);
    }
}

function assertGeneralManifest(bundle: string, number: number, head: string, base: string): void {
    const manifest = parseJson<unknown>(readFileSync(join(bundle, 'manifest.json'), 'utf8'), 'general review manifest');
    const generated = isRecord(manifest) && Array.isArray(manifest.generated) ? manifest.generated : undefined;
    if (
        !isRecord(manifest) ||
        manifest.pr !== number ||
        manifest.headSha !== head ||
        manifest.baseSha !== base ||
        manifest.baseRefName !== REQUIRED_BASE_BRANCH ||
        manifest.reviewPolicy !== 'general-v1' ||
        generated === undefined ||
        !generated.every((entry) => typeof entry === 'string') ||
        generated.includes('risk-plan.json') ||
        !['manifest.json', 'diff.patch', 'review-size.json', 'pr.md', 'contracts/AGENTS.md'].every((name) =>
            generated.includes(name)
        )
    ) {
        fail(`PR #${number} general review bundle does not bind the current governing base`);
    }
}

type ApprovedDossier = Extract<ReturnType<typeof parseNativeReviewDossier>, { format: 'dossier-v2' }>;

function assertApprovedDossier(
    dossier: ReturnType<typeof parseNativeReviewDossier>,
    number: number,
    head: string,
    base: string,
    message: string
): asserts dossier is ApprovedDossier {
    if (
        dossier.format !== 'dossier-v2' ||
        dossier.pr !== number ||
        dossier.headSha !== head ||
        dossier.baseSha !== base ||
        dossier.recommendation !== 'approve'
    ) {
        fail(message);
    }
}

function supplementalApprovalBinding(
    document: Record<string, unknown>,
    supplemental: ApprovedDossier,
    dossier: ApprovedDossier,
    approvalId: number
): DeliveryAuthorizationBinding {
    const { pr: number, headSha: head } = dossier;
    const supplementalId = publishedReviewId(supplemental);
    const authorization = deliveryAuthorization(supplemental);
    if (
        supplementalId === undefined ||
        supplementalId <= approvalId ||
        authorization?.reviewId !== supplementalId ||
        authorization.approvalReviewId !== supplementalId ||
        !isRecord(document.evidence) ||
        document.evidence.headSha !== head ||
        !isDeepStrictEqual(document.evidence.claims, supplemental.evidence)
    ) {
        fail(`PR #${number} supplemental approval does not bind fresh authorized evidence`);
    }
    return {
        kind: 'required',
        authorization,
        dossierDigest: nativeAuthorizedEvidenceDigest(supplemental),
    };
}

function readSupplementalAuthorization(
    bundle: string,
    dossier: ApprovedDossier,
    approvalId: number
): DeliveryAuthorizationBinding | undefined {
    const { pr: number, headSha: head, baseSha: base } = dossier;
    const originalAuthorization = deliveryAuthorization(dossier);
    const round = afterApprovalRoundPath(bundle, approvalId);
    const documentPath = join(round, 'review.json');
    const supplementalPath = join(round, 'dossier.json');
    if (existsSync(documentPath) || existsSync(supplementalPath)) {
        const document = parseJson<unknown>(readFileSync(documentPath, 'utf8'), 'supplemental review');
        if (!isRecord(document) || (document.event !== 'APPROVE' && document.event !== 'REQUEST_CHANGES')) {
            fail(`PR #${number} supplemental review event is unreadable`);
        }
        if (document.event === 'REQUEST_CHANGES' && existsSync(supplementalPath)) {
            const supplemental = parseNativeReviewDossier(
                parseJson(readFileSync(supplementalPath, 'utf8'), 'supplemental finding dossier')
            );
            if (supplemental.recommendation !== 'request-changes') {
                fail(`PR #${number} supplemental event does not match its canonical dossier`);
            }
        }
        if (document.event === 'APPROVE') {
            if (
                originalAuthorization?.reviewId !== approvalId ||
                originalAuthorization.approvalReviewId !== approvalId ||
                originalAuthorization.evidenceManifestDigest !== nativeAuthorizedEvidenceDigest(dossier)
            ) {
                fail(`PR #${number} reapproval requires its exact root approval authorization`);
            }
            const supplemental = parseNativeReviewDossier(
                parseJson(readFileSync(supplementalPath, 'utf8'), 'supplemental review dossier')
            );
            assertApprovedDossier(
                supplemental,
                number,
                head,
                base,
                `PR #${number} supplemental approval does not bind the approved head and base`
            );
            return supplementalApprovalBinding(document, supplemental, dossier, approvalId);
        }
    }
    return undefined;
}

function readGeneralAuthorization(
    bundle: string,
    number: number,
    head: string,
    base: string
): DeliveryAuthorizationBinding {
    assertGeneralManifest(bundle, number, head, base);
    const dossierPath = join(bundle, 'dossier.json');
    if (!existsSync(dossierPath)) {
        fail(`PR #${number} general review bundle is missing its dossier`);
    }
    const dossier = parseNativeReviewDossier(parseJson(readFileSync(dossierPath, 'utf8'), 'review dossier'));
    assertApprovedDossier(
        dossier,
        number,
        head,
        base,
        `PR #${number} general review dossier does not bind the approved head and base`
    );
    const approvalId = publishedReviewId(dossier);
    if (approvalId !== undefined) {
        const supplemental = readSupplementalAuthorization(bundle, dossier, approvalId);
        if (supplemental !== undefined) {
            return supplemental;
        }
    }
    return {
        kind: 'required',
        authorization: deliveryAuthorization(dossier),
        dossierDigest: nativeAuthorizedEvidenceDigest(dossier),
    };
}

export function readDeliveryReviewAuthorization(
    primaryRoot: string,
    number: number,
    head: string,
    capture: (command: string, args: string[]) => string,
    reviewPolicy?: (head: string) => { general: boolean; base: string }
): DeliveryAuthorizationBinding {
    const bundle = reviewBundlePath(primaryRoot, number, head);
    const policy =
        reviewPolicy?.(head) ??
        (() => {
            const pin = process.env[TRUSTED_ORIGIN_COMMIT_ENV] ?? '';
            if (!/^[0-9a-f]{40,64}$/u.test(head) || !/^[0-9a-f]{40,64}$/u.test(pin)) {
                fail('delivery review policy requires a valid head and trusted pin');
            }
            const base = capture('git', ['merge-base', '--all', head, pin]);
            return {
                base,
                general: readGeneralReviewPolicy(primaryRoot, base, pin, (command, args) => capture(command, args)),
            };
        })();
    const dossierPath = join(bundle, 'dossier.json');
    if (policy.general) {
        return readGeneralAuthorization(bundle, number, head, policy.base);
    }
    if (!existsSync(join(bundle, 'risk-plan.json'))) {
        assertLegacyReviewBundle(number, head, bundle);
        return { kind: 'legacy' };
    }
    if (!existsSync(dossierPath)) {
        fail(`PR #${number} review bundle carries a risk plan but no dossier at ${dossierPath}`);
    }
    const dossier = parseNativeReviewDossier(parseJson(readFileSync(dossierPath, 'utf8'), 'review dossier'));
    if (dossier.format !== 'dossier-v1') {
        fail('historical review requires a v1 dossier');
    }
    return {
        kind: 'required',
        authorization: deliveryAuthorization(dossier),
        dossierDigest: nativeAuthorizedEvidenceDigest(dossier),
    };
}

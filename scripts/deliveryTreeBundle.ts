import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { contains, statOf } from './deliveryTreePaths.ts';
import { githubAuthorizationGitEnv, spawnCapture } from './githubAppIdentity.ts';
import { reviewBundlePath } from './reviewBundleLocator.ts';
import { readGeneralReviewPolicy } from './reviewPolicyMarker.ts';

import type { ExactRange } from './deliveryTree.ts';

const COMMON_REQUIRED_BUNDLE_ARTIFACTS = [
    'diff.patch',
    'manifest.json',
    'pr.md',
    'review-size.json',
    'contracts/AGENTS.md',
    'contracts/CLAUDE.md',
] as const;
const LEGACY_REQUIRED_BUNDLE_ARTIFACTS = [...COMMON_REQUIRED_BUNDLE_ARTIFACTS, 'risk-plan.json'] as const;
type ReviewPolicy = 'legacy' | 'general-v1';

function fail(message: string): never {
    throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReadableDirectory(bundle: string): boolean {
    try {
        if (!statSync(bundle).isDirectory()) {
            return false;
        }
        readdirSync(bundle);
        return true;
    } catch {
        return false;
    }
}

function readableDirectory(input: string): string {
    let bundle: string | undefined;
    try {
        bundle = realpathSync(input);
    } catch {
        bundle = undefined;
    }
    if (bundle === undefined || !isReadableDirectory(bundle)) {
        fail('review bundle is missing or unreadable');
    }
    return bundle;
}

export function canonicalBundlePath(primary: string, pr: number, headSha: string): string {
    const expected = reviewBundlePath(primary, pr, headSha);
    let bundle: string | undefined;
    try {
        bundle = realpathSync(expected);
    } catch {
        bundle = undefined;
    }
    if (bundle === undefined || bundle !== expected || !contains(join(primary, '.agents', 'review-bundles'), bundle)) {
        fail('bundle is not the canonical protected review bundle');
    }
    return bundle;
}

function readManifest(bundle: string): unknown {
    try {
        return JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
    } catch {
        return fail('invalid manifest');
    }
}

function manifestFields(value: unknown): Record<string, unknown> {
    if (
        !isRecord(value) ||
        ['pr', 'baseRefName', 'baseSha', 'headSha', 'generated'].some((name) => !Object.hasOwn(value, name))
    ) {
        fail('invalid manifest');
    }
    return value;
}

function assertManifestMatches(manifest: Record<string, unknown>, pr: number, range: ExactRange): void {
    if (
        manifest.pr !== pr ||
        manifest.baseRefName !== 'main' ||
        manifest.baseSha !== range.baseSha ||
        manifest.headSha !== range.headSha
    ) {
        fail('bundle does not match lane');
    }
}

function generatedNames(manifest: Record<string, unknown>): string[] {
    const generated = manifest.generated;
    if (!Array.isArray(generated)) {
        fail('invalid manifest');
    }
    const names: string[] = [];
    for (const name of generated) {
        if (typeof name !== 'string' || name === '') {
            fail('invalid manifest');
        }
        names.push(name);
    }
    return names;
}

function reviewPolicy(manifest: Record<string, unknown>): ReviewPolicy {
    if (!Object.hasOwn(manifest, 'reviewPolicy')) {
        return 'legacy';
    }
    if (manifest.reviewPolicy === 'general-v1') {
        return 'general-v1';
    }
    return fail('invalid manifest');
}

function expectedReviewPolicy(primary: string, base: string): ReviewPolicy {
    const pin = spawnCapture('git', ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], {
        cwd: primary,
        env: githubAuthorizationGitEnv(),
    });
    return readGeneralReviewPolicy(primary, base, pin, spawnCapture) ? 'general-v1' : 'legacy';
}

function safeRelativePath(name: string): boolean {
    if (name === '' || isAbsolute(name)) {
        return false;
    }
    return name.split(/[\\/]+/u).every((component) => component !== '' && component !== '.' && component !== '..');
}

function validateGeneratedArtifacts(bundle: string, generated: string[], policy: ReviewPolicy): void {
    const required = policy === 'general-v1' ? COMMON_REQUIRED_BUNDLE_ARTIFACTS : LEGACY_REQUIRED_BUNDLE_ARTIFACTS;
    for (const name of required) {
        if (!generated.includes(name)) {
            fail('review bundle is missing required artifacts');
        }
    }
    if (policy === 'general-v1' && generated.includes('risk-plan.json')) {
        fail('general review bundle must not include a risk plan');
    }
    for (const name of generated) {
        if (!safeRelativePath(name)) {
            fail('invalid manifest');
        }
        let artifact: string | undefined;
        try {
            artifact = realpathSync(join(bundle, name));
        } catch {
            artifact = undefined;
        }
        if (artifact === undefined) {
            fail('review bundle is missing generated artifact');
        }
        if (!contains(bundle, artifact)) {
            fail('invalid manifest');
        }
        const info = statOf(artifact);
        if (info === undefined || !info.isFile()) {
            fail('review bundle is missing generated artifact');
        }
    }
}

function verifyDiffDigest(bundle: string, digest: string): void {
    const diff = readFileSync(join(bundle, 'diff.patch'));
    if (createHash('sha256').update(diff).digest('hex') !== digest) {
        fail('bundle diff.patch differs from the signed diff');
    }
}

export function verifyBundle(
    primary: string,
    pr: number | undefined,
    range: ExactRange,
    digest: string,
    bundleInput: string
): string {
    const bundle = readableDirectory(bundleInput);
    if (pr === undefined) {
        return bundle;
    }
    if (bundle !== canonicalBundlePath(primary, pr, range.headSha)) {
        fail('bundle is not the canonical protected review bundle');
    }
    const manifest = manifestFields(readManifest(bundle));
    assertManifestMatches(manifest, pr, range);
    const declaredPolicy = reviewPolicy(manifest);
    const expectedPolicy = expectedReviewPolicy(primary, range.baseSha);
    if (declaredPolicy !== expectedPolicy) {
        fail('review bundle policy does not match the signed base');
    }
    validateGeneratedArtifacts(bundle, generatedNames(manifest), expectedPolicy);
    verifyDiffDigest(bundle, digest);
    return bundle;
}

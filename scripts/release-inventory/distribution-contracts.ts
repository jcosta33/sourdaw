import { resolve } from 'node:path';

import { checkPublicAudioWorklets } from '../checkPublicAudioWorklets.ts';
import { DEPENDENCY_LICENSE_REPORT_PATH } from '../dependencyLicenseReport.ts';
import { curatedDependencyLicenseProofsDigest } from '../releaseInventoryLicenceSnapshots.ts';

import {
    ADAPTED_MIT_COMMIT,
    ADAPTED_MIT_LICENSE_PATH,
    ADAPTED_MIT_LICENSE_PROOF_PATH,
    ADAPTED_MIT_LICENSE_SHA256,
    ADAPTED_MIT_NOTICE_PATH,
    ADAPTED_MIT_SOURCE_PATH,
    ADAPTED_MIT_UPSTREAM_PROOF_PATH,
    ADAPTED_MIT_UPSTREAM_SOURCE_SHA256,
    ADAPTED_ORIGINAL_COMMIT,
    ADAPTED_ORIGINAL_MIT_LICENSE_PATH,
    ADAPTED_ORIGINAL_SOURCE_PATH,
    ADAPTED_ORIGINAL_SOURCE_SHA256,
    ADAPTED_ORIGINAL_UPSTREAM_PROOF_PATH,
    TRADEMARK_NOTICE_PATH,
    type ReleaseSurface,
    type SurfaceContract,
    type TrademarkSurfaceContract,
} from './contracts.ts';
import { fileSha256 } from './repository-read.ts';
import { assertSurfaceContract } from './surfaces.ts';

export function audioWorkletReleaseInventoryContract(root: string): SurfaceContract {
    const sources = checkPublicAudioWorklets(root);
    return {
        kind: 'project-source',
        paths: [...sources],
        sources: [...sources],
        revisions: ['not-applicable:direct-project-source'],
        digests: sources.map((path) => `sha256:${fileSha256(resolve(root, path))}:${path}`),
        licenses: ['Apache-2.0'],
    };
}

export function adaptedMitSourceReleaseInventoryContract(root: string): SurfaceContract {
    assertAdaptedMitSourceProofs(root);
    return {
        kind: 'adapted-source',
        paths: [
            ADAPTED_MIT_SOURCE_PATH,
            ADAPTED_MIT_UPSTREAM_PROOF_PATH,
            ADAPTED_MIT_LICENSE_PROOF_PATH,
            ADAPTED_ORIGINAL_UPSTREAM_PROOF_PATH,
            ADAPTED_MIT_LICENSE_PATH,
            ADAPTED_ORIGINAL_MIT_LICENSE_PATH,
            ADAPTED_MIT_NOTICE_PATH,
        ],
        sources: [
            `git:github.com/sourcebox/mi-plaits-dsp-rs@${ADAPTED_MIT_COMMIT}:src/drums/analog_bass_drum.rs`,
            `git:github.com/sourcebox/mi-plaits-dsp-rs@${ADAPTED_MIT_COMMIT}:LICENSE.txt`,
            `git:github.com/pichenettes/eurorack@${ADAPTED_ORIGINAL_COMMIT}:${ADAPTED_ORIGINAL_SOURCE_PATH}`,
            ADAPTED_MIT_SOURCE_PATH,
        ],
        revisions: [ADAPTED_MIT_COMMIT, ADAPTED_ORIGINAL_COMMIT],
        digests: [
            `sha256:${fileSha256(resolve(root, ADAPTED_MIT_SOURCE_PATH))}:${ADAPTED_MIT_SOURCE_PATH}`,
            `sha256:${ADAPTED_MIT_UPSTREAM_SOURCE_SHA256}:${ADAPTED_MIT_UPSTREAM_PROOF_PATH}`,
            `sha256:${ADAPTED_MIT_LICENSE_SHA256}:git:github.com/sourcebox/mi-plaits-dsp-rs@${ADAPTED_MIT_COMMIT}:LICENSE.txt`,
            `sha256:${ADAPTED_MIT_LICENSE_SHA256}:${ADAPTED_MIT_LICENSE_PROOF_PATH}`,
            `sha256:${fileSha256(resolve(root, ADAPTED_MIT_LICENSE_PATH))}:${ADAPTED_MIT_LICENSE_PATH}`,
            `sha256:${ADAPTED_ORIGINAL_SOURCE_SHA256}:git:github.com/pichenettes/eurorack@${ADAPTED_ORIGINAL_COMMIT}:${ADAPTED_ORIGINAL_SOURCE_PATH}`,
            `sha256:${ADAPTED_ORIGINAL_SOURCE_SHA256}:${ADAPTED_ORIGINAL_UPSTREAM_PROOF_PATH}`,
            `sha256:${fileSha256(resolve(root, ADAPTED_ORIGINAL_MIT_LICENSE_PATH))}:${ADAPTED_ORIGINAL_MIT_LICENSE_PATH}`,
            `sha256:${fileSha256(resolve(root, ADAPTED_MIT_NOTICE_PATH))}:${ADAPTED_MIT_NOTICE_PATH}`,
        ],
        licenses: ['MIT'],
    };
}

export function assertAdaptedMitSourceProofs(root: string): void {
    for (const [path, expected] of [
        [ADAPTED_MIT_UPSTREAM_PROOF_PATH, ADAPTED_MIT_UPSTREAM_SOURCE_SHA256],
        [ADAPTED_ORIGINAL_UPSTREAM_PROOF_PATH, ADAPTED_ORIGINAL_SOURCE_SHA256],
    ] as const) {
        if (fileSha256(resolve(root, path)) !== expected) {
            throw new Error(`${path}: pinned upstream source proof drifted`);
        }
    }
    if (fileSha256(resolve(root, ADAPTED_MIT_LICENSE_PROOF_PATH)) !== ADAPTED_MIT_LICENSE_SHA256) {
        throw new Error(`${ADAPTED_MIT_LICENSE_PROOF_PATH}: pinned upstream license proof drifted`);
    }
    if (fileSha256(resolve(root, ADAPTED_MIT_LICENSE_PATH)) !== ADAPTED_MIT_LICENSE_SHA256) {
        throw new Error(`${ADAPTED_MIT_LICENSE_PATH}: distributed upstream license drifted`);
    }
}

export function projectLicenseDistributionReleaseInventoryContract(root: string): SurfaceContract {
    const paths = [
        '.gitattributes',
        'LICENSE',
        'NOTICE',
        'public/legal/Apache-2.0.txt',
        DEPENDENCY_LICENSE_REPORT_PATH,
        'public/legal/SOURDAW-NOTICE.txt',
        'public/legal/THIRD-PARTY-NOTICES.md',
        'package.json',
        'server/LICENSE',
        'server/NOTICE',
        'server/THIRD-PARTY-NOTICES.md',
        'server/package.json',
        'Cargo.toml',
        'crates/**',
        'release/dependency-license-proofs.json',
        'release/dependency-license-proofs/**',
        'release/spdx-license-texts/**',
        'release/upstream-proofs/**',
        'scripts/dependencyLicenseReport.ts',
    ];
    return {
        kind: 'distribution',
        paths,
        sources: paths,
        revisions: ['current tracked project license and pinned dependency evidence'],
        digests: [
            `sha256:${fileSha256(resolve(root, 'LICENSE'))}:LICENSE`,
            `sha256:${fileSha256(resolve(root, 'NOTICE'))}:NOTICE`,
            `sha256:${fileSha256(resolve(root, DEPENDENCY_LICENSE_REPORT_PATH))}:${DEPENDENCY_LICENSE_REPORT_PATH}`,
            curatedDependencyLicenseProofsDigest(root),
        ],
        licenses: ['Apache-2.0', `per-package terms:${DEPENDENCY_LICENSE_REPORT_PATH}`],
    };
}

export function assertProjectLicenseDistributionReleaseInventory(
    root: string,
    surface: Partial<ReleaseSurface> | undefined
): void {
    assertSurfaceContract(
        surface,
        projectLicenseDistributionReleaseInventoryContract(root),
        'project license distribution'
    );
}

export function trademarkReleaseInventoryContract(root: string): TrademarkSurfaceContract {
    return {
        kind: 'reference-map',
        sources: [TRADEMARK_NOTICE_PATH, 'current source text'],
        revisions: ['current release text'],
        digests: [`sha256:${fileSha256(resolve(root, TRADEMARK_NOTICE_PATH))}:${TRADEMARK_NOTICE_PATH}`],
        licenses: ['not-applicable:trademark-rights-not-granted'],
    };
}

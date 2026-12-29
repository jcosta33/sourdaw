import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DDSP_ARTIFACTS, DDSP_CHECKPOINT_VERSION } from '../../src/modules/BrowserAi/models/DdspArtifactManifest.ts';
import { stringLiterals } from '../releaseInventoryStringLiterals.ts';

import {
    DDSP_ADMISSION_DECISION_PATH,
    DDSP_ADMISSION_SOURCE_PATH,
    DDSP_ARTIFACT_MANIFEST_PATH,
    DDSP_MODEL_ENFORCEMENT_PATHS,
    DDSP_MODEL_PATHS,
    DDSP_TFJS_APPLICATION_RUNTIME_PATHS,
    DDSP_TFJS_LEGAL_PATHS,
    DDSP_TFJS_RUNTIME_PATHS,
    DDSP_WITHHOLD_DECISION_PATH,
    type ReleaseSurface,
} from './contracts.ts';
import { fileSha256 } from './repository-read.ts';
import { assertSurfaceContract } from './surfaces.ts';

export function ddspTfjsRuntimeReleaseInventoryContract(root: string): Partial<ReleaseSurface> {
    return {
        kind: 'runtime-library',
        retention: 'keep-with-obligations',
        owner: 'OS-04',
        releaseModes: ['source', 'web', 'desktop'],
        paths: [...DDSP_TFJS_RUNTIME_PATHS],
        sources: [
            'git:github.com/tensorflow/tfjs@e5d5e9371ed1fd0a4df6d7cd0b947d2a820cefd7',
            'git:github.com/dcodeIO/long.js@941c5c62471168b5d18153755c2a7b38d2560e58',
            'git:github.com/davidbau/seedrandom@4460ad325a0a15273a211e509f03ae0beb99511a',
            'git:github.com/magenta/magenta-js@0692eb2b79681f062c6b6dd53a0361967f298caa:music/src/ddsp/model.ts',
            'package.json',
            'pnpm-lock.yaml',
        ],
        revisions: [
            '@tensorflow/tfjs-core 4.22.0',
            '@tensorflow/tfjs-converter 4.22.0',
            '@tensorflow/tfjs-backend-webgpu 4.22.0',
            '@tensorflow/tfjs-backend-cpu 4.22.0 shared helpers only',
            'long 4.0.0',
            'seedrandom 3.0.5',
            'Magenta.js 0692eb2b79681f062c6b6dd53a0361967f298caa Roll operation',
            'runtime tfjs-4.22.0-webgpu-raw-v1',
        ],
        digests: [
            'npm-integrity:sha512-LEkOyzbknKFoWUwfkr59vSB68DMJ4cjwwHgicXN0DUi3a0Vh1Er3JQqCI1Hl86GGZQvY8ezVrtDIvqR1ZFW55A==:@tensorflow/tfjs-core@4.22.0',
            'npm-integrity:sha512-PT43MGlnzIo+YfbsjM79Lxk9lOq6uUwZuCc8rrp0hfpLjF6Jv8jS84u2jFb+WpUeuF4K33ZDNx8CjiYrGQ2trQ==:@tensorflow/tfjs-converter@4.22.0',
            'npm-integrity:sha512-lvIc7Af4Tl2BCdYp43iQmSCRq3asaKT0q2xaErphXiUZ+jqeB0bQa0ZvQys1Xatvto0U4/c90DVsHPfvkn5ftg==:@tensorflow/tfjs-backend-webgpu@4.22.0',
            'npm-integrity:sha512-1u0FmuLGuRAi8D2c3cocHTASGXOmHc/4OvoVDENJayjYkS119fcTcQf4iHrtLthWyDIPy3JiPhRrZQC9EwnhLw==:@tensorflow/tfjs-backend-cpu@4.22.0',
            'npm-integrity:sha512-XsP+KhQif4bjX1kbuSiySJFNAehNxgLb6hPRGJ9QsUr8ajHkuXGdrHmFUTUUXhDwVX2R5bY4JNZEwbUiMhV+MA==:long@4.0.0',
            'npm-integrity:sha512-8OwmbklUNzwezjGInmZ+2clQmExQPvomqjL7LFqOYqtmuxRgQYqOD3mHaU+MvZn5FLUeVxVfQjwLZW/n/JFuqg==:seedrandom@3.0.5',
            ...DDSP_TFJS_APPLICATION_RUNTIME_PATHS.map((path) => `sha256:${fileSha256(resolve(root, path))}:${path}`),
            ...DDSP_TFJS_LEGAL_PATHS.map((path) => `sha256:${fileSha256(resolve(root, path))}:${path}`),
        ],
        licenses: [
            'Apache-2.0:TensorFlow.js',
            'Apache-2.0:long',
            'Apache-2.0:Magenta.js-Roll-adaptation',
            'MIT:seedrandom-and-Alea',
        ],
        productSurfaces: ['browser and desktop DDSP hardware-WebGPU worker runtime'],
        evidence: [
            'Exact package versions and npm integrity digests are pinned in the install graph; package and lock file contents are not independently content-digested here.',
            'The release validator content-digests the application runtime sources and legal files listed by this surface.',
            'Together these records bind the dependency integrity, application runtime, and legal-file obligations represented here without claiming a self-referential complete closure.',
            'The runtime accepts only locally verified checkpoint artifact transfers and registers no CPU or WebGL fallback.',
        ],
        obligations: [
            'Keep the Apache-2.0 and MIT texts and exact component notices with every distribution.',
            'Do not characterize separately downloaded DDSP checkpoint artifacts under these runtime licenses.',
        ],
    };
}

/** Withheld status, provenance anchors, and egress closure for the Magenta DDSP checkpoints. */
export function ddspModelsReleaseInventoryContract(root: string): Partial<ReleaseSurface> {
    const decision = readFileSync(resolve(root, DDSP_WITHHOLD_DECISION_PATH), 'utf8');
    const withheldManifest = /Withheld `DdspArtifactManifest` SHA-256:\s*`([a-f0-9]{64})`/u.exec(decision)?.[1];
    const currentManifest = fileSha256(resolve(root, DDSP_ARTIFACT_MANIFEST_PATH));
    if (withheldManifest === undefined || withheldManifest !== currentManifest) {
        throw new Error('ADR 0077 does not withhold the current DDSP artifact manifest');
    }
    const admissionSource = readFileSync(resolve(root, DDSP_ADMISSION_SOURCE_PATH), 'utf8');
    if (!/\bddsp:\s*false\b/u.test(admissionSource) || /\bddsp:\s*true\b/u.test(admissionSource)) {
        throw new Error('DDSP release admission must remain false while checkpoint weights lack a verified license');
    }
    const protocolSource = readFileSync(resolve(root, 'electron/protocol.ts'), 'utf8');
    // Check code literals rather than prose comments: protocol.ts explains why GCS is absent in JSDoc.
    const referencesCheckpointHost = (source: string): boolean =>
        source.includes('storage.googleapis.com') || source.includes('magentadata');
    if (
        stringLiterals(protocolSource).some(
            (literal) => literal.includes('storage.googleapis.com') || literal.includes('magentadata')
        )
    ) {
        throw new Error(
            'electron/protocol.ts must not reference Magenta or Google Cloud Storage checkpoint origins while DDSP is withheld'
        );
    }
    if (referencesCheckpointHost(readFileSync(resolve(root, 'vercel.json'), 'utf8'))) {
        throw new Error(
            'vercel.json must not reference Magenta or Google Cloud Storage checkpoint origins while DDSP is withheld'
        );
    }
    const notice = readFileSync(resolve(root, 'public/legal/THIRD-PARTY-NOTICES.md'), 'utf8');
    if (
        !notice.includes('checkpoint license remains unverified') ||
        !notice.includes('DDSP checkpoint downloads are withheld from release') ||
        notice.includes("the user's browser downloads the exact pinned bytes directly from Magenta")
    ) {
        throw new Error(
            'public/legal/THIRD-PARTY-NOTICES.md must state that DDSP downloads are withheld and checkpoint license unverified'
        );
    }
    const artifacts = Object.values(DDSP_ARTIFACTS).flat();

    return {
        kind: 'model-stack',
        retention: 'defer-behind-admission',
        owner: 'OS-04',
        releaseModes: ['source', 'web', 'desktop'],
        paths: [...DDSP_MODEL_PATHS],
        sources: [DDSP_ARTIFACT_MANIFEST_PATH, DDSP_ADMISSION_DECISION_PATH, DDSP_WITHHOLD_DECISION_PATH],
        revisions: [
            DDSP_CHECKPOINT_VERSION,
            'Magenta.js 0692eb2b79681f062c6b6dd53a0361967f298caa',
            `${artifacts.length} unadmitted exact artifacts`,
        ],
        digests: [
            `sha256:${fileSha256(resolve(root, DDSP_ADMISSION_DECISION_PATH))}:${DDSP_ADMISSION_DECISION_PATH}`,
            `sha256:${fileSha256(resolve(root, DDSP_WITHHOLD_DECISION_PATH))}:${DDSP_WITHHOLD_DECISION_PATH}`,
            `sha256:${fileSha256(resolve(root, 'electron/protocol.ts'))}:electron/protocol.ts`,
            `sha256:${fileSha256(resolve(root, 'vercel.json'))}:vercel.json`,
            `sha256:${currentManifest}:${DDSP_ARTIFACT_MANIFEST_PATH}`,
            `sha256:${fileSha256(resolve(root, 'public/legal/THIRD-PARTY-NOTICES.md'))}:public/legal/THIRD-PARTY-NOTICES.md`,
            ...DDSP_MODEL_ENFORCEMENT_PATHS.map((path) => `sha256:${fileSha256(resolve(root, path))}:${path}`),
        ],
        licenses: ['unverified:exact-GCS-checkpoint-artifacts'],
        productSurfaces: ['withheld DDSP checkpoint downloads (no DDSP instruments or download controls admitted)'],
        evidence: [
            'MODEL_RELEASE_ADMISSION.ddsp is false, and initBrowserAi and ModelManagerPanel gate on it so no DDSP download or render path is offered.',
            'The Magenta GCS checkpoint origin is absent from both the desktop PRODUCTION_CSP and the hosted vercel.json connect-src.',
            'Sourdaw neither bundles nor redistributes checkpoint weights, and the checkpoint weight license remains unverified.',
        ],
        obligations: [
            'Keep MODEL_RELEASE_ADMISSION.ddsp false and closed until a verified checkpoint weight license is admitted by a new ADR.',
            'Keep the Magenta checkpoint origin out of electron/protocol.ts and vercel.json connect-src while downloads are withheld.',
            'Do not mirror or self-host unlicensed checkpoint weights, including as an execution of issue #2595.',
            'Do not characterize checkpoint weights under the Magenta.js or TensorFlow.js runtime licenses.',
        ],
    };
}

export function assertDdspModelsReleaseInventory(root: string, surface: Partial<ReleaseSurface> | undefined): void {
    assertSurfaceContract(surface, ddspModelsReleaseInventoryContract(root), 'DDSP models');
}

export function assertDdspTfjsRuntimeReleaseInventory(
    root: string,
    surface: Partial<ReleaseSurface> | undefined
): void {
    assertSurfaceContract(surface, ddspTfjsRuntimeReleaseInventoryContract(root), 'DDSP TF.js runtime');
}

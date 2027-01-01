import { resolve } from 'node:path';

import { ensureStagedElectronFfmpeg } from '../patentFreeElectronFfmpeg.ts';

import { argument, gitRevision } from './assembly-git.ts';
import { validateReleaseProof } from './candidate-validation.ts';
import { assembleCorrespondingSourceProof, validateCorrespondingSourceProof } from './corresponding-source.ts';
import { assembleReleaseProof } from './release-assembly.ts';

import type { ElectronRuntimeContract } from '../electronRuntimeContract.ts';

export async function runReleaseProofCliWithRoot(
    args: readonly string[],
    root: string,
    runtimeContract: ElectronRuntimeContract,
    options: { fetcher?: typeof fetch } = {}
): Promise<string> {
    const mode = args[0] ?? 'check';
    if (mode === 'check' || mode === 'check-source') {
        const candidate = resolve(argument(args, '--candidate'));
        if (mode === 'check') {
            await ensureStagedElectronFfmpeg(runtimeContract, { fetcher: options.fetcher }, root);
        }
        const expectedRevision = gitRevision(root);
        const validate = mode === 'check-source' ? validateCorrespondingSourceProof : validateReleaseProof;
        const label = mode === 'check-source' ? 'corresponding source proof' : 'release proof';
        const errors = await validate({ root, candidate, expectedRevision, runtimeContract });
        if (errors.length > 0) {
            throw new Error(errors.join('\n'));
        }
        return `${label} valid: ${expectedRevision}\n`;
    }
    if (mode === 'assemble-source') {
        const lgplCheckouts = {
            faust: resolve(argument(args, '--faust-source')),
            faustlibraries: resolve(argument(args, '--faustlibraries-source')),
            lamejs: resolve(argument(args, '--lamejs-source')),
        };
        await assembleCorrespondingSourceProof(
            root,
            resolve(argument(args, '--output')),
            resolve(argument(args, '--electron-source')),
            resolve(argument(args, '--ffmpeg-source')),
            runtimeContract,
            lgplCheckouts
        );
        return `corresponding source proof assembled: ${gitRevision(root)}\n`;
    }
    if (mode === 'assemble') {
        await assembleReleaseProof(
            root,
            resolve(argument(args, '--output')),
            resolve(argument(args, '--electron-source')),
            resolve(argument(args, '--ffmpeg-source')),
            runtimeContract
        );
        return `release proof assembled: ${gitRevision(root)}\n`;
    }
    throw new Error(`unknown release-proof mode: ${mode}`);
}

import { execFileSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const REVIEW_DIFF_MAX_BYTES = 512 * 1024 * 1024;

const REVIEW_DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--text', '--ignore-submodules=none'] as const;

/**
 * Git arguments shared by the signed worker diff and the canonical review bundle diff.
 *
 * Both callers run from the protected primary so `.gitattributes` comes from one tree. `--text`
 * keeps a lane-writable shared `-diff` attribute or `diff.<driver>.binary` config from redacting
 * the change from both copies, `--ignore-submodules=none` overrides a shared
 * `diff.ignoreSubmodules=all`, and the program-aware options refuse lane-configured diff drivers.
 */
export function reviewDiffGitArgs(baseSha: string, headSha: string): string[] {
    return ['diff', ...REVIEW_DIFF_OPTIONS, `${baseSha}...${headSha}`];
}

/** Numstat counterpart of `reviewDiffGitArgs`, with the same content and submodule rules. */
export function reviewNumstatGitArgs(baseSha: string, headSha: string): string[] {
    return ['diff', '--numstat', '-z', ...REVIEW_DIFF_OPTIONS, `${baseSha}...${headSha}`];
}

export function captureReviewDiff(
    primaryRoot: string,
    baseSha: string,
    headSha: string,
    env: NodeJS.ProcessEnv
): Buffer {
    return execFileSync('git', reviewDiffGitArgs(baseSha, headSha), {
        cwd: primaryRoot,
        env,
        maxBuffer: REVIEW_DIFF_MAX_BYTES,
    });
}

type ReviewDiffOutput = {
    baseSha: string;
    headSha: string;
    digest: string;
    patch: Buffer;
};

async function writeStdout(bytes: Buffer): Promise<void> {
    if (process.stdout.write(bytes)) {
        return;
    }
    await new Promise<void>((resolve) => {
        process.stdout.once('drain', () => resolve());
    });
}

async function writeJsonString(bytes: Buffer): Promise<void> {
    const decoder = new StringDecoder('utf8');
    const chunkBytes = 1024 * 1024;
    let pendingHighSurrogate = '';
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        let text = pendingHighSurrogate + decoder.write(bytes.subarray(offset, offset + chunkBytes));
        pendingHighSurrogate = '';
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
            pendingHighSurrogate = text.slice(-1);
            text = text.slice(0, -1);
        }
        if (text !== '') {
            await writeStdout(Buffer.from(JSON.stringify(text).slice(1, -1)));
        }
    }
    const tail = pendingHighSurrogate + decoder.end();
    if (tail !== '') {
        await writeStdout(Buffer.from(JSON.stringify(tail).slice(1, -1)));
    }
}

export async function writeReviewDiffJson(diff: ReviewDiffOutput): Promise<void> {
    await writeStdout(
        Buffer.from(
            `{"baseSha":${JSON.stringify(diff.baseSha)},"headSha":${JSON.stringify(diff.headSha)},"digest":${JSON.stringify(diff.digest)},"patch":"`
        )
    );
    await writeJsonString(diff.patch);
    await writeStdout(Buffer.from('","patchBase64":"'));
    const chunkBytes = 3 * 1024 * 1024;
    for (let offset = 0; offset < diff.patch.length; offset += chunkBytes) {
        await writeStdout(Buffer.from(diff.patch.subarray(offset, offset + chunkBytes).toString('base64')));
    }
    await writeStdout(Buffer.from('"}\n'));
}

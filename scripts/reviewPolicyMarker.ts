import { githubAuthorizationGitEnv, type spawnCapture } from './githubAppIdentity.ts';
import { fail, TRUSTED_ORIGIN_COMMIT_ENV } from './prContract.ts';

/** Read a policy marker from the verified base and its unique trusted-pin ancestor. */
export function readReviewPolicyMarker(
    primaryRoot: string,
    base: string,
    capture: typeof spawnCapture,
    marker: string
): boolean {
    const pin = process.env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (!/^[0-9a-f]{40,64}$/u.test(base) || pin === undefined || !/^[0-9a-f]{40,64}$/u.test(pin)) {
        return false;
    }
    const env = githubAuthorizationGitEnv();
    let ancestor: string;
    try {
        ancestor = capture('git', ['merge-base', '--all', base, pin], { cwd: primaryRoot, env });
    } catch {
        return false;
    }
    if (!/^[0-9a-f]{40,64}$/u.test(ancestor)) {
        return false;
    }
    const marked = (sha: string) =>
        capture('git', ['show', `${sha}:AGENTS.md`], { cwd: primaryRoot, env })
            .split(/\r?\n/u)
            .includes(marker);
    return marked(ancestor) && (ancestor === base || marked(base));
}

export const GENERAL_REVIEW_POLICY_MARKER = '<!-- sourdaw-review-general-verdict-v1 -->';

/** Strict activation reads only a verified base and the unique ancestor of the trusted pin. */
export function readGeneralReviewPolicy(
    primaryRoot: string,
    base: string,
    pin: string,
    capture: typeof spawnCapture
): boolean {
    if (!/^[0-9a-f]{40,64}$/u.test(base) || !/^[0-9a-f]{40,64}$/u.test(pin)) {
        fail('general review policy requires valid verified base and trusted pin');
    }
    const env = githubAuthorizationGitEnv();
    const ancestor = capture('git', ['merge-base', '--all', base, pin], { cwd: primaryRoot, env });
    if (!/^[0-9a-f]{40,64}$/u.test(ancestor)) {
        fail('general review policy requires a unique trusted ancestor');
    }
    const marked = (sha: string) =>
        capture('git', ['show', `${sha}:AGENTS.md`], { cwd: primaryRoot, env })
            .split(/\r?\n/u)
            .includes(GENERAL_REVIEW_POLICY_MARKER);
    const ancestorMarked = marked(ancestor);
    const baseMarked = ancestor === base ? ancestorMarked : marked(base);
    return ancestorMarked && baseMarked;
}

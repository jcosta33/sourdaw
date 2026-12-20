import { parseJson } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';

/** The one `ShellRunner` member the GitHub REST readers use. */
export type RestCapture = {
    /** `trim: false` keeps leading and trailing whitespace, which NUL-separated output depends on. */
    capture: (command: string, args: string[], options?: { trim?: boolean }) => string;
};

/** GitHub Actions' immutable app node id; the app's slug and name are display only. */
export const GITHUB_ACTIONS_APP_NODE_ID = 'MDM6QXBwMTUzNjg=';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPaginatedRestPages(shell: RestCapture, path: string, label: string): unknown[] {
    const pages = parseJson<unknown>(shell.capture('gh', ['api', '--paginate', '--slurp', path]), label);
    if (!Array.isArray(pages) || pages.length === 0) {
        fail(`${label} is unreadable`);
    }
    return pages;
}

/** Every item of a `{ total_count, <key>: [] }` listing, refused unless the pages add up to the total. */
export function readCountedRestItems(
    shell: RestCapture,
    path: string,
    key: string,
    label: string
): Record<string, unknown>[] {
    let total: number | undefined;
    const items: unknown[] = [];
    for (const page of readPaginatedRestPages(shell, path, label)) {
        if (!isRecord(page) || !Number.isSafeInteger(page.total_count) || !Array.isArray(page[key])) {
            fail(`${label} is unreadable`);
        }
        if (total !== undefined && total !== page.total_count) {
            fail(`${label} changed while it was read`);
        }
        total = page.total_count as number;
        items.push(...(page[key] as unknown[]));
    }
    if (items.length !== total) {
        fail(`${label} is incomplete: ${items.length} of ${String(total)} item(s) read`);
    }
    if (!items.every(isRecord)) {
        fail(`${label} is unreadable`);
    }
    return items;
}

export function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

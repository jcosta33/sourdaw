import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { OFFICIAL_RELEASES_URL_PREFIX, isOfficialReleaseUrl } from './appUpdateUrl.js';

import type { AppUpdateCheckOptions, AppUpdateCheckResult } from './channels.js';

export { OFFICIAL_RELEASES_URL_PREFIX, isOfficialReleaseUrl };

export const GITHUB_RELEASES_API_URL = 'https://api.github.com/repos/jcosta33/sourdaw/releases/latest';
export const UPDATE_CHECK_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_CHECK_TIMEOUT_MS = 10_000;
export const MAX_SUMMARY_LINES = 3;

const MAX_SUMMARY_LINE_CHARS = 140;
const MAX_FORMAT_NOTICE_CHARS = 180;
const SEMVER_PATTERN =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const GENERIC_HEADING_PATTERN = /^(?:what's changed|full changelog|release notes)\b/iu;
const FORMAT_NOTICE_PATTERN = /(?:project format|file format|format change|format migration|schema version)/iu;

export type ParsedSemver = {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
    readonly prerelease: string | null;
};

export type UpdateFetchResponse = {
    readonly ok: boolean;
    readonly status: number;
    readonly json: () => Promise<unknown>;
};

export type UpdateFetch = (
    url: string,
    init?: {
        readonly method?: string;
        readonly headers?: Record<string, string>;
        readonly signal?: AbortSignal;
    }
) => Promise<UpdateFetchResponse>;

export type AppUpdateCheckerDeps = {
    readonly getCurrentVersion: () => string;
    readonly fetchImpl?: UpdateFetch;
    readonly now?: () => number;
    readonly readLastCheckedAt?: () => Promise<number | null>;
    readonly writeLastCheckedAt?: (timestampMs: number) => Promise<void>;
    readonly timeoutMs?: number;
};

export const parseSemver = (raw: string): ParsedSemver | null => {
    const match = SEMVER_PATTERN.exec(raw.trim());
    if (match === null) {
        return null;
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
        return null;
    }
    return {
        major,
        minor,
        patch,
        prerelease: match[4] ?? null,
    };
};

export const isStrictlyNewerStableRelease = (currentVersion: string, candidateTag: string): boolean => {
    const current = parseSemver(currentVersion);
    const candidate = parseSemver(candidateTag);
    if (current === null || candidate === null) {
        return false;
    }
    if (candidate.prerelease !== null) {
        return false;
    }
    if (candidate.major !== current.major) {
        return candidate.major > current.major;
    }
    if (candidate.minor !== current.minor) {
        return candidate.minor > current.minor;
    }
    if (candidate.patch !== current.patch) {
        return candidate.patch > current.patch;
    }
    return current.prerelease !== null;
};

const truncatePlainText = (text: string, maxChars: number): string =>
    text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;

const cleanMarkdownLine = (rawLine: string): string => {
    let line = rawLine.trim();
    line = line.replace(/^#{1,6}\s+/u, '');
    line = line.replace(/^>\s*/u, '');
    line = line.replace(/^(?:[-*+]|\d+\.)\s+/u, '');
    line = line.replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, '$1');
    line = line.replaceAll('`', '');
    line = line.replaceAll('**', '');
    line = line.replaceAll('__', '');
    return line.replaceAll(/\s+/gu, ' ').trim();
};

export const summarizeReleaseNotes = (
    body: unknown
): { readonly summaryLines: readonly string[]; readonly projectFormatNotice?: string } => {
    if (typeof body !== 'string') {
        return { summaryLines: [] };
    }
    const summaryLines: string[] = [];
    let projectFormatNotice: string | undefined;

    for (const rawLine of body.split(/\r?\n/u)) {
        const cleaned = cleanMarkdownLine(rawLine);
        if (cleaned.length === 0 || GENERIC_HEADING_PATTERN.test(cleaned)) {
            continue;
        }
        if (summaryLines.length < MAX_SUMMARY_LINES) {
            summaryLines.push(truncatePlainText(cleaned, MAX_SUMMARY_LINE_CHARS));
        }
        if (projectFormatNotice === undefined && FORMAT_NOTICE_PATTERN.test(cleaned)) {
            projectFormatNotice = truncatePlainText(cleaned, MAX_FORMAT_NOTICE_CHARS);
        }
        if (summaryLines.length >= MAX_SUMMARY_LINES && projectFormatNotice !== undefined) {
            break;
        }
    }

    if (projectFormatNotice !== undefined) {
        return { summaryLines, projectFormatNotice };
    }
    return { summaryLines };
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const isValidLastCheckedAt = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;

export const createUpdateCheckStateFile = (
    userDataDir: string
): {
    readonly readLastCheckedAt: () => Promise<number | null>;
    readonly writeLastCheckedAt: (timestampMs: number) => Promise<void>;
} => {
    const filePath = join(userDataDir, 'update-check.json');
    return {
        readLastCheckedAt: async () => {
            try {
                const raw = await readFile(filePath, 'utf8');
                const parsed: unknown = JSON.parse(raw);
                if (!isPlainRecord(parsed)) {
                    return null;
                }
                const timestamp = parsed.lastCheckedAt;
                return isValidLastCheckedAt(timestamp) ? timestamp : null;
            } catch {
                return null;
            }
        },
        writeLastCheckedAt: async (timestampMs: number) => {
            if (!isValidLastCheckedAt(timestampMs)) {
                return;
            }
            try {
                await writeFile(filePath, JSON.stringify({ lastCheckedAt: timestampMs }), 'utf8');
            } catch {
                // Storage persistence is best-effort; an unwritable path must not block update checks.
            }
        },
    };
};

export const createAppUpdateChecker = ({
    getCurrentVersion,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    readLastCheckedAt,
    writeLastCheckedAt,
    timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
}: AppUpdateCheckerDeps): {
    readonly check: (options?: AppUpdateCheckOptions) => Promise<AppUpdateCheckResult>;
} => {
    let memoryLastCheckedAt: number | null = null;

    const resolveLastCheckedAt = async (): Promise<number | null> => {
        if (readLastCheckedAt === undefined) {
            return memoryLastCheckedAt;
        }
        let persisted: number | null = null;
        try {
            const raw = await readLastCheckedAt();
            persisted = isValidLastCheckedAt(raw) ? raw : null;
        } catch {
            persisted = null;
        }
        if (memoryLastCheckedAt === null) {
            return persisted;
        }
        if (persisted === null) {
            return memoryLastCheckedAt;
        }
        return Math.max(memoryLastCheckedAt, persisted);
    };

    const recordLastCheckedAt = async (timestampMs: number): Promise<void> => {
        memoryLastCheckedAt = timestampMs;
        if (writeLastCheckedAt !== undefined) {
            try {
                await writeLastCheckedAt(timestampMs);
            } catch {
                // Ignore storage write errors so the check result is still returned.
            }
        }
    };

    return {
        check: async (options = {}): Promise<AppUpdateCheckResult> => {
            const manual = options.manual === true;
            const currentVersion = getCurrentVersion();
            if (parseSemver(currentVersion) === null) {
                return { status: 'up-to-date', currentVersion };
            }

            if (!manual) {
                const lastCheckedAt = await resolveLastCheckedAt();
                const currentNow = now();
                if (
                    lastCheckedAt !== null &&
                    currentNow >= lastCheckedAt &&
                    currentNow - lastCheckedAt < UPDATE_CHECK_MIN_INTERVAL_MS
                ) {
                    return { status: 'throttled' };
                }
            }

            const controller = new AbortController();
            const timer = setTimeout(() => {
                controller.abort();
            }, timeoutMs);

            try {
                const response = await fetchImpl(GITHUB_RELEASES_API_URL, {
                    method: 'GET',
                    headers: {
                        Accept: 'application/vnd.github+json',
                        'User-Agent': 'Sourdaw',
                    },
                    signal: controller.signal,
                });

                if (response.status === 200 || response.status === 403 || response.status === 429) {
                    await recordLastCheckedAt(now());
                }

                if (!response.ok || response.status !== 200) {
                    return { status: 'unavailable' };
                }

                const payload: unknown = await response.json();
                if (!isPlainRecord(payload)) {
                    return { status: 'unavailable' };
                }

                if (payload.draft === true || payload.prerelease === true || typeof payload.tag_name !== 'string') {
                    return { status: 'up-to-date', currentVersion };
                }

                if (!isOfficialReleaseUrl(payload.html_url)) {
                    return { status: 'unavailable' };
                }

                if (!isStrictlyNewerStableRelease(currentVersion, payload.tag_name)) {
                    return { status: 'up-to-date', currentVersion };
                }

                const { summaryLines, projectFormatNotice } = summarizeReleaseNotes(payload.body);
                const rawPublishedAt = payload.published_at;
                const publishedAt =
                    typeof rawPublishedAt === 'string' &&
                    rawPublishedAt.trim().length > 0 &&
                    !Number.isNaN(Date.parse(rawPublishedAt))
                        ? rawPublishedAt.trim()
                        : undefined;
                const latestVersion = payload.tag_name.trim().replace(/^v/u, '');

                return {
                    status: 'update-available',
                    currentVersion,
                    latestVersion,
                    releaseUrl: payload.html_url,
                    summaryLines,
                    ...(projectFormatNotice !== undefined ? { projectFormatNotice } : {}),
                    ...(publishedAt !== undefined ? { publishedAt } : {}),
                };
            } catch {
                return { status: 'unavailable' };
            } finally {
                clearTimeout(timer);
            }
        },
    };
};

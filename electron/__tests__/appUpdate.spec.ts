import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    GITHUB_RELEASES_API_URL,
    MAX_UPDATE_RESPONSE_BYTES,
    OFFICIAL_RELEASES_URL_PREFIX,
    UPDATE_CHECK_MIN_INTERVAL_MS,
    createAppUpdateChecker,
    createUpdateCheckStateFile,
    isOfficialReleaseUrl,
    isStrictlyNewerStableRelease,
    parseSemver,
    summarizeReleaseNotes,
    type UpdateFetch,
} from '../appUpdate.js';

const VALID_RELEASE_URL = `${OFFICIAL_RELEASES_URL_PREFIX}tag/v0.2.0`;

const releasePayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    tag_name: 'v0.2.0',
    html_url: VALID_RELEASE_URL,
    draft: false,
    prerelease: false,
    published_at: '2027-01-01T12:00:00Z',
    body: "## What's Changed\n- Better sample stretching\n- Lower idle CPU usage\n- Fixed MIDI export timing\n- Extra fourth bullet",
    ...overrides,
});

const jsonResponse = (payload: unknown, status = 200): ReturnType<UpdateFetch> =>
    Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
    });

describe('parseSemver and isStrictlyNewerStableRelease', () => {
    it('parses valid semver strings with optional v prefix, prerelease, and build metadata', () => {
        expect(parseSemver('0.1.0')).toEqual({ major: 0, minor: 1, patch: 0, prerelease: null });
        expect(parseSemver('v1.2.3-alpha.1+build.4')).toEqual({
            major: 1,
            minor: 2,
            patch: 3,
            prerelease: 'alpha.1',
        });
        expect(parseSemver('01.0.0')).toBeNull();
        expect(parseSemver('dev')).toBeNull();
    });

    it('offers strictly newer stable releases and rejects equal, older, prerelease, and unknown builds', () => {
        expect(isStrictlyNewerStableRelease('0.1.0', 'v0.2.0')).toBe(true);
        expect(isStrictlyNewerStableRelease('0.1.0', '0.1.1')).toBe(true);
        expect(isStrictlyNewerStableRelease('0.1.0', 'v1.0.0')).toBe(true);
        expect(isStrictlyNewerStableRelease('0.2.0-alpha.1', 'v0.2.0')).toBe(true);

        expect(isStrictlyNewerStableRelease('0.2.0', 'v0.2.0')).toBe(false);
        expect(isStrictlyNewerStableRelease('0.2.0', 'v0.1.9')).toBe(false);
        expect(isStrictlyNewerStableRelease('0.1.0', 'v0.2.0-beta.1')).toBe(false);
        expect(isStrictlyNewerStableRelease('0.2.0-alpha.1', 'v0.1.0')).toBe(false);
        expect(isStrictlyNewerStableRelease('unknown', 'v0.2.0')).toBe(false);
        expect(isStrictlyNewerStableRelease('0.1.0', 'latest')).toBe(false);
    });
});

describe('isOfficialReleaseUrl', () => {
    it('accepts official HTTPS release URLs under the Sourdaw repository', () => {
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0')).toBe(true);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/latest')).toBe(true);
    });

    it('rejects non-https, foreign hosts, foreign repos, credentials, ports, and empty release tails', () => {
        expect(isOfficialReleaseUrl('http://github.com/jcosta33/sourdaw/releases/tag/v0.2.0')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/other/sourdaw/releases/tag/v0.2.0')).toBe(false);
        expect(isOfficialReleaseUrl('https://evil.example/jcosta33/sourdaw/releases/tag/v0.2.0')).toBe(false);
        expect(isOfficialReleaseUrl('https://user:pass@github.com/jcosta33/sourdaw/releases/tag/v0.2.0')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com:444/jcosta33/sourdaw/releases/tag/v0.2.0')).toBe(false);
        expect(isOfficialReleaseUrl('javascript:alert(1)')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/../issues')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/%2e%2e%2fissues')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0\n')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/tag\\v0.2.0')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0?foo=bar')).toBe(false);
        expect(isOfficialReleaseUrl('https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0#section')).toBe(false);
        expect(isOfficialReleaseUrl(null)).toBe(false);
    });
});

describe('summarizeReleaseNotes', () => {
    it('strips markdown noise, bounds to 3 concise lines, and extracts project format notices', () => {
        const result = summarizeReleaseNotes(
            [
                "# What's Changed",
                '- Faster [waveform rendering](https://github.com/jcosta33/sourdaw/pull/10)',
                '- Improved `clap` plugin scanning',
                '- Fixed loop seam fade',
                '- Note: Project format migration updates schema version 4 files on save.',
                '**Full Changelog**: https://github.com/jcosta33/sourdaw/compare/v0.1.0...v0.2.0',
            ].join('\n')
        );

        expect(result.summaryLines).toEqual([
            'Faster waveform rendering',
            'Improved clap plugin scanning',
            'Fixed loop seam fade',
        ]);
        expect(result.projectFormatNotice).toBe(
            'Note: Project format migration updates schema version 4 files on save.'
        );
    });

    it('returns empty summary for non-string release notes', () => {
        expect(summarizeReleaseNotes(undefined)).toEqual({ summaryLines: [] });
        expect(summarizeReleaseNotes(null)).toEqual({ summaryLines: [] });
    });
});

describe('createAppUpdateChecker', () => {
    it('sends a read-only telemetry-free GET request and returns update-available for newer stable releases', async () => {
        const fetchImpl = vi.fn<UpdateFetch>(() => jsonResponse(releasePayload()));
        const writeLastCheckedAt = vi.fn(async () => undefined);
        const checker = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl,
            now: () => 1_700_000_000_000,
            writeLastCheckedAt,
        });

        const result = await checker.check({ manual: false });

        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0]!;
        expect(url).toBe(GITHUB_RELEASES_API_URL);
        expect(init?.method).toBe('GET');
        expect(init?.credentials).toBe('omit');
        expect(init?.redirect).toBe('error');
        expect(init?.headers).toEqual({
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Sourdaw',
        });
        expect(writeLastCheckedAt).toHaveBeenCalledWith(1_700_000_000_000);
        expect(result).toEqual({
            status: 'update-available',
            currentVersion: '0.1.0',
            latestVersion: '0.2.0',
            releaseUrl: VALID_RELEASE_URL,
            summaryLines: ['Better sample stretching', 'Lower idle CPU usage', 'Fixed MIDI export timing'],
            publishedAt: '2027-01-01T12:00:00Z',
        });
    });

    it('throttles automatic checks within 24 hours, checks again after 24 hours, and lets manual checks bypass throttle', async () => {
        let currentTime = 1_700_000_000_000;
        let persistedTimestamp: number | null = null;
        const fetchImpl = vi.fn<UpdateFetch>(() => jsonResponse(releasePayload({ tag_name: 'v0.1.0' })));
        const checker = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl,
            now: () => currentTime,
            readLastCheckedAt: async () => persistedTimestamp,
            writeLastCheckedAt: async (timestampMs) => {
                persistedTimestamp = timestampMs;
            },
        });

        await expect(checker.check({ manual: false })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        currentTime += UPDATE_CHECK_MIN_INTERVAL_MS - 1_000;
        await expect(checker.check({ manual: false })).resolves.toEqual({ status: 'throttled' });
        expect(fetchImpl).toHaveBeenCalledTimes(1);

        await expect(checker.check({ manual: true })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        expect(fetchImpl).toHaveBeenCalledTimes(2);

        currentTime += UPDATE_CHECK_MIN_INTERVAL_MS;
        await expect(checker.check({ manual: false })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('ignores prerelease, draft, and non-semver current builds without offering updates', async () => {
        const fetchImpl = vi
            .fn<UpdateFetch>()
            .mockImplementationOnce(() => jsonResponse(releasePayload({ prerelease: true })))
            .mockImplementationOnce(() => jsonResponse(releasePayload({ draft: true })));
        const checker = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl,
        });

        await expect(checker.check({ manual: true })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        await expect(checker.check({ manual: true })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });

        const unknownVersionChecker = createAppUpdateChecker({
            getCurrentVersion: () => 'unknown',
            fetchImpl,
        });
        await expect(unknownVersionChecker.check({ manual: true })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: 'unknown',
        });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('rejects non-boolean draft/prerelease flags and oversized responses, and deduplicates concurrent checks', async () => {
        const malformedDraft = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: () => jsonResponse(releasePayload({ draft: 'false' })),
        });
        await expect(malformedDraft.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const malformedPrerelease = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: () => jsonResponse(releasePayload({ prerelease: 'false' })),
        });
        await expect(malformedPrerelease.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const oversizedStream = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(
                            new TextEncoder().encode(
                                JSON.stringify(releasePayload({ body: 'x'.repeat(MAX_UPDATE_RESPONSE_BYTES + 1) }))
                            )
                        );
                        controller.close();
                    },
                }),
            }),
        });
        await expect(oversizedStream.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const oversizedBody = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                text: async () => JSON.stringify(releasePayload({ body: 'x'.repeat(MAX_UPDATE_RESPONSE_BYTES + 1) })),
            }),
        });
        await expect(oversizedBody.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const oversizedHeader = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': String(MAX_UPDATE_RESPONSE_BYTES + 1) }),
                json: async () => releasePayload(),
            }),
        });
        await expect(oversizedHeader.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        let resolveFetch!: (value: Awaited<ReturnType<UpdateFetch>>) => void;
        const concurrentFetch = vi.fn<UpdateFetch>(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );
        const checker = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: concurrentFetch,
        });
        const first = checker.check({ manual: false });
        const second = checker.check({ manual: false });
        expect(second).toBe(first);
        await vi.waitFor(() => {
            expect(concurrentFetch).toHaveBeenCalledTimes(1);
        });
        resolveFetch(await jsonResponse(releasePayload({ tag_name: 'v0.1.0' })));
        await expect(first).resolves.toEqual({ status: 'up-to-date', currentVersion: '0.1.0' });
    });

    it('throttles automatic checks for 24h even after network failures', async () => {
        let currentTime = 1_700_000_000_000;
        const fetchImpl = vi.fn<UpdateFetch>(() => Promise.reject(new Error('offline')));
        const writeLastCheckedAt = vi.fn(async () => undefined);
        const checker = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl,
            now: () => currentTime,
            writeLastCheckedAt,
        });

        await expect(checker.check({ manual: false })).resolves.toEqual({ status: 'unavailable' });
        expect(writeLastCheckedAt).toHaveBeenCalledWith(currentTime);

        currentTime += 60_000;
        await expect(checker.check({ manual: false })).resolves.toEqual({ status: 'throttled' });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('fails silently as unavailable on HTTP errors, rate limits, network errors, invalid JSON, untrusted URLs, and timeouts', async () => {
        let currentTime = 1_000_000;
        const writeLastCheckedAt = vi.fn(async () => undefined);

        const rateLimited = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: () => jsonResponse({}, 429),
            now: () => currentTime,
            writeLastCheckedAt,
        });
        await expect(rateLimited.check({ manual: false })).resolves.toEqual({ status: 'unavailable' });
        expect(writeLastCheckedAt).toHaveBeenCalledWith(currentTime);
        currentTime += 1000;
        await expect(rateLimited.check({ manual: false })).resolves.toEqual({ status: 'throttled' });

        const networkError = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: () => Promise.reject(new Error('offline')),
        });
        await expect(networkError.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const badUrl = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: () => jsonResponse(releasePayload({ html_url: 'https://evil.example/release' })),
        });
        await expect(badUrl.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const invalidJson = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => {
                    throw new SyntaxError('Unexpected token');
                },
            }),
        });
        await expect(invalidJson.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });

        const timedOut = createAppUpdateChecker({
            getCurrentVersion: () => '0.1.0',
            timeoutMs: 5,
            fetchImpl: (_url, init) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        reject(new DOMException('Aborted', 'AbortError'));
                    });
                }),
        });
        await expect(timedOut.check({ manual: true })).resolves.toEqual({ status: 'unavailable' });
    });
});

describe('createUpdateCheckStateFile', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('reads and writes the lastCheckedAt timestamp and returns null for missing or corrupt files', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sourdaw-update-check-'));
        tempDirs.push(dir);
        const stateFile = createUpdateCheckStateFile(dir);

        await expect(stateFile.readLastCheckedAt()).resolves.toBeNull();

        await stateFile.writeLastCheckedAt(1_700_000_000_123);
        await expect(stateFile.readLastCheckedAt()).resolves.toBe(1_700_000_000_123);

        writeFileSync(join(dir, 'update-check.json'), '{not json', 'utf8');
        await expect(stateFile.readLastCheckedAt()).resolves.toBeNull();
    });
});

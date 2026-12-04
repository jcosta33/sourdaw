import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { describe, expect, it } from 'vitest';

import {
    captureProcessGroupOfPid,
    captureProcessGroupSnapshot,
    parseProcessGroupSnapshot,
    parseProcessListing,
} from '../processSnapshot';

it.skipIf(process.platform === 'win32')('captures a detached process group without command arguments', async () => {
    const child = spawn(
        process.execPath,
        ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)", 'private-snapshot-argument'],
        {
            detached: true,
            stdio: ['ignore', 'pipe', 'ignore'],
        }
    );
    const closed = once(child, 'close');
    try {
        await once(child.stdout, 'data');
        if (child.pid === undefined) {
            throw new Error('Child did not start');
        }
        const snapshot = captureProcessGroupSnapshot(child.pid);
        expect(snapshot).toMatchObject({
            status: 'available',
            truncated: false,
            rows: [
                expect.objectContaining({
                    pid: child.pid,
                    processGroupId: child.pid,
                    parentPid: process.pid,
                    uid: expect.any(Number),
                    state: expect.any(String),
                    start: expect.any(String),
                }),
            ],
        });
        expect(JSON.stringify(snapshot)).not.toContain('private-snapshot-argument');
    } finally {
        child.kill('SIGKILL');
        await closed;
    }
});

it('reports invalid group identity unavailable', () => {
    expect(captureProcessGroupSnapshot(0)).toEqual({ status: 'unavailable' });
});

it('fails closed on malformed census and reports a bounded group explicitly', () => {
    expect(parseProcessGroupSnapshot('123 1 123 501 malformed', 123)).toEqual({ status: 'unavailable' });
    expect(parseProcessGroupSnapshot('', 123)).toEqual({ status: 'unavailable' });
    const rows = Array.from({ length: 33 }, (_, index) => `${index + 123} 1 123 501 S Thu Nov 12 13:54:37 2026`).join(
        '\n'
    );
    const snapshot = parseProcessGroupSnapshot(rows, 123);
    expect(snapshot.status).toBe('available');
    if (snapshot.status !== 'available') {
        throw new Error('Expected snapshot');
    }
    expect(snapshot.rows).toHaveLength(32);
    expect(snapshot.truncated).toBe(true);
});

it('keeps the rest of the table when an exiting process prints a "?" state', () => {
    const census = [
        '123 1 123 501 S    Fri Dec  4 04:42:44 2026',
        '26553 123 123 501 ?E   Fri Dec  4 04:42:45 2026    ',
        '27275 123 123 501 ?    Fri Dec  4 04:42:46 2026    ',
        '300 1 999 501 S    Fri Dec  4 04:42:44 2026',
    ].join('\n');
    const snapshot = parseProcessGroupSnapshot(census, 123);
    if (snapshot.status !== 'available') {
        throw new Error('Expected snapshot');
    }
    expect(snapshot.rows.map((row) => [row.pid, row.state])).toEqual([
        [123, 'S'],
        [26553, '?E'],
        [27275, '?'],
    ]);
});

it.each([
    ['a state outside the accepted characters', '123 1 123 501 !  Fri Dec  4 04:42:44 2026'],
    ['a line missing its start time', '123 1 123 501 S'],
])('still reports the census unavailable for %s', (_name, line) => {
    const census = ['124 1 123 501 S    Fri Dec  4 04:42:44 2026', line].join('\n');
    expect(parseProcessGroupSnapshot(census, 123)).toEqual({ status: 'unavailable' });
});

it.skipIf(process.platform === 'win32')('finds the caller in its own group without command arguments', () => {
    const snapshot = captureProcessGroupOfPid(process.pid);
    expect(snapshot.status).toBe('available');
    if (snapshot.status !== 'available') {
        throw new Error('Expected snapshot');
    }
    expect(snapshot.rows[0]).toMatchObject({ pid: process.pid, parentPid: process.ppid });
});

it('reports an absent process unavailable', () => {
    expect(captureProcessGroupOfPid(2147483647)).toEqual({ status: 'unavailable' });
});

describe('parseProcessListing', () => {
    const row = '  42     1 Fri Dec  4 09:25:06 2026    00:05 node';

    it('counts one unparseable line as skipped and keeps the parsed row', () => {
        const listing = parseProcessListing(`${row}\nnot a process row\n`);

        expect(listing?.skipped).toBe(1);
        expect(listing?.rows).toEqual([
            {
                pid: 42,
                parentPid: 1,
                startedAt: 'Fri Dec  4 09:25:06 2026',
                elapsed: '00:05',
                command: 'node',
            },
        ]);
    });

    it('reports no skipped lines for a clean table with a trailing newline', () => {
        expect(parseProcessListing(`${row}\n${row}\n`)?.skipped).toBe(0);
    });
});

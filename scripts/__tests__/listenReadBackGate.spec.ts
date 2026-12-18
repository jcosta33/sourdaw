import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { holdOnBlackHole, restoreOutput, settleOutput } from '../listening/runner/deviceSession.ts';
import { clearAfterRestore, readPendingRestore, writePendingRestore } from '../listening/runner/pendingRestore.ts';

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const PENDING = {
    runnerPid: process.pid,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'read-back',
    runDir: '/runs/read-back',
    restoreTo: 'Built-in Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: null,
};
const CONFIRMED = { root: 1, members: [1], survivors: [], confirmed: true, error: null };

describe('a switch only counts when it reads back (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-read-back-'));
    });

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    it('restoreOutput fails, logs the failure and names listen:restore when the read-back differs', () => {
        const lines: string[] = [];

        const result = restoreOutput(SNAPSHOT, { log: (line) => lines.push(line), set: () => 'BlackHole 2ch' });

        expect(result).toEqual({ ok: false, readBack: 'BlackHole 2ch', error: null });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('DEFAULT OUTPUT RESTORE FAILED');
        expect(lines[0]).toContain('read back "BlackHole 2ch"');
        expect(lines[0]).toContain('pnpm listen:restore');
    });

    it('restoreOutput succeeds only when the read-back equals the snapshot', () => {
        const lines: string[] = [];

        const result = restoreOutput(SNAPSHOT, { log: (line) => lines.push(line), set: (name) => name });

        expect(result).toEqual({ ok: true, readBack: 'Built-in Speakers', error: null });
        expect(lines).toEqual(['Default output restored to "Built-in Speakers".']);
    });

    it('restoreOutput fails when the switch throws', () => {
        const result = restoreOutput(SNAPSHOT, {
            log: () => undefined,
            set: () => {
                throw new Error('device gone');
            },
        });

        expect(result).toMatchObject({ ok: false, readBack: null, error: 'device gone' });
    });

    it('holdOnBlackHole fails when the read-back is not BlackHole', () => {
        expect(holdOnBlackHole({ set: () => 'Built-in Speakers' })).toEqual({
            ok: false,
            readBack: 'Built-in Speakers',
            error: null,
        });
    });

    it('holdOnBlackHole succeeds only when the read-back is BlackHole', () => {
        expect(holdOnBlackHole({ set: (name) => name })).toEqual({
            ok: true,
            readBack: 'BlackHole 2ch',
            error: null,
        });
    });

    it('keeps the pending record after a restore that did not read back', () => {
        const path = join(state.directory, 'restore.json');
        writePendingRestore(path, PENDING);
        const restore = restoreOutput(SNAPSHOT, { log: () => undefined, set: () => 'BlackHole 2ch' });
        const settled = settleOutput(
            SNAPSHOT,
            CONFIRMED,
            () => restore,
            holdOnBlackHole,
            () => undefined
        );

        const failure = clearAfterRestore(path, settled, () => undefined);

        expect(settled).toMatchObject({ held: false, restore: { ok: false } });
        expect(failure).toBeNull();
        expect(readPendingRestore(path).kind).toBe('pending');
    });

    it('keeps the pending record after a hold, and a hold that did not read back is not ok', () => {
        const path = join(state.directory, 'restore.json');
        writePendingRestore(path, PENDING);
        const unconfirmed = { ...CONFIRMED, survivors: [2], confirmed: false };
        const held = holdOnBlackHole({ set: () => 'Built-in Speakers' });
        const settled = settleOutput(
            SNAPSHOT,
            unconfirmed,
            restoreOutput,
            () => held,
            () => undefined
        );

        clearAfterRestore(path, settled, () => undefined);

        expect(settled).toMatchObject({ held: true, restore: { ok: false } });
        expect(readPendingRestore(path).kind).toBe('pending');
    });

    it('clears the pending record after a restore that read back', () => {
        const path = join(state.directory, 'restore.json');
        writePendingRestore(path, PENDING);
        const restore = restoreOutput(SNAPSHOT, { log: () => undefined, set: (name) => name });
        const settled = settleOutput(
            SNAPSHOT,
            CONFIRMED,
            () => restore,
            holdOnBlackHole,
            () => undefined
        );

        clearAfterRestore(path, settled, () => undefined);

        expect(readPendingRestore(path)).toEqual({ kind: 'none' });
    });
});

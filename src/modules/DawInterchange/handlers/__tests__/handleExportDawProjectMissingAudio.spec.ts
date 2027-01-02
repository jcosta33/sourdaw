/**
 * A DAWproject export that could not bundle some of the project's audio must
 * say so (audit M-263).
 *
 * Clips whose buffer is not in the AudioEngine cache are skipped by
 * `exportDawProject` and serialize as a bare `<Clip/>` with no `<Audio>` child.
 * The destination DAW then shows the clip playing silence, and the export
 * reported unqualified success. The `.sourdaw` export path already warns for
 * exactly this ("N audio files could not be bundled with the export"); this is
 * the same warning on the interchange path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    exportDawProject: vi.fn(),
    notifyUser: vi.fn(),
    logError: vi.fn(),
}));

vi.mock('../../useCases/exportDawProject', () => ({ exportDawProject: mocks.exportDawProject }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: mocks.logError, warn: vi.fn() } }));

import { handleExportDawProject } from '../handleExportDawProject';

function notificationsOfSeverity(severity: string): string[] {
    return mocks.notifyUser.mock.calls.filter((call) => call[1] === severity).map((call) => String(call[0]));
}

describe('handleExportDawProject — unbundled audio (audit M-263)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('URL', { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('warns the user, naming how many audio files were left out', async () => {
        mocks.exportDawProject.mockResolvedValue({
            bytes: new Uint8Array([1, 2, 3]),
            fileName: 'Song.dawproject',
            missingAudioCount: 2,
            omittedFeatures: [],
        });

        await handleExportDawProject.execute({ type: 'exportDawProject' });

        const warnings = notificationsOfSeverity('warning');
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('2');
        // The export still happened and still says so.
        expect(notificationsOfSeverity('success')).toEqual(['Exported Song.dawproject']);
    });

    it('says nothing extra when every buffer was bundled', async () => {
        mocks.exportDawProject.mockResolvedValue({
            bytes: new Uint8Array([1, 2, 3]),
            fileName: 'Song.dawproject',
            missingAudioCount: 0,
            omittedFeatures: [],
        });

        await handleExportDawProject.execute({ type: 'exportDawProject' });

        // Pin the negative: the warning must be conditional, not unconditional.
        expect(notificationsOfSeverity('warning')).toEqual([]);
        expect(notificationsOfSeverity('success')).toEqual(['Exported Song.dawproject']);
    });

    it('does not warn about missing audio when the browser save is cancelled', async () => {
        mocks.exportDawProject.mockResolvedValue({
            bytes: new Uint8Array([1, 2, 3]),
            fileName: 'Song.dawproject',
            missingAudioCount: 2,
            omittedFeatures: ['automation', 'sends'],
        });
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError')));

        await handleExportDawProject.execute({ type: 'exportDawProject' });

        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.logError).not.toHaveBeenCalled();
    });

    it('warns the user with omitted feature names when omittedFeatures is non-empty', async () => {
        mocks.exportDawProject.mockResolvedValue({
            bytes: new Uint8Array([1, 2, 3]),
            fileName: 'Song.dawproject',
            missingAudioCount: 0,
            omittedFeatures: ['automation', 'sends', 'clip fades'],
        });

        await handleExportDawProject.execute({ type: 'exportDawProject' });

        expect(notificationsOfSeverity('warning')).toEqual([
            'Not included in DAWproject export: automation, sends, clip fades.',
        ]);
        expect(notificationsOfSeverity('success')).toEqual(['Exported Song.dawproject']);
    });
});

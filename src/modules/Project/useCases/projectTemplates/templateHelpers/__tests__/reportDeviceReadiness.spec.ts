import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    commitProjectAuthority,
    committedProject,
} from '../../../projectPersistence/helpers/committedProjectAuthority';
import { runProjectLoadTransaction } from '../../../projectPersistence/helpers/runProjectLoadTransaction';
import { reportDeviceReadiness } from '../reportDeviceReadiness';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
    warn: vi.fn(),
    getAllTracks: vi.fn(),
    getPluginById: vi.fn(),
    leaveCollaborationSession: vi.fn(),
    whenProjectIdentityTransitionDependenciesConfigured: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: mocks.getAllTracks,
    getPluginById: mocks.getPluginById,
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({ cancelPendingAudioBufferImport: vi.fn() }));
vi.mock('../../../projectPersistence/readProjectIdentityTransitionDependencies', () => ({
    readProjectIdentityTransitionDependencies: () => ({ leaveCollaborationSession: mocks.leaveCollaborationSession }),
}));
vi.mock('../../../projectPersistence/whenProjectIdentityTransitionDependenciesConfigured', () => ({
    whenProjectIdentityTransitionDependenciesConfigured: mocks.whenProjectIdentityTransitionDependenciesConfigured,
}));

const cohortFailing = (...deviceIds: string[]) => ({
    status: 'failed' as const,
    devices: deviceIds.map((deviceId) => ({ deviceId, status: 'failed' as const, stage: 'content' as const })),
});

const failedCohort = cohortFailing('levain-1');

const device = (id: string, name: string, type: string) => ({ id, name, type });

const tracks = [
    { name: 'Strings', devices: [device('levain-1', 'Levain', 'levain')] },
    { name: 'Toaster Kick', devices: [device('dev-kick', 'Toaster Kick', 'toaster')] },
    {
        name: 'Bass',
        devices: [device('dev-eq', 'builtin-eq', 'builtin-eq'), device('dev-glue', 'Glue', 'builtin-compressor')],
    },
];

const typeNames = new Map([
    ['levain', { name: 'Levain' }],
    ['toaster', { name: 'Toaster' }],
    ['builtin-eq', { name: 'EQ' }],
    ['builtin-compressor', { name: 'Compressor' }],
]);

const RETRY = 'The project is open; reload it to retry the unavailable instruments or devices.';

/** Open a template project: activate its transition and replace the document's authority. */
async function commitTemplateProject(): Promise<number> {
    const template = runProjectLoadTransaction();
    await expect(template.prepare()).resolves.toBe(true);
    expect(template.activate()).toBe(true);
    commitProjectAuthority();
    return committedProject.generation;
}

/** A replacement that has activated but has not reached its authority switch yet. */
async function activateReplacement(): Promise<void> {
    const replacement = runProjectLoadTransaction();
    await expect(replacement.prepare()).resolves.toBe(true);
    expect(replacement.activate()).toBe(true);
}

describe('reportDeviceReadiness', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getAllTracks.mockReturnValue(tracks);
        mocks.getPluginById.mockImplementation((type: string) => typeNames.get(type));
    });

    it.each([
        { failed: ['levain-1'], named: 'Levain on “Strings”' },
        { failed: ['dev-kick'], named: 'Toaster on “Toaster Kick”' },
        { failed: ['dev-gone'], named: '1 device' },
        { failed: ['dev-gone', 'dev-lost'], named: '2 devices' },
        { failed: ['levain-1', 'dev-gone'], named: '2 devices: Levain on “Strings” and 1 more' },
        { failed: ['dev-eq', 'dev-glue'], named: '2 devices: EQ on “Bass” and Glue on “Bass”' },
        {
            failed: ['dev-kick', 'dev-gone', 'levain-1', 'dev-eq', 'dev-glue'],
            named: '5 devices: Toaster on “Toaster Kick”, Levain on “Strings”, EQ on “Bass” and 2 more',
        },
    ])('names the failed devices as $named', async ({ failed, named }) => {
        const committedGeneration = await commitTemplateProject();

        reportDeviceReadiness(cohortFailing(...failed), committedGeneration);

        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(`Could not load ${named}. ${RETRY}`, 'warning');
    });

    it('keeps the ids of the failed devices in the log', async () => {
        const committedGeneration = await commitTemplateProject();

        reportDeviceReadiness(failedCohort, committedGeneration);

        expect(mocks.warn).toHaveBeenCalledWith(expect.any(String), failedCohort.devices);
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('levain-1'), 'warning');
    });

    it('warns for a failed cohort after a replacement prepared and aborted', async () => {
        const committedGeneration = await commitTemplateProject();

        const replacement = runProjectLoadTransaction();
        await expect(replacement.prepare()).resolves.toBe(true);
        // The replacement never activates: the template stays the open project.
        expect(replacement.canActivate()).toBe(true);
        expect(committedProject.generation).toBe(committedGeneration);

        reportDeviceReadiness(failedCohort, committedGeneration);

        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Levain on “Strings”'), 'warning');
    });

    it('warns for a failed cohort after an activated replacement aborted before its switch', async () => {
        const committedGeneration = await commitTemplateProject();

        await activateReplacement();
        // Activation alone does not replace the document: this replacement
        // aborts before its authority switch, so the template is still open.
        expect(committedProject.generation).toBe(committedGeneration);

        reportDeviceReadiness(failedCohort, committedGeneration);

        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Levain on “Strings”'), 'warning');
    });

    it('suppresses a failed cohort once a replacement replaced the document', async () => {
        const committedGeneration = await commitTemplateProject();

        await activateReplacement();
        // This case models the switch at the report's own boundary.
        commitProjectAuthority();

        expect(committedProject.generation).not.toBe(committedGeneration);

        reportDeviceReadiness(failedCohort, committedGeneration);

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});

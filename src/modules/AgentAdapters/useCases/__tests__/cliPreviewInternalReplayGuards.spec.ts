import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    commandBatchPreflightPort,
    commandBatchPreviewPort,
    commandProjectRevisionPort,
    compileVersionedCommandBatchEnvelope,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCommandPreviewWorkspace,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { MAX_TRACK_NOTES_LENGTH } from '#/utils/trackNotesLimits';

import { EXTERNAL_CLIENT_CONTRACT_SCHEMA_VERSION } from '../../models/ExternalClientContract';
import { resetExternalClientSession } from '../../stores/externalClientSessionStore';
import { externalClientManifestPort } from '../externalClientManifestPort';
import { issueExternalClientGrant } from '../issueExternalClientGrant';
import { runCliClientRequest } from '../runCliClientRequest';
import { setExternalClientActiveProject } from '../setExternalClientActiveProject';

const PROJECT_ID = 'project-cli-preview';
const CLIENT_ID = 'client-cli-preview';
const FIXTURE_CONTRACTS = [
    { id: 'command', owner: 'Command', schemaVersion: 3, operations: [] },
    { id: 'query', owner: 'Project', schemaVersion: 4, operations: [] },
    { id: 'discovery', owner: 'Project', schemaVersion: 5, operations: [] },
    { id: 'receipt', owner: 'Command', schemaVersion: 6, operations: [] },
] as const;

let grantToken = '';

function compilePreviewBatch(action: AppAction, key: string): string {
    const baseRevision = captureProjectRevision();
    commandProjectRevisionPort.setProvider(() => baseRevision);
    commandBatchPreflightPort.setProvider(({ targetIds }) => ({
        audioGraphValid: true,
        availableAssetHashes: [],
        availableAudioBufferIds: [],
        lockedRanges: [],
        projectId: PROJECT_ID,
        projectInvariantsValid: true,
        targetFingerprints: Object.fromEntries(targetIds.map((targetId) => [targetId, `present:${targetId}`])),
    }));
    const command = migrateLegacyAppActionToVersionedCommandEnvelope({
        action,
        normalizedProjectRevision: baseRevision,
    });
    return compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: `batch-${key}`,
        commands: [serializeVersionedCommandEnvelope(command)],
        intent: `Preview ${action.type}`,
        mode: 'preview',
        projectId: PROJECT_ID,
        runId: `run-${key}`,
    }).serialized;
}

function compileTamperedPreviewBatch(control: AppAction, guarded: AppAction, key: string): string {
    const baseRevision = captureProjectRevision();
    const compiled = compilePreviewBatch(control, key);
    const parsed = JSON.parse(compiled) as { commands: Array<{ commandId: string }> };
    const replacement = JSON.parse(
        serializeVersionedCommandEnvelope(
            migrateLegacyAppActionToVersionedCommandEnvelope({
                action: guarded,
                normalizedProjectRevision: baseRevision,
            })
        )
    ) as { commandId: string };
    replacement.commandId = parsed.commands[0]!.commandId;
    parsed.commands[0] = replacement;
    return JSON.stringify(parsed);
}

function runPreview(payload: string) {
    return runCliClientRequest({
        clientId: CLIENT_ID,
        transport: 'cli',
        operation: 'command.preview',
        schemaVersion: EXTERNAL_CLIENT_CONTRACT_SCHEMA_VERSION,
        projectId: PROJECT_ID,
        grantToken,
        payload,
    });
}

describe('CLI command.preview internal replay guard enforcement', () => {
    beforeEach(() => {
        Container.clear();
        resetExternalClientSession();
        externalClientManifestPort.setProvider(() => FIXTURE_CONTRACTS);
        setExternalClientActiveProject(PROJECT_ID);
        grantToken = issueExternalClientGrant({
            clientId: CLIENT_ID,
            transport: 'cli',
            operations: ['command.preview'],
        })!.token;

        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('cli preview internal replay guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        commandBatchPreviewPort.setProvider(createCommandPreviewWorkspace);
        commandProjectRevisionPort.setProvider(captureProjectRevision);

        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true }),
                    hidden: false,
                    notes: '',
                    height: 80,
                },
                {
                    ...createTrack({ id: 'track-1', name: 'Track 1', kind: 'audio', withoutDefaultDevice: true }),
                    hidden: false,
                    notes: '',
                    height: 80,
                },
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        resetExternalClientSession();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('refuses guarded oversize setTrackNotes, guarded master hideTrack, and guarded out-of-range setTrackHeight', () => {
        const oversizeNotes = 'x'.repeat(MAX_TRACK_NOTES_LENGTH + 1);
        const notesBatch = compileTamperedPreviewBatch(
            { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: 'updated' } },
            { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: oversizeNotes, expectedNotes: '' } },
            'notes-guarded'
        );
        expect(runPreview(notesBatch)).toEqual({ status: 'refused', reason: 'payload-invalid' });

        const masterHideBatch = compileTamperedPreviewBatch(
            { type: 'hideTrack', payload: { trackId: 'master', hidden: true } },
            { type: 'hideTrack', payload: { trackId: 'master', hidden: true, expectedHidden: false } },
            'master-hide-guarded'
        );
        expect(runPreview(masterHideBatch)).toEqual({ status: 'refused', reason: 'payload-invalid' });

        const heightBatch = compileTamperedPreviewBatch(
            { type: 'setTrackHeight', payload: { trackId: 'track-1', height: 120 } },
            { type: 'setTrackHeight', payload: { trackId: 'track-1', height: 301, expectedHeight: 80 } },
            'height-guarded'
        );
        expect(runPreview(heightBatch)).toEqual({ status: 'refused', reason: 'payload-invalid' });
    });

    it('admits unguarded track commands past envelope parsing into previewVersionedCommandBatchEnvelope', () => {
        // These handlers do not declare `previewExecution: 'isolated-project'`, so preview rejects
        // them after parsing succeeds — proving the guarded refusals above fail at parsing, not fixture setup.
        const validNotes = compilePreviewBatch(
            { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: 'updated' } },
            'notes-valid'
        );
        expect(runPreview(validNotes)).toEqual({
            status: 'completed',
            operation: 'command.preview',
            data: {
                status: 'rejected',
                reason: 'Action cannot execute inside an isolated preview: setTrackNotes',
            },
        });

        const validHide = compilePreviewBatch(
            { type: 'hideTrack', payload: { trackId: 'track-1', hidden: true } },
            'hide-valid'
        );
        expect(runPreview(validHide)).toEqual({
            status: 'completed',
            operation: 'command.preview',
            data: {
                status: 'rejected',
                reason: 'Action cannot execute inside an isolated preview: hideTrack',
            },
        });

        const masterHide = compilePreviewBatch(
            { type: 'hideTrack', payload: { trackId: 'master', hidden: true } },
            'master-hide-unguarded'
        );
        expect(runPreview(masterHide)).toEqual({
            status: 'completed',
            operation: 'command.preview',
            data: {
                status: 'rejected',
                reason: 'Action cannot execute inside an isolated preview: hideTrack',
            },
        });
    });
});

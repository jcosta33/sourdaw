import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clipSelectionStore, defaultClipSelectionState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { describeAppActionRefusal } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { setElasticRootIdentityProvider } from '#/modules/ElasticAudio/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { createHandler } from '#/utils/createHandler';
import { type HandlerExecutionResult } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { elasticCommands } from '../ElasticCommands';
import { miscCommands } from '../MiscCommands';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({ sampleRate: 48_000 }),
}));

// The palette drops the use case's promise, so keep it: a settled run has said all it will say.
const dispatched = vi.hoisted((): { runs: Promise<void>[] } => ({ runs: [] }));

vi.mock('#/modules/ElasticAudio/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/ElasticAudio/useCases')>();
    return {
        ...actual,
        detectTransientsFromCommand: (...args: Parameters<typeof actual.detectTransientsFromCommand>) => {
            const run = actual.detectTransientsFromCommand(...args);
            dispatched.runs.push(run);
            return run;
        },
    };
});

const TOO_LONG =
    "Transient detection can't read this clip: its source recording is 3:18 long and the limit is 2:16, " +
    'however short the clip is. Bounce the track to a new track, then detect on the bounced clip.';

const PALETTE_ENTRIES = [
    { commands: elasticCommands, id: 'elastic-detect-transients' },
    { commands: miscCommands, id: 'quantize-to-grid-elastic' },
];

let notices: NotifyPayload[] = [];

function registerDetect(standIn?: {
    result: HandlerExecutionResult;
    protection?: string;
}): ReturnType<typeof vi.fn<() => Promise<unknown>>> {
    const handlers = getArrangementHandlers();
    const real = handlers.detectTransients;
    const settled = vi.fn<() => Promise<unknown>>();
    clearHandlerRegistry();
    if (standIn) {
        registerHandlerMap({
            detectTransients: createHandler<'detectTransients'>({
                undoable: false,
                describe: () => ({ label: 'Detect transients' }),
                previewExecution: 'unsupported-external',
                requiresAbortCompensation: false,
                admitForwardDispatch: () => {
                    if (standIn.protection) {
                        void settled();
                    }
                    return standIn.protection ?? null;
                },
                execute: () => {
                    void settled();
                    return standIn.result;
                },
            }),
        });
        return settled;
    }
    registerHandlerMap({
        ...handlers,
        detectTransients: {
            ...real,
            previewExecution: 'unsupported-external',
            execute: async (action, context) => {
                const result = await real.execute(action, context);
                void settled();
                return result;
            },
        },
    });
    return settled;
}

async function runPalette(
    entry: (typeof PALETTE_ENTRIES)[number],
    settled: ReturnType<typeof registerDetect>,
    onCommitted?: () => void
): Promise<void> {
    const command = entry.commands.find((candidate) => candidate.id === entry.id);
    if (!command || typeof command.action !== 'function') {
        throw new Error(`Expected a callable action for ${entry.id}`);
    }
    command.action(onCommitted);
    // The action has dispatched by the time it returns, and a run that rejects fails here with its own error.
    await Promise.all(dispatched.runs);
    expect(settled).toHaveBeenCalled();
}

describe('palette Detect on a source that is too long to read', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        setNotificationEventBus(bus);
        injectDependencies(notifyUser, { eventBus: bus });
        notices = [];
        dispatched.runs.length = 0;
        bus.on('ui.notify', (payload) => {
            notices.push(payload);
        });
        configureAutomergeStoragePort(null);
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setElasticRootIdentityProvider(captureProjectRootIdentity);
        projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
        const track = createTrack({ id: 'audio-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    clips: [
                        {
                            id: 'clip-1',
                            trackId: track.id,
                            name: 'Four bars',
                            type: 'audio',
                            audioBufferId: 'song',
                            startBeat: 0,
                            endBeat: 16,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#123456',
                            locked: false,
                            muted: false,
                        },
                    ],
                },
            ],
            selectedTrackId: track.id,
        });
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: 'clip-1' });
        vi.spyOn(audioBufferCache, 'get').mockReturnValue({
            sampleRate: 44_100,
            length: Math.round(198.56 * 44_100),
            numberOfChannels: 2,
            duration: 198.56,
            getChannelData: () => {
                throw new Error('A source over the limit must not be read');
            },
            copyFromChannel: () => undefined,
            copyToChannel: () => undefined,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        clearHandlerRegistry();
        agentProjectRepairStateStore.set(null);
        setElasticRootIdentityProvider(null);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        clipSelectionStore.set(defaultClipSelectionState);
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it.each(PALETTE_ENTRIES)('$id gives one notice that names both durations and offers a bounce', async (entry) => {
        await runPalette(entry, registerDetect());

        expect(notices.map(({ message, level }) => ({ message, level }))).toEqual([
            { message: TOO_LONG, level: 'error' },
        ]);
        expect(notices[0]?.action?.label).toBe('Bounce to new track');
    });

    it.each(PALETTE_ENTRIES)('$id runs the commit callback for a committed detection only', async (entry) => {
        const onCommitted = vi.fn<() => void>();

        await runPalette(entry, registerDetect(), onCommitted);
        expect(onCommitted).not.toHaveBeenCalled();

        dispatched.runs.length = 0;
        await runPalette(entry, registerDetect({ result: { status: 'written' } }), onCommitted);

        expect(onCommitted).toHaveBeenCalledOnce();
    });

    it.each(PALETTE_ENTRIES)('$id keeps the repair warning, once', async (entry) => {
        const settled = registerDetect({ result: { status: 'no-write' } });
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        const command = entry.commands.find((candidate) => candidate.id === entry.id);
        if (!command || typeof command.action !== 'function') {
            throw new Error(`Expected a callable action for ${entry.id}`);
        }

        command.action();
        await Promise.all(dispatched.runs);

        expect(dispatched.runs).toHaveLength(1);
        expect(settled).not.toHaveBeenCalled();
        expect(notices).toEqual([
            { message: 'Project repair is required before project actions can execute', level: 'warning' },
        ]);
    });

    it.each(PALETTE_ENTRIES)('$id stays quiet when the detector abandons the run', async (entry) => {
        setElasticRootIdentityProvider(null);
        const settled = registerDetect();

        await runPalette(entry, settled);

        expect(settled).toHaveBeenCalledOnce();
        expect(notices).toEqual([]);
    });

    it.each(PALETTE_ENTRIES)('$id names the protected target of a protection refusal', async (entry) => {
        const settled = registerDetect({ result: { status: 'no-write' }, protection: 'Clip "Four bars" is locked' });

        await runPalette(entry, settled);

        expect(notices).toEqual([
            {
                message: describeAppActionRefusal('detectTransients', 'Clip "Four bars" is locked'),
                level: 'warning',
            },
        ]);
    });

    it.each(PALETTE_ENTRIES)('$id still reports a refused commit', async (entry) => {
        // The kernel refuses a write whose owners moved before the commit, and passes on no handler reason.
        const settled = registerDetect({
            result: {
                status: 'written',
                commitValidation: {
                    documentId: 'root',
                    beforeCommit: () => 'Transient detection source changed before commit',
                    validateDocument: () => null,
                    release: () => undefined,
                },
            },
        });

        await runPalette(entry, settled);

        expect(notices).toEqual([{ message: describeAppActionRefusal('detectTransients'), level: 'warning' }]);
    });
});

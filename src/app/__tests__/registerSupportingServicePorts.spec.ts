/**
 * The supporting service ports answer exactly what the supporting module
 * answers, and no port answers anything before the composition root
 * registers it.
 *
 * Every case loads a fresh module graph, because each port holds its
 * registration in module state for the life of the realm.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const elasticWiring = vi.hoisted(() => ({
    setElasticRootIdentityProvider:
        vi.fn<typeof import('#/modules/ElasticAudio/useCases').setElasticRootIdentityProvider>(),
    setElasticSensitivityRootIdentityCapture:
        vi.fn<typeof import('#/modules/ElasticAudio/useCases').setElasticSensitivityRootIdentityCapture>(),
}));

// Wrap the real barrel so the wiring assertions observe the calls while every
// other ElasticAudio export stays the real implementation.
vi.mock('#/modules/ElasticAudio/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/ElasticAudio/useCases')>();
    return {
        ...actual,
        setElasticRootIdentityProvider: elasticWiring.setElasticRootIdentityProvider,
        setElasticSensitivityRootIdentityCapture: elasticWiring.setElasticSensitivityRootIdentityCapture,
    };
});

async function loadFreshModules() {
    vi.resetModules();
    const [
        aiRuntimePorts,
        arrangement,
        browserAi,
        collaboration,
        collaborationStores,
        commandInterface,
        commandInterfacePorts,
        controlSurface,
        controlSurfaceStores,
        crdtDocument,
        cvGateStores,
        knead,
        midi,
        midiStores,
        onboarding,
        project,
        projectPorts,
        sampleLibrary,
        sampleLibraryStores,
        app,
        sessionLauncherStores,
        setlistStores,
        transport,
        transportPorts,
        workspaceShell,
    ] = await Promise.all([
        import('#/modules/AiRuntime/ports'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/BrowserAi/useCases'),
        import('#/modules/Collaboration/useCases'),
        import('#/modules/Collaboration/stores'),
        import('#/modules/CommandInterface/useCases'),
        import('#/modules/CommandInterface/ports'),
        import('#/modules/ControlSurface/useCases'),
        import('#/modules/ControlSurface/stores'),
        import('#/modules/CrdtDocument/useCases'),
        import('#/modules/CvGate/stores'),
        import('#/modules/Knead/useCases'),
        import('#/modules/MIDI/useCases'),
        import('#/modules/MIDI/stores'),
        import('#/modules/Onboarding/useCases'),
        import('#/modules/Project/useCases'),
        import('#/modules/Project/ports'),
        import('#/modules/SampleLibrary/useCases'),
        import('#/modules/SampleLibrary/stores'),
        import('../registerSupportingServicePorts'),
        import('#/modules/SessionLauncher/stores'),
        import('#/modules/Setlist/stores'),
        import('#/modules/Transport/useCases'),
        import('#/modules/Transport/ports'),
        import('#/modules/WorkspaceShell/useCases'),
    ]);
    return {
        aiRuntimePorts,
        sessionLauncherStores,
        setlistStores,
        transport,
        transportPorts,
        workspaceShell,
        arrangement,
        browserAi,
        collaboration,
        collaborationStores,
        commandInterface,
        commandInterfacePorts,
        controlSurface,
        controlSurfaceStores,
        crdtDocument,
        cvGateStores,
        knead,
        midi,
        midiStores,
        onboarding,
        project,
        projectPorts,
        sampleLibrary,
        sampleLibraryStores,
        app,
    };
}

type FreshModules = Awaited<ReturnType<typeof loadFreshModules>>;

let modules: FreshModules;

// The first load transforms many whole module barrels, which can outlast the
// default hook timeout on a cold cache; each later fresh load reuses that work.
const WARM_UP_TIMEOUT_MS = 60_000;

beforeAll(async () => {
    await loadFreshModules();
}, WARM_UP_TIMEOUT_MS);

beforeEach(async () => {
    modules = await loadFreshModules();
});

describe('registerSupportingServicePorts before registration', () => {
    it('refuses every port read and names the function that registers it', () => {
        const { arrangement, browserAi, commandInterface, knead, midi, project } = modules;
        const reads: [string, () => unknown][] = [
            ['kneadCaller', () => knead.kneadClipOperations.read('kneadCaller')],
            ['transferCaller', () => arrangement.collaborationAssetTransfer.read('transferCaller')],
            ['learnCaller', () => midi.midiLearnRouting.read('learnCaller')],
            ['projectionCaller', () => project.midiLearnProjection.read('projectionCaller')],
            ['setlistCaller', () => modules.projectPorts.setlistProjection.read('setlistCaller')],
            ['cvGateCaller', () => project.cvGateProjection.read('cvGateCaller')],
            ['noteEditCaller', () => browserAi.midiNoteEditSource.read('noteEditCaller')],
            ['tourCaller', () => commandInterface.onboardingTourLauncher.read('tourCaller')],
            [
                'diagnosticOpenerCaller',
                () => modules.commandInterfacePorts.diagnosticReportOpenerPort.read('diagnosticOpenerCaller'),
            ],
            ['discoveryCaller', () => project.sampleDiscoverySource.read('discoveryCaller')],
            ['captureCaller', () => modules.transportPorts.loopStationCapturePort.read('captureCaller')],
            ['loopSlotsCaller', () => modules.projectPorts.committedLoopSlotsPort.read('loopSlotsCaller')],
            ['labelsCaller', () => modules.aiRuntimePorts.commandPaletteLabelsPort.read('labelsCaller')],
        ];

        expect(() => modules.projectPorts.yeastScalarReadPort.read('device')).toThrow(
            'registerSupportingServicePorts()'
        );
        expect(() => modules.projectPorts.yeastGroundingPort.read('device')).toThrow(
            'registerSupportingServicePorts()'
        );
        expect(() => modules.projectPorts.yeastGroundingPort.parsePattern([])).toThrow(
            'registerSupportingServicePorts()'
        );
        expect(() => modules.projectPorts.yeastGroundingPort.validateScalar('chord', 'strum_ms', 0)).toThrow(
            'registerSupportingServicePorts()'
        );

        for (const [caller, read] of reads) {
            expect(read).toThrow(
                new RegExp(
                    `^${caller}: .*registerSupportingServicePorts\\(\\) from #/app/registerSupportingServicePorts`
                )
            );
        }
    });
});

describe('registerSupportingServicePorts after registration', () => {
    beforeEach(() => {
        modules.app.registerSupportingServicePorts();
    });

    it('registers the Yeast scalar reader', () => {
        expect(modules.projectPorts.yeastScalarReadPort.read('missing')).toBeNull();
        expect(modules.projectPorts.yeastGroundingPort.read('missing')).toBeNull();
        expect(modules.projectPorts.yeastGroundingPort.parsePattern([])).toBeNull();
        expect(modules.projectPorts.yeastGroundingPort.validateScalar('chord', 'strum_ms', 0)).toBe(true);
        expect(modules.projectPorts.yeastGroundingPort.validateScalar('chord', 'strum_ms', 101)).toBe(false);
    });

    it('registers Arrangement operations and the active root witness for Knead', () => {
        const { knead, arrangement, crdtDocument } = modules;
        const operations = knead.kneadClipOperations.read('spec');
        expect(operations.updateAudio).toBe(arrangement.updateKneadClipAudio);
        expect(operations.updateState).toBe(arrangement.updateKneadClipState);
        expect(operations.findWriteRefusal).toBe(arrangement.findClipWriteRefusal);
        expect(operations.captureRootIdentity).toBe(crdtDocument.captureProjectRootIdentity);
        modules.app.registerSupportingServicePorts();
        expect(knead.kneadClipOperations.read('spec')).toBe(operations);
    });

    it("hands imports and playback Collaboration's own asset runtime", () => {
        const { arrangement, collaboration } = modules;
        const transfer = arrangement.collaborationAssetTransfer.read('spec');

        expect(transfer.current).toBe(collaboration.getAssetTransfer);
    });

    it('reports a session only while Collaboration has one enabled', () => {
        const { arrangement, collaborationStores } = modules;
        const transfer = arrangement.collaborationAssetTransfer.read('spec');
        const idle = collaborationStores.collaborationStore.value;
        if (!idle) {
            throw new Error('the collaboration store starts with its initial state');
        }

        expect(transfer.isSessionActive()).toBe(false);
        collaborationStores.collaborationStore.set({ ...idle, isEnabled: true });
        expect(transfer.isSessionActive()).toBe(true);
        collaborationStores.collaborationStore.set(null);
        expect(transfer.isSessionActive()).toBe(false);
    });

    it("routes live controller messages through ControlSurface's own MIDI learn", () => {
        const { controlSurface, midi } = modules;
        const routing = midi.midiLearnRouting.read('spec');

        expect(routing.getMidiLearnState).toBe(controlSurface.getMidiLearnState);
        expect(routing.completeMidiLearn).toBe(controlSurface.completeMidiLearn);
        expect(routing.applyMidiMappings).toBe(controlSurface.handleMidiMessage);
    });

    it("saves ControlSurface's live MIDI learn state", () => {
        const { controlSurfaceStores, project } = modules;
        const projection = project.midiLearnProjection.read('spec');
        const initial = controlSurfaceStores.midiLearnStore.value;
        if (!initial) {
            throw new Error('the MIDI learn store starts with its initial state');
        }

        expect(projection.readMidiLearn()).toBe(initial);
        const learned = { ...initial, mappings: [] };
        controlSurfaceStores.midiLearnStore.set(learned);
        expect(projection.readMidiLearn()).toBe(learned);
        controlSurfaceStores.midiLearnStore.set(null);
        expect(projection.readMidiLearn()).toBeNull();
    });

    it("saves Setlist's live state", () => {
        const { projectPorts, setlistStores } = modules;
        const projection = projectPorts.setlistProjection.read('spec');
        const initial = setlistStores.setlistStore.value;
        if (!initial) {
            throw new Error('the setlist store starts with its initial state');
        }

        expect(projection.readSetlist()).toBe(initial);
        const renamed = { ...initial, name: 'Tour Set' };
        setlistStores.setlistStore.set(renamed);
        expect(projection.readSetlist()).toBe(renamed);
        setlistStores.setlistStore.set(null);
        expect(projection.readSetlist()).toBeNull();
    });

    it("saves CvGate's live CV/gate state", () => {
        const { cvGateStores, project } = modules;
        const projection = project.cvGateProjection.read('spec');
        const initial = cvGateStores.cvGateStore.value;

        expect(projection.readCvGate()).toBe(initial);
        const withOutput = { ...cvGateStores.defaultCvGateState, clockDivision: 4 };
        cvGateStores.cvGateStore.set(withOutput);
        expect(projection.readCvGate()).toBe(withOutput);
        cvGateStores.cvGateStore.set(null);
        expect(projection.readCvGate()).toBeNull();
    });

    it("hears every MIDI note state MIDI's own store publishes", () => {
        const { browserAi, midiStores } = modules;
        const source = browserAi.midiNoteEditSource.read('spec');
        const heard: unknown[] = [];

        const unsubscribe = source.subscribe((next) => heard.push(next));
        const edited = { ...midiStores.defaultMidiStoreState, notesByClipId: { clip: [] } };
        midiStores.midiStore.set(edited);
        const heardWhileSubscribed = [...heard];
        unsubscribe();
        midiStores.midiStore.set({ ...midiStores.defaultMidiStoreState, notesByClipId: {} });

        expect(heardWhileSubscribed.at(-1)).toBe(edited);
        expect(heard).toEqual(heardWhileSubscribed);
    });

    it('lets Transport see a recording in the real Loop Station before a seek', () => {
        const { sessionLauncherStores, transport } = modules;
        const station = sessionLauncherStores.loopStationStore.value;
        if (!station) {
            throw new Error('the Loop Station store starts with its initial state');
        }

        expect(transport.seekWouldInterruptCapture()).toBe(false);
        sessionLauncherStores.loopStationStore.set({
            ...station,
            slots: [
                {
                    id: 'loop-1',
                    trackId: 't1',
                    row: 0,
                    column: 0,
                    state: 'recording',
                    lengthBeats: 0,
                    layers: [],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                },
            ],
        });

        expect(transport.seekWouldInterruptCapture()).toBe(true);
    });

    it("reads and hears SessionLauncher's own committed loop slots for Project", () => {
        const { sessionLauncherStores, projectPorts } = modules;
        const slots = projectPorts.committedLoopSlotsPort.read('spec');
        const committed = {
            slots: [
                {
                    id: 'loop-1',
                    trackId: 't1',
                    row: 0,
                    column: 0,
                    lengthBeats: 4,
                    audioBufferId: 'loop-buffer',
                    layers: [],
                    volume: 1,
                    quantize: true,
                },
            ],
        };
        const listener = vi.fn();

        const unsubscribe = slots.subscribe(listener);
        sessionLauncherStores.committedLoopStationStore.set(committed);

        expect(slots.readSlots()).toEqual(committed.slots);
        expect(listener).toHaveBeenCalled();

        unsubscribe();
        listener.mockClear();
        sessionLauncherStores.committedLoopStationStore.set({ slots: [] });

        expect(slots.readSlots()).toEqual([]);
        expect(listener).not.toHaveBeenCalled();
    });

    it("names the palette controls to AiRuntime with CommandInterface's own labels", () => {
        const { aiRuntimePorts, commandInterface } = modules;

        expect(aiRuntimePorts.commandPaletteLabelsPort.read('spec')).toBe(commandInterface.COMMAND_PALETTE_LABELS);
    });

    it("starts Onboarding's own tour from the palette", () => {
        const { commandInterface, onboarding } = modules;

        expect(commandInterface.onboardingTourLauncher.read('spec').startTour).toBe(onboarding.startOnboardingTour);
    });

    it("opens WorkspaceShell's diagnostic report dialog from the palette", () => {
        const { commandInterfacePorts, workspaceShell } = modules;

        expect(commandInterfacePorts.diagnosticReportOpenerPort.read('spec').open).toBe(
            workspaceShell.openDiagnosticReportDialog
        );
    });

    it("discovers samples through SampleLibrary's own library state and catalog search", () => {
        const { project, sampleLibrary, sampleLibraryStores } = modules;
        const source = project.sampleDiscoverySource.read('spec');

        expect(source.readLibrary()).toBe(sampleLibraryStores.libraryStore.value);
        expect(source.searchCatalog).toBe(sampleLibrary.searchAgentCatalog);
    });

    it("installs ElasticAudio's live root reader for both sensitivity and Worker lifetimes", () => {
        elasticWiring.setElasticRootIdentityProvider.mockClear();
        elasticWiring.setElasticSensitivityRootIdentityCapture.mockClear();
        const { app, crdtDocument } = modules;
        app.registerSupportingServicePorts();

        // Both lifetimes receive the same live reader, and registration passes
        // the function without invoking it.
        expect(elasticWiring.setElasticRootIdentityProvider).toHaveBeenCalledExactlyOnceWith(
            crdtDocument.captureProjectRootIdentity
        );
        expect(elasticWiring.setElasticSensitivityRootIdentityCapture).toHaveBeenCalledExactlyOnceWith(
            crdtDocument.captureProjectRootIdentity
        );
    });

    it('treats a repeated registration as a no-op', () => {
        const { arrangement, browserAi, commandInterface, midi, project, projectPorts, app } = modules;
        const transfer = arrangement.collaborationAssetTransfer.read('spec');
        const routing = midi.midiLearnRouting.read('spec');
        const projection = project.midiLearnProjection.read('spec');
        const setlistProj = projectPorts.setlistProjection.read('spec');
        const cvGate = project.cvGateProjection.read('spec');
        const noteEdits = browserAi.midiNoteEditSource.read('spec');
        const tour = commandInterface.onboardingTourLauncher.read('spec');
        const diagnosticOpener = modules.commandInterfacePorts.diagnosticReportOpenerPort.read('spec');
        const source = project.sampleDiscoverySource.read('spec');

        expect(() => app.registerSupportingServicePorts()).not.toThrow();

        expect(arrangement.collaborationAssetTransfer.read('spec')).toBe(transfer);
        expect(midi.midiLearnRouting.read('spec')).toBe(routing);
        expect(project.midiLearnProjection.read('spec')).toBe(projection);
        expect(projectPorts.setlistProjection.read('spec')).toBe(setlistProj);
        expect(project.cvGateProjection.read('spec')).toBe(cvGate);
        expect(browserAi.midiNoteEditSource.read('spec')).toBe(noteEdits);
        expect(commandInterface.onboardingTourLauncher.read('spec')).toBe(tour);
        expect(modules.commandInterfacePorts.diagnosticReportOpenerPort.read('spec')).toBe(diagnosticOpener);
        expect(project.sampleDiscoverySource.read('spec')).toBe(source);
    });

    it('refuses a registration that differs from the registered one', () => {
        const { arrangement, browserAi, commandInterface, midi, project, projectPorts } = modules;
        const transfer = arrangement.collaborationAssetTransfer.read('spec');
        const routing = midi.midiLearnRouting.read('spec');
        const projection = project.midiLearnProjection.read('spec');
        const setlistProj = projectPorts.setlistProjection.read('spec');
        const cvGate = project.cvGateProjection.read('spec');
        const noteEdits = browserAi.midiNoteEditSource.read('spec');
        const tour = commandInterface.onboardingTourLauncher.read('spec');
        const diagnosticOpener = modules.commandInterfacePorts.diagnosticReportOpenerPort.read('spec');
        const source = project.sampleDiscoverySource.read('spec');

        expect(() =>
            arrangement.collaborationAssetTransfer.configure({ ...transfer, isSessionActive: () => true })
        ).toThrow(/collaborationAssetTransfer\.configure: .*differs/);
        expect(() => midi.midiLearnRouting.configure({ ...routing, applyMidiMappings: () => undefined })).toThrow(
            /midiLearnRouting\.configure: .*differs/
        );
        expect(() => project.midiLearnProjection.configure({ readMidiLearn: () => null })).toThrow(
            /midiLearnProjection\.configure: .*differs/
        );
        expect(() => projectPorts.setlistProjection.configure({ readSetlist: () => null })).toThrow(
            /setlistProjection\.configure: .*differs/
        );
        expect(() => project.cvGateProjection.configure({ readCvGate: () => null })).toThrow(
            /cvGateProjection\.configure: .*differs/
        );
        expect(() => browserAi.midiNoteEditSource.configure({ subscribe: () => () => undefined })).toThrow(
            /midiNoteEditSource\.configure: .*differs/
        );
        expect(() => commandInterface.onboardingTourLauncher.configure({ startTour: () => undefined })).toThrow(
            /onboardingTourLauncher\.configure: .*differs/
        );
        expect(() =>
            modules.commandInterfacePorts.diagnosticReportOpenerPort.configure({ open: () => undefined })
        ).toThrow(/diagnosticReportOpenerPort\.configure: .*differs/);
        expect(() => project.sampleDiscoverySource.configure({ ...source, readLibrary: () => null })).toThrow(
            /sampleDiscoverySource\.configure: .*differs/
        );

        expect(arrangement.collaborationAssetTransfer.read('spec')).toBe(transfer);
        expect(midi.midiLearnRouting.read('spec')).toBe(routing);
        expect(project.midiLearnProjection.read('spec')).toBe(projection);
        expect(projectPorts.setlistProjection.read('spec')).toBe(setlistProj);
        expect(project.cvGateProjection.read('spec')).toBe(cvGate);
        expect(browserAi.midiNoteEditSource.read('spec')).toBe(noteEdits);
        expect(commandInterface.onboardingTourLauncher.read('spec')).toBe(tour);
        expect(modules.commandInterfacePorts.diagnosticReportOpenerPort.read('spec')).toBe(diagnosticOpener);
        expect(project.sampleDiscoverySource.read('spec')).toBe(source);
    });
});

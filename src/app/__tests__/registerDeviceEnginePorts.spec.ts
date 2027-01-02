/**
 * The device engine ports answer exactly what the device module answers, and
 * no port answers anything before the composition root registers it.
 *
 * Every case loads a fresh module graph, because each port holds its
 * registration in module state for the life of the realm.
 */

import { beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { canonicalJson } from '#/utils/canonicalDigest';

async function loadFreshModules() {
    vi.resetModules();
    const [
        arrangement,
        arrangementPorts,
        arrangementStores,
        bacteria,
        crust,
        gluten,
        audioEngine,
        audioEnginePorts,
        transport,
        midi,
        fermenter,
        yeast,
        yeastStores,
        crumbs,
        crumbsStores,
        grinderStores,
        grinder,
        toasterStores,
        grandBouleStores,
        levain,
        toaster,
        project,
        synth,
        app,
    ] = await Promise.all([
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Arrangement/ports'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/Bacteria/useCases'),
        import('#/modules/Crust/useCases'),
        import('#/modules/Gluten/useCases'),
        import('#/modules/AudioEngine/useCases'),
        import('#/modules/AudioEngine/ports'),
        import('#/modules/Transport/useCases'),
        import('#/modules/MIDI/useCases'),
        import('#/modules/Fermenter/useCases'),
        import('#/modules/Yeast/useCases'),
        import('#/modules/Yeast/stores'),
        import('#/modules/Crumbs/useCases'),
        import('#/modules/Crumbs/stores'),
        import('#/modules/Grinder/stores'),
        import('#/modules/Grinder/useCases'),
        import('#/modules/Toaster/stores'),
        import('#/modules/GrandBoule/stores'),
        import('#/modules/Levain/useCases'),
        import('#/modules/Toaster/useCases'),
        import('#/modules/Project/useCases'),
        import('#/modules/Synth/useCases'),
        import('../registerDeviceEnginePorts'),
    ]);
    return {
        arrangement,
        arrangementPorts,
        arrangementStores,
        bacteria,
        crust,
        gluten,
        audioEngine,
        audioEnginePorts,
        transport,
        midi,
        fermenter,
        yeast,
        yeastStores,
        crumbs,
        crumbsStores,
        grinderStores,
        grinder,
        toasterStores,
        grandBouleStores,
        levain,
        toaster,
        project,
        synth,
        app,
    };
}

type FreshModules = Awaited<ReturnType<typeof loadFreshModules>>;

let modules: FreshModules;

// The first load transforms many whole module barrels: it took from 40 s to more
// than 60 s on a loaded Mac. Each later fresh load reuses that work.
const WARM_UP_TIMEOUT_MS = 180_000;

beforeAll(async () => {
    await loadFreshModules();
}, WARM_UP_TIMEOUT_MS);

beforeEach(async () => {
    modules = await loadFreshModules();
});

describe('registerDeviceEnginePorts before registration', () => {
    it('does not write the track store when the registrar is imported', async () => {
        vi.resetModules();
        const stores = await import('#/modules/Arrangement/stores');
        stores.trackStore.set({ ...stores.defaultTrackState, tracks: [] });
        const before = stores.trackStore.value;
        const set = vi.spyOn(stores.trackStore, 'set');
        await import('../registerDeviceEnginePorts');
        expect(set).not.toHaveBeenCalled();
        expect(stores.trackStore.value).toBe(before);
        set.mockRestore();
    });

    it('refuses every port read and names the function that registers it', () => {
        const { arrangement, audioEngine, transport } = modules;

        expect(() => audioEngine.nativeBodyVocabularyRegistry.read('vocabularyCaller', 'fermenter')).toThrow(
            /^vocabularyCaller: .*registerDeviceEnginePorts\(\) from #\/app\/registerDeviceEnginePorts/
        );
        expect(() => transport.deviceRuntimeParameterWriters.read('writerCaller', 'fermenter')).toThrow(
            /^writerCaller: .*registerDeviceEnginePorts\(\) from #\/app\/registerDeviceEnginePorts/
        );
        expect(() => arrangement.deviceFactoryPresetSources.read('presetCaller')).toThrow(
            /^presetCaller: .*registerDeviceEnginePorts\(\) from #\/app\/registerDeviceEnginePorts/
        );
    });

    it('refuses every MIDI, panic, swing, attachment and model port read and names the registering function', () => {
        const { arrangement, arrangementPorts, audioEngine, transport, midi } = modules;
        const reads: [string, () => unknown][] = [
            ['processorCaller', () => transport.liveMidiProcessor.read('processorCaller')],
            ['panicCaller', () => transport.notePanicParticipants.read('panicCaller')],
            ['swingCaller', () => transport.kitSwing.read('swingCaller')],
            ['attachmentCaller', () => audioEngine.engineAttachmentTracking.read('attachmentCaller')],
            ['modelCaller', () => audioEngine.neuralModelContent.read('modelCaller')],
            ['synthVoiceCaller', () => audioEngine.builtinSynthVoice.read('synthVoiceCaller')],
            ['velocityCaller', () => midi.velocityCalibration.read('velocityCaller')],
            ['articulationCaller', () => midi.articulationIdResolvers.read('articulationCaller', 'levain')],
            [
                'bacteriaProjectionCaller',
                () => arrangementPorts.bacteriaModAssignmentsProjectionPort.read('bacteriaProjectionCaller'),
            ],
        ];

        for (const [caller, read] of reads) {
            expect(read).toThrow(
                new RegExp(`^${caller}: .*registerDeviceEnginePorts\\(\\) from #/app/registerDeviceEnginePorts`)
            );
        }
        expect(() =>
            arrangement.createTrackFreezeSourceSignature({
                clips: [],
                devices: [
                    {
                        id: 'bacteria-port-spec',
                        type: 'bacteria',
                        parameterValues: {},
                        bypassed: false,
                        deviceState: { version: 1, data: { modAssignments: [] } },
                    },
                ],
            })
        ).toThrow(/^createTrackFreezeSourceSignature: .*registerDeviceEnginePorts\(\)/);
    });

    it('refuses every project save, template and track-role port read and names the registering function', () => {
        const { project } = modules;
        const reads: [string, () => unknown][] = [
            ['rackCaller', () => project.rackProcessorReader.read('rackCaller')],
            ['authoringCaller', () => project.templateArpeggiatorAuthoring.read('authoringCaller')],
            ['contentCaller', () => project.templateDeviceContent.read('contentCaller')],
            ['voicesCaller', () => project.storedDrumVoices.read('voicesCaller')],
        ];

        for (const [caller, read] of reads) {
            expect(read).toThrow(
                new RegExp(`^${caller}: .*registerDeviceEnginePorts\\(\\) from #/app/registerDeviceEnginePorts`)
            );
        }
    });

    it('refuses each unfilled parameter port without changing project state', () => {
        const { arrangementStores, bacteria, crust, gluten, grinder, levain } = modules;
        const before = arrangementStores.trackStore.value;
        const ports = [
            bacteria.bacteriaParameterPersistencePort,
            crust.crustParameterPersistencePort,
            gluten.glutenParameterPersistencePort,
            grinder.grinderParameterPersistencePort,
            levain.levainParameterPersistencePort,
        ];
        for (const port of ports) {
            expect(() => port.write('device', 'mix', 1)).toThrow(
                /ParameterPersistencePort\.write: .*registerDeviceEnginePorts\(\)/
            );
        }
        expect(arrangementStores.trackStore.value).toBe(before);
    });

    it('refuses a Grinder factory preset publish rather than skipping the runtime write', () => {
        const { grinder } = modules;

        expect(() =>
            grinder.grinderFactoryPresetRuntimePort.publish({
                trackId: 'track',
                deviceId: 'amp',
                deviceIds: ['amp'],
                ownerIncarnation: { trackObjectId: 'track-object', deviceObjectId: 'amp-object' },
                presetId: 'gr-rectifier-heavy',
                before: {},
                after: {},
            })
        ).toThrow(
            /^grinderFactoryPresetRuntimePort\.publish: .*registerDeviceEnginePorts\(\) from #\/app\/registerDeviceEnginePorts/
        );
    });

    it('fills the Grinder runtime port only with an effect, never with nothing', () => {
        expectTypeOf(modules.grinder.grinderFactoryPresetRuntimePort.setEffect).parameter(0).not.toBeNullable();
    });

    it('refuses an articulated note rather than voicing it without the articulation table', () => {
        expect(() =>
            modules.midi.resolveMidiNoteArticulationId({ deviceType: 'levain', articulation: 'spiccato' })
        ).toThrow(/^resolveMidiNoteArticulationId: .*not registered/);
    });

    it('refuses the preset library rather than listing it without the device presets', () => {
        expect(() => modules.arrangement.getFactoryPresets()).toThrow(/^getFactoryPresets: .*not registered/);
    });

    it('refuses an unfilled nativeCrumbsParamWriter write and names the registering function', () => {
        expect(() =>
            modules.audioEnginePorts.nativeCrumbsParamWriter.write({
                deviceId: 'crumbs-1',
                paramId: 'filterCutoff',
                value: 1000,
            })
        ).toThrow(/nativeCrumbsParamWriter.*registerDeviceEnginePorts/);
    });
});

describe('registerDeviceEnginePorts after registration', () => {
    beforeEach(() => {
        modules.app.registerDeviceEnginePorts();
    });

    it('wires all five scalar writers to the Arrangement boundary', () => {
        const { arrangement, arrangementStores, bacteria, crust, gluten, grinder, levain } = modules;
        const track = arrangement.normalizeTrack({
            id: 'track',
            name: 'Track',
            kind: 'audio',
            devices: [
                { id: 'device', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues: { mix: 0 } },
            ],
        });
        arrangementStores.trackStore.set({ ...arrangementStores.defaultTrackState, tracks: [track] });
        const set = vi.spyOn(arrangementStores.trackStore, 'set');
        const ports = [
            bacteria.bacteriaParameterPersistencePort,
            crust.crustParameterPersistencePort,
            gluten.glutenParameterPersistencePort,
            grinder.grinderParameterPersistencePort,
            levain.levainParameterPersistencePort,
        ];
        modules.app.registerDeviceEnginePorts();
        for (const [index, port] of ports.entries()) {
            const input = index % 2 === 0 ? 2 : -1;
            const expected = index % 2 === 0 ? 1 : 0;
            set.mockClear();
            port.write('device', 'mix', input);
            expect(set).toHaveBeenCalledTimes(1);
            expect(arrangementStores.trackStore.value?.tracks[0]?.devices[0]?.parameterValues.mix).toBe(expected);
            const before = arrangementStores.trackStore.value;
            set.mockClear();
            port.write('device', 'mix', Number.NaN);
            port.write('missing', 'mix', 0.5);
            expect(set).not.toHaveBeenCalled();
            expect(arrangementStores.trackStore.value).toBe(before);
        }
        const duplicate = arrangement.normalizeTrack({
            id: 'other',
            name: 'Other',
            kind: 'audio',
            devices: [{ id: 'device', name: 'Duplicate', type: 'bacteria', bypassed: false, parameterValues: {} }],
        });
        arrangementStores.trackStore.set({ ...arrangementStores.defaultTrackState, tracks: [track, duplicate] });
        const ineligible = arrangementStores.trackStore.value;
        set.mockClear();
        for (const port of ports) {
            port.write('device', 'mix', 0.5);
        }
        expect(set).not.toHaveBeenCalled();
        expect(arrangementStores.trackStore.value).toBe(ineligible);
        set.mockRestore();
    });

    it('fills the audio engine token with one engine that registering again keeps', () => {
        const engine = modules.audioEngine.readAudioEngine();

        modules.app.registerDeviceEnginePorts();

        expect(modules.audioEngine.readAudioEngine()).toBe(engine);
    });

    it('answers the Bacteria freeze projection with the owner resolver and signs a Bacteria chunk through it', () => {
        const { arrangement, arrangementPorts, bacteria } = modules;
        expect(arrangementPorts.bacteriaModAssignmentsProjectionPort.read('spec')).toBe(
            bacteria.resolveNativeBacteriaModAssignments
        );
        const chunk = {
            version: 1,
            data: {
                modAssignments: [{ sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false }],
            },
        };
        const device = { id: 'bacteria-port-spec', type: 'bacteria', parameterValues: {}, bypassed: false };
        const absent = arrangement.createTrackFreezeSourceSignature({ clips: [], devices: [device] });
        const signed = arrangement.createTrackFreezeSourceSignature({
            clips: [],
            devices: [{ ...device, deviceState: chunk }],
        });
        const mapped = bacteria.resolveNativeBacteriaModAssignments(chunk);
        if (mapped === null) {
            throw new Error('Expected the Bacteria owner to map the chunk');
        }

        expect(signed).toBe(`${absent}:${canonicalJson(mapped)}`);
    });

    it("answers Fermenter's native body vocabulary exactly as Fermenter's own mapping does", () => {
        const { audioEngine, fermenter } = modules;
        const vocabulary = audioEngine.nativeBodyVocabularyRegistry.read('spec', 'fermenter');
        if (vocabulary === null) {
            throw new Error('no Fermenter vocabulary registered');
        }

        expect(fermenter.FERMENTER_PARAMS.length).toBeGreaterThan(0);
        for (const param of fermenter.FERMENTER_PARAMS) {
            expect(vocabulary.parameterName(param.id)).toBe(
                fermenter.mapFermenterParamToDspParam({ paramId: param.id })
            );
            expect(vocabulary.addressesParameter(param.id)).toBe(true);
        }
        // Macro slots live in one `macros` array, never as keyed values, and a
        // persisted non-parameter entry is no parameter at all.
        expect(vocabulary.addressesParameter('macro0')).toBe(false);
        expect(vocabulary.addressesParameter('presetName')).toBe(false);

        const values: Record<string, unknown> = {
            ...Object.fromEntries(fermenter.FERMENTER_PARAMS.map((param, index) => [param.id, param.min + index])),
            macros: [0.25, 0.5, 0.75],
            presetName: 'Not a parameter',
        };
        const projected = vocabulary.projectPatch(values);
        expect(projected[fermenter.mapFermenterParamToDspParam({ paramId: 'macro2' })]).toBe(0.75);
        expect(projected).not.toHaveProperty('presetName');
        expect(projected).toEqual(fermenter.mapFermenterPatchToDspPatch({ patch: values }));
    });

    it("admits Fermenter's complete panel defaults for the engine", () => {
        const { audioEngine, fermenter } = modules;
        const parameterValues = {};

        const admitted = audioEngine.engineParameterAdmissionRegistry.resolve({
            type: 'fermenter',
            parameterValues,
        });

        expect(admitted).toEqual(fermenter.readFermenterEngineParameterValues({ parameterValues: {} }));
        expect(admitted).toMatchObject({
            eqLowFreq: 100,
            eqHighFreq: 8000,
            delayTime: 375,
            delayFeedback: 0.35,
            chorusRate: 1.2,
            chorusDepth: 0.4,
            phaserRate: 0.5,
            compThreshold: -20,
            unisonDetune: 15,
            unisonSpread: 0.7,
            ksBrightness: 0.7,
            fmRatio1: 1,
            fmRatio2: 2,
            fmRatio3: 3,
            fmRatio4: 4,
            fmLevel1: 1,
            fmLevel2: 0.8,
            fmLevel3: 0.5,
            fmLevel4: 0.3,
        });
        expect(
            audioEngine.engineParameterAdmissionRegistry.resolve({
                type: 'Fermenter',
                parameterValues: { eqLowFreq: 240, filterCutoff: 700 },
            })
        ).toMatchObject({ eqLowFreq: 240, filterCutoff: 700, eqHighFreq: 8000 });
    });

    it("admits Bacteria's resting band values beside what the project stores", () => {
        const { audioEngine } = modules;
        const restingBand = {
            gain: 0,
            solo: 0,
            mute: 0,
            convolutionIr: -1,
            driveCurveDrawn: 0,
            driveCurveX1: 0.21,
            driveCurveY1: -1,
            driveCurveX2: -0.21,
            driveCurveY2: 1,
        };
        const resting = Object.fromEntries(
            [0, 1, 2, 3, 4, 5].flatMap((band) =>
                Object.entries(restingBand).map(([key, value]) => [`band${band}_${key}`, value] as const)
            )
        );

        const admitted = audioEngine.engineParameterAdmissionRegistry.resolve({
            type: 'Bacteria',
            parameterValues: { band0_drive: 40, band1_driveCurveX1: 0.5 },
        });

        expect(admitted).toEqual({ ...resting, band0_drive: 40, band1_driveCurveX1: 0.5 });
    });

    it('keeps the parameterValues identity for a device type with no admission', () => {
        const { audioEngine } = modules;
        const parameterValues = { cutoff: 2400 };

        expect(audioEngine.engineParameterAdmissionRegistry.resolve({ type: 'grand-boule', parameterValues })).toBe(
            parameterValues
        );
    });

    it('refuses a configure call that names the same device type in two letter cases', () => {
        const { audioEngine, fermenter } = modules;
        const admission = fermenter.readFermenterEngineParameterValues;

        expect(() =>
            audioEngine.engineParameterAdmissionRegistry.configure({
                fermenter: admission,
                Fermenter: admission,
            })
        ).toThrow(/'Fermenter' and 'fermenter'.*same device type 'fermenter'/);
        expect(
            audioEngine.engineParameterAdmissionRegistry.resolve({
                type: 'fermenter',
                parameterValues: {},
            })
        ).toEqual(fermenter.readFermenterEngineParameterValues({ parameterValues: {} }));
    });

    it("answers Fermenter's automation writer with Fermenter's runtime write and engine names", () => {
        const { transport, fermenter } = modules;
        const writer = transport.deviceRuntimeParameterWriters.read('spec', 'fermenter');
        if (writer === null) {
            throw new Error('no Fermenter runtime writer registered');
        }

        expect(writer.write).toBe(fermenter.applyFermenterRuntimeParam);
        for (const param of fermenter.FERMENTER_PARAMS) {
            expect(writer.engineParameterName(param.id)).toBe(
                fermenter.mapFermenterParamToDspParam({ paramId: param.id })
            );
        }
    });

    it("admits Crumbs' complete automation parameter defaults and configures its native param writer", () => {
        const { audioEngine, audioEnginePorts, transport, crumbs } = modules;
        const admitted = audioEngine.engineParameterAdmissionRegistry.resolveAutomation({
            type: 'builtin-crumbs',
            parameterValues: { filterCutoff: 800 },
        });
        expect(admitted).toEqual(
            crumbs.readCrumbsAutomationParameterValues({ parameterValues: { filterCutoff: 800 } })
        );
        expect(admitted).toMatchObject({ filterCutoff: 800, masterGain: 0.8 });

        expect(transport.deviceRuntimeParameterWriters.read('spec', 'builtin-crumbs')).toBeNull();
        expect(() => audioEnginePorts.nativeCrumbsParamWriter.configure(() => undefined)).toThrow(
            /nativeCrumbsParamWriter\.configure: .*differs/
        );
        expect(() => audioEnginePorts.nativeCrumbsParamWriter.configure(crumbs.writeNativeCrumbsParam)).not.toThrow();
    });

    it('answers no vocabulary and no writer for a device type no module registered', () => {
        expect(modules.audioEngine.nativeBodyVocabularyRegistry.read('spec', 'grand-boule')).toBeNull();
        expect(modules.transport.deviceRuntimeParameterWriters.read('spec', 'grand-boule')).toBeNull();
    });

    it("lists Fermenter's factory presets, in Fermenter's order, inside the preset library", () => {
        const { arrangement, fermenter } = modules;
        const expected = fermenter.getFermenterFactoryPresets();

        expect(expected.length).toBeGreaterThan(0);
        expect(arrangement.deviceFactoryPresetSources.read('spec').flatMap((source) => source.presets())).toEqual(
            expected
        );

        const fermenterIds = new Set(expected.map((preset) => preset.id));
        const libraryFermenterPresets = arrangement.getFactoryPresets().filter((preset) => fermenterIds.has(preset.id));
        expect(libraryFermenterPresets).toEqual(expected);
    });

    it("answers Yeast's live block processing, prepared-output acceptance and rack processors exactly as Yeast does", () => {
        const { transport, yeast, yeastStores } = modules;
        const processor = transport.liveMidiProcessor.read('spec');
        const deviceId = 'yeast-port-spec';
        const processors = [
            { id: 'arp-1', type: 'arpeggiator' as const, name: 'Arpeggiator', bypassed: false, params: { rate: 3 } },
        ];
        yeastStores.setActiveYeastDevice(deviceId);
        yeastStores.yeastStore.set({ processors, uiLevel: 1 });

        expect(processor.processBlock).toBe(yeast.processYeastMidi);
        expect(processor.acceptPreparedOutputNotes).toBe(yeast.acceptYeastPreparedOutputNotes);
        expect(processor.readRackProcessors(deviceId)).toBe(yeastStores.readYeastRack(deviceId).processors);
        expect(processor.readRackProcessors(deviceId)).toEqual(processors);
        expect(processor.readRackProcessors('yeast-without-rack')).toEqual(
            yeastStores.readYeastRack('yeast-without-rack').processors
        );
    });

    it('answers the note panic with Yeast settling its generated notes and then Crumbs releasing its voices', () => {
        const { transport, yeast, crumbs } = modules;
        const participants = transport.notePanicParticipants.read('spec');

        expect(participants.settleGeneratedNotes).toBe(yeast.yeastPanic);
        expect(participants.voiceReleases).toHaveLength(1);
        expect(participants.voiceReleases[0]).toBe(crumbs.panicCrumbs);
    });

    it("answers a Toaster kit's live swing exactly as the Toaster store holds it, undefined included", () => {
        const { transport, toasterStores } = modules;
        const swing = transport.kitSwing.read('spec');
        const { defaultToasterState, toasterStore } = toasterStores;
        toasterStore.set({
            'toaster-port-spec': { ...defaultToasterState, kit: { ...defaultToasterState.kit, swing: 0.37 } },
        });

        expect(swing.currentSwing('toaster-port-spec')).toBe(0.37);
        expect(swing.currentSwing('toaster-without-state')).toBeUndefined();

        toasterStore.set(null);
        expect(swing.currentSwing('toaster-port-spec')).toBeUndefined();
    });

    it("records, reads and retracts engine attachments in Crumbs' own attachment record", () => {
        const { audioEngine, crumbs, crumbsStores } = modules;
        const tracking = audioEngine.engineAttachmentTracking.read('spec');

        tracking.markAttached('crumbs-port-spec');
        expect(crumbsStores.readAttachedCrumbsInstanceIds()).toEqual(new Set(['crumbs-port-spec']));
        expect(tracking.readAttachedInstanceIds()).toBe(crumbsStores.readAttachedCrumbsInstanceIds());

        expect(tracking.retractEveryAttachment).toBe(crumbs.retractEveryCrumbsEngineAttachment);
        tracking.retractEveryAttachment();
        expect(crumbsStores.readAttachedCrumbsInstanceIds().size).toBe(0);
        expect(tracking.readAttachedInstanceIds().size).toBe(0);
    });

    it("answers a neural model's content through Grinder's own library read", () => {
        const { audioEngine, grinderStores } = modules;

        expect(audioEngine.neuralModelContent.read('spec').modelContent).toBe(
            grinderStores.readGrinderNeuralModelContent
        );
    });

    it("hands a published Grinder factory preset to Grinder's runtime sync with the engine's preset player", async () => {
        const runtimeSync = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
        vi.doMock('#/modules/Grinder/useCases/grinderParamBridge/applyRectifierHeavyRuntime', () => ({
            applyRectifierHeavyRuntime: runtimeSync,
        }));
        try {
            const fresh = await loadFreshModules();
            fresh.app.registerDeviceEnginePorts();
            const payload = {
                trackId: 'track',
                deviceId: 'amp',
                deviceIds: ['amp'],
                ownerIncarnation: { trackObjectId: 'track-object', deviceObjectId: 'amp-object' },
                presetId: 'gr-rectifier-heavy' as const,
                before: {},
                after: {},
            };

            fresh.grinder.grinderFactoryPresetRuntimePort.publish(payload);

            expect(runtimeSync).toHaveBeenCalledExactlyOnceWith(
                payload,
                expect.objectContaining({ play: fresh.audioEngine.applyRuntimeGrinderPreset })
            );
        } finally {
            vi.doUnmock('#/modules/Grinder/useCases/grinderParamBridge/applyRectifierHeavyRuntime');
        }
    });

    it("answers a played velocity through Grand Boule's calibration, and null where the device holds none", () => {
        const { midi, grandBouleStores } = modules;
        const calibration = midi.velocityCalibration.read('spec');
        const calibrated = grandBouleStores.createGrandBouleStore('grand-boule-port-spec');
        const defaults = grandBouleStores.createDefaultGrandBouleState();
        const curve = { ...defaults.midiCalibration, velocityCurveExponent: 2, velocityFloor: 0.1 };
        calibrated.set({ ...defaults, midiCalibration: curve });

        for (const velocity of [0, 1, 64, 100, 127]) {
            expect(calibration.calibratedVelocity('grand-boule-port-spec', velocity)).toBe(
                grandBouleStores.applyVelocityCurve(velocity, curve)
            );
        }
        expect(calibration.calibratedVelocity('grand-boule-port-spec', 64)).not.toBe(64 / 127);

        grandBouleStores.createGrandBouleStore('grand-boule-without-state').set(null);
        expect(calibration.calibratedVelocity('grand-boule-without-state', 100)).toBeNull();
    });

    it("answers Levain's articulation ids exactly as Levain's table does, and none for other instruments", () => {
        const { midi, levain } = modules;

        expect(midi.articulationIdResolvers.read('spec', 'levain')).toBe(levain.getLevainArticulationId);
        expect(midi.articulationIdResolvers.read('spec', 'fermenter')).toBeNull();
        for (const articulation of ['sustain', 'spiccato', 'harmonics', 'not-an-articulation', 'constructor']) {
            expect(midi.resolveMidiNoteArticulationId({ deviceType: 'levain', articulation })).toBe(
                levain.getLevainArticulationId(articulation)
            );
        }
        expect(midi.resolveMidiNoteArticulationId({ deviceType: 'levain', articulation: 'spiccato' })).toBe(7);
        expect(midi.resolveMidiNoteArticulationId({ deviceType: 'fermenter', articulation: 'spiccato' })).toBeNull();
        expect(midi.resolveMidiNoteArticulationId({ deviceType: 'levain', articulation: undefined })).toBeNull();
    });

    it("answers a saved rack with Yeast's own live processors, which the save then clones", () => {
        const { project, yeastStores } = modules;
        const reader = project.rackProcessorReader.read('spec');
        const deviceId = 'yeast-save-port-spec';
        const processors = [
            { id: 'arp-1', type: 'arpeggiator' as const, name: 'Arpeggiator', bypassed: false, params: { rate: 3 } },
        ];
        yeastStores.setActiveYeastDevice(deviceId);
        yeastStores.yeastStore.set({ processors, uiLevel: 1 });

        expect(reader.readProcessors(deviceId)).toBe(yeastStores.readYeastRack(deviceId).processors);
        expect(reader.readProcessors(deviceId)).toEqual(processors);
        expect(reader.readProcessors('yeast-without-rack')).toEqual(
            yeastStores.readYeastRack('yeast-without-rack').processors
        );
    });

    it("authors a template's arpeggiator through Yeast's own rack writes and preserves its void port", async () => {
        const { arrangement, arrangementStores, project, yeastStores } = modules;
        // Templates configure the rack once their tracks are committed, so the pinned device is in the project.
        const track = arrangement.normalizeTrack({
            id: 'template-arpeggiator-track',
            name: 'Arp',
            kind: 'midi',
            devices: [
                {
                    id: 'template-arpeggiator-port',
                    name: 'Yeast',
                    type: 'yeast',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const otherTrack = arrangement.normalizeTrack({
            id: 'other-yeast-track',
            name: 'Other',
            kind: 'midi',
            devices: [
                {
                    id: 'other-yeast-device',
                    name: 'Yeast',
                    type: 'yeast',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        arrangementStores.trackStore.set({ ...arrangementStores.defaultTrackState, tracks: [track, otherTrack] });
        const authoring = project.templateArpeggiatorAuthoring.read('spec');

        expect(authoring.focusRack).toBe(yeastStores.setActiveYeastDevice);
        authoring.focusRack('template-arpeggiator-port');
        // A different device is active while the template writes: the named rack must still receive them.
        yeastStores.setActiveYeastDevice('other-yeast-device');
        const otherRackBefore = structuredClone(yeastStores.readYeastRack('other-yeast-device').processors);
        authoring.addProcessor('template-arpeggiator-port', 'arpeggiator', 'template-arp', 'Template arp');
        const readNamedRack = () => yeastStores.readYeastRack('template-arpeggiator-port').processors;
        const created = readNamedRack().find((processor) => processor.id === 'template-arp');
        if (!created) {
            throw new Error('Expected the template Arpeggiator to be added');
        }
        const initialParams = structuredClone(created.params);
        const result = await authoring.setProcessorParam('template-arpeggiator-port', 'template-arp', 'rate_denom', 16);
        expect(result).toBeUndefined();
        expect(readNamedRack().find((processor) => processor.id === 'template-arp')?.params).toEqual({
            ...initialParams,
            rate_denom: 16,
        });
        expect(yeastStores.readYeastRack('other-yeast-device').processors).toEqual(otherRackBefore);
        expect(yeastStores.getPinnedYeastDevice()).toBe('other-yeast-device');
        expect(yeastStores.yeastStore.value?.processors.some((processor) => processor.id === 'template-arp')).toBe(
            false
        );
        expect(readNamedRack()).toContainEqual(
            expect.objectContaining({
                id: 'template-arp',
                name: 'Template arp',
                type: 'arpeggiator',
                params: { ...initialParams, rate_denom: 16 },
            })
        );
        const parameterWriter = authoring.setProcessorParam;
        const processorAdder = authoring.addProcessor;
        modules.app.registerDeviceEnginePorts();
        expect(project.templateArpeggiatorAuthoring.read('spec').setProcessorParam).toBe(parameterWriter);
        expect(project.templateArpeggiatorAuthoring.read('spec').addProcessor).toBe(processorAdder);
    });

    it("seeds template devices with Levain's section patches and Toaster's pad names", () => {
        const { project, levain, toaster } = modules;
        const content = project.templateDeviceContent.read('spec');

        expect(content.stringSectionState).toBe(levain.createLevainTemplateDeviceState);
        for (const instrumentId of ['violin-1', 'violin-2', 'viola', 'cello', 'double-bass'] as const) {
            expect(content.stringSectionState(instrumentId)).toEqual(
                levain.createLevainTemplateDeviceState(instrumentId)
            );
        }
        expect(content.toasterDeviceState).toBe(toaster.createDefaultToasterDeviceState);
        expect(content.toasterDeviceState()).toEqual(toaster.createDefaultToasterDeviceState());
        expect(content.toasterDeviceState()).not.toBe(content.toasterDeviceState());
        expect(content.toasterPadNames).toBe(toaster.getAuthoredDefaultPadNames);
        expect(content.toasterPadNames()).toEqual(toaster.getAuthoredDefaultPadNames());
        expect(content.toasterPadNames()).not.toBe(content.toasterPadNames());
        expect(content.defaultPadNames).toBe(toaster.getDefaultPadNames);
        const padNames = content.defaultPadNames();
        expect(padNames.length).toBeGreaterThan(0);
        expect(padNames).toEqual(toaster.getDefaultPadNames());
        expect(content.defaultPadNames()).not.toBe(padNames);
    });

    it("reads a kit's stored voices exactly as Toaster's own metadata read does", () => {
        const { project, toaster } = modules;

        expect(project.storedDrumVoices.read('spec').voicesOf).toBe(toaster.getStoredDrumVoiceMetadata);
        expect(project.storedDrumVoices.read('spec').voicesOf(undefined)).toEqual({ status: 'unknown' });
    });

    it("sounds notes through Synth's own built-in synth and drum synth voices", () => {
        const { audioEngine, synth } = modules;
        const voice = audioEngine.builtinSynthVoice.read('spec');

        expect(voice.scheduleAutomatedNote).toBe(synth.scheduleAutomatedNote);
        expect(voice.scheduleNote).toBe(synth.scheduleNote);
        expect(voice.scheduleNoteOffline).toBe(synth.scheduleNoteOffline);
        expect(voice.scheduleKitNote).toBe(synth.scheduleKitNote);
        expect(voice.scheduleDrumKitNote).toBe(synth.scheduleDrumKitNote);
        expect(voice.getDrumKitDefByIndex).toBe(synth.getDrumKitDefByIndex);
        expect(voice.getSynthParamsFromDevices).toBe(synth.getSynthParamsFromDevices);
    });

    it('treats a repeated registration as a no-op', () => {
        const { arrangement, arrangementPorts, audioEngine, transport, midi, project, app } = modules;
        const vocabulary = audioEngine.nativeBodyVocabularyRegistry.read('spec', 'fermenter');
        const writer = transport.deviceRuntimeParameterWriters.read('spec', 'fermenter');
        const sources = arrangement.deviceFactoryPresetSources.read('spec');
        const processor = transport.liveMidiProcessor.read('spec');
        const participants = transport.notePanicParticipants.read('spec');
        const swing = transport.kitSwing.read('spec');
        const tracking = audioEngine.engineAttachmentTracking.read('spec');
        const model = audioEngine.neuralModelContent.read('spec');
        const calibration = midi.velocityCalibration.read('spec');
        const articulation = midi.articulationIdResolvers.read('spec', 'levain');
        const rackReader = project.rackProcessorReader.read('spec');
        const authoring = project.templateArpeggiatorAuthoring.read('spec');
        const content = project.templateDeviceContent.read('spec');
        const voices = project.storedDrumVoices.read('spec');
        const synthVoice = audioEngine.builtinSynthVoice.read('spec');
        const bacteriaProjection = arrangementPorts.bacteriaModAssignmentsProjectionPort.read('spec');

        expect(() => app.registerDeviceEnginePorts()).not.toThrow();

        expect(audioEngine.nativeBodyVocabularyRegistry.read('spec', 'fermenter')).toBe(vocabulary);
        expect(transport.deviceRuntimeParameterWriters.read('spec', 'fermenter')).toBe(writer);
        expect(arrangement.deviceFactoryPresetSources.read('spec')).toEqual(sources);
        expect(transport.liveMidiProcessor.read('spec')).toBe(processor);
        expect(transport.notePanicParticipants.read('spec')).toBe(participants);
        expect(transport.kitSwing.read('spec')).toBe(swing);
        expect(audioEngine.engineAttachmentTracking.read('spec')).toBe(tracking);
        expect(audioEngine.neuralModelContent.read('spec')).toBe(model);
        expect(midi.velocityCalibration.read('spec')).toBe(calibration);
        expect(midi.articulationIdResolvers.read('spec', 'levain')).toBe(articulation);
        expect(project.rackProcessorReader.read('spec')).toBe(rackReader);
        expect(project.templateArpeggiatorAuthoring.read('spec')).toBe(authoring);
        expect(project.templateDeviceContent.read('spec')).toBe(content);
        expect(project.storedDrumVoices.read('spec')).toBe(voices);
        expect(audioEngine.builtinSynthVoice.read('spec')).toBe(synthVoice);
        expect(arrangementPorts.bacteriaModAssignmentsProjectionPort.read('spec')).toBe(bacteriaProjection);
    });

    it('refuses a registration that differs from the registered one', () => {
        const { arrangement, arrangementPorts, audioEngine, transport, fermenter } = modules;

        expect(() =>
            audioEngine.nativeBodyVocabularyRegistry.configure({
                fermenter: {
                    parameterName: (paramId) => paramId,
                    projectPatch: () => ({}),
                    addressesParameter: () => true,
                },
            })
        ).toThrow(/vocabulary for 'fermenter' differs/);
        expect(() =>
            transport.deviceRuntimeParameterWriters.configure({
                fermenter: {
                    write: fermenter.applyFermenterRuntimeParam,
                    engineParameterName: (paramId) => paramId,
                },
            })
        ).toThrow(/writer for 'fermenter' differs/);
        expect(() =>
            arrangement.deviceFactoryPresetSources.configure([
                { module: 'Fermenter', presets: fermenter.getFermenterFactoryPresets },
            ])
        ).toThrow(/source 'Fermenter' differs/);
        expect(() => arrangementPorts.bacteriaModAssignmentsProjectionPort.configure(() => null)).toThrow(
            /bacteriaModAssignmentsProjectionPort\.configure: .*differs/
        );
        expect(arrangementPorts.bacteriaModAssignmentsProjectionPort.read('spec')).toBe(
            modules.bacteria.resolveNativeBacteriaModAssignments
        );
        expect(() =>
            audioEngine.engineParameterAdmissionRegistry.configure({
                fermenter: () => ({}),
            })
        ).toThrow(/admission for 'fermenter' differs/);
    });

    it('refuses a MIDI, panic, swing, attachment or model registration that differs from the registered one', () => {
        const { audioEngine, transport, midi, yeast, crumbs } = modules;
        const processor = transport.liveMidiProcessor.read('spec');
        const tracking = audioEngine.engineAttachmentTracking.read('spec');

        expect(() =>
            transport.liveMidiProcessor.configure({
                processBlock: yeast.processYeastMidi,
                readRackProcessors: () => [],
                acceptPreparedOutputNotes: () => {},
            })
        ).toThrow(/liveMidiProcessor\.configure: .*differs/);
        expect(() =>
            transport.notePanicParticipants.configure({
                settleGeneratedNotes: yeast.yeastPanic,
                voiceReleases: [],
            })
        ).toThrow(/notePanicParticipants\.configure: .*differ/);
        expect(() =>
            transport.notePanicParticipants.configure({
                settleGeneratedNotes: yeast.yeastPanic,
                voiceReleases: [crumbs.panicCrumbs, crumbs.panicCrumbs],
            })
        ).toThrow(/notePanicParticipants\.configure: .*differ/);
        expect(() => transport.kitSwing.configure({ currentSwing: () => 0 })).toThrow(/kitSwing\.configure: .*differs/);
        expect(() =>
            audioEngine.engineAttachmentTracking.configure({ ...tracking, retractEveryAttachment: () => undefined })
        ).toThrow(/engineAttachmentTracking\.configure: .*differs/);
        expect(() => audioEngine.neuralModelContent.configure({ modelContent: () => undefined })).toThrow(
            /neuralModelContent\.configure: .*differs/
        );
        expect(() => midi.velocityCalibration.configure({ calibratedVelocity: () => null })).toThrow(
            /velocityCalibration\.configure: .*differs/
        );
        expect(() => midi.articulationIdResolvers.configure({ levain: () => null })).toThrow(
            /resolver for 'levain' differs/
        );

        expect(transport.liveMidiProcessor.read('spec')).toBe(processor);
        expect(audioEngine.engineAttachmentTracking.read('spec')).toBe(tracking);
    });

    it('refuses a built-in synth voice registration that differs from the registered one', () => {
        const { audioEngine } = modules;
        const voice = audioEngine.builtinSynthVoice.read('spec');

        expect(() => audioEngine.builtinSynthVoice.configure({ ...voice, getDrumKitDefByIndex: () => null })).toThrow(
            /builtinSynthVoice\.configure: .*differs/
        );
        expect(() =>
            audioEngine.builtinSynthVoice.configure({
                ...voice,
                scheduleAutomatedNote: voice.scheduleAutomatedNote.bind(voice),
            })
        ).toThrow(/builtinSynthVoice\.configure: .*differs/);
        expect(audioEngine.builtinSynthVoice.read('spec')).toBe(voice);
    });

    it('refuses a project save, template or track-role registration that differs from the registered one', () => {
        const { project } = modules;
        const authoring = project.templateArpeggiatorAuthoring.read('spec');
        const content = project.templateDeviceContent.read('spec');

        expect(() => project.rackProcessorReader.configure({ readProcessors: () => [] })).toThrow(
            /rackProcessorReader\.configure: .*differs/
        );
        expect(() =>
            project.templateArpeggiatorAuthoring.configure({ ...authoring, focusRack: () => undefined })
        ).toThrow(/templateArpeggiatorAuthoring\.configure: .*differs/);
        expect(() => project.templateDeviceContent.configure({ ...content, defaultPadNames: () => [] })).toThrow(
            /templateDeviceContent\.configure: .*differs/
        );
        expect(() => project.templateDeviceContent.configure({ ...content, toasterPadNames: () => [] })).toThrow(
            /templateDeviceContent\.configure: .*differs/
        );
        expect(() =>
            project.templateDeviceContent.configure({
                ...content,
                toasterDeviceState: () => ({ version: 0, data: {} }),
            })
        ).toThrow(/templateDeviceContent\.configure: .*differs/);
        expect(() => project.storedDrumVoices.configure({ voicesOf: () => ({ status: 'unknown' }) })).toThrow(
            /storedDrumVoices\.configure: .*differs/
        );

        expect(project.templateArpeggiatorAuthoring.read('spec')).toBe(authoring);
        expect(project.templateDeviceContent.read('spec')).toBe(content);
    });
});

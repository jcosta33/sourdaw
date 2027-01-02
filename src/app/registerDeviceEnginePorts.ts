import { bacteriaModAssignmentsProjectionPort } from '#/modules/Arrangement/ports';
import { deviceFactoryPresetSources, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import { nativeCrumbsParamWriter } from '#/modules/AudioEngine/ports';
import {
    applyRuntimeGrinderPreset,
    builtinSynthVoice,
    createAudioEngine,
    engineAttachmentTracking,
    engineParameterAdmissionRegistry,
    nativeBodyVocabularyRegistry,
    neuralModelContent,
    registerAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { automationDeviceBaseValuePort } from '#/modules/Automation/ports';
import { readAppliedModulationValue } from '#/modules/Automation/useCases';
import {
    bacteriaParameterPersistencePort,
    readBacteriaEngineParameterValues,
    resolveNativeBacteriaModAssignments,
} from '#/modules/Bacteria/useCases';
import { readAttachedCrumbsInstanceIds } from '#/modules/Crumbs/stores';
import {
    markCrumbsEngineAttached,
    panicCrumbs,
    readCrumbsAutomationParameterValues,
    retractEveryCrumbsEngineAttachment,
    writeNativeCrumbsParam,
} from '#/modules/Crumbs/useCases';
import { crustParameterPersistencePort } from '#/modules/Crust/useCases';
import {
    applyFermenterRuntimeParam,
    FERMENTER_PARAMS,
    getFermenterFactoryPresets,
    mapFermenterParamToDspParam,
    mapFermenterPatchToDspPatch,
    readFermenterAutomationParameterValues,
    readFermenterEngineParameterValues,
} from '#/modules/Fermenter/useCases';
import { glutenParameterPersistencePort } from '#/modules/Gluten/useCases';
import { applyVelocityCurve, createGrandBouleStore } from '#/modules/GrandBoule/stores';
import { readGrinderNeuralModelContent } from '#/modules/Grinder/stores';
import {
    applyRectifierHeavyRuntime,
    grinderFactoryPresetRuntimePort,
    grinderParameterPersistencePort,
} from '#/modules/Grinder/useCases';
import {
    createLevainTemplateDeviceState,
    getLevainArticulationId,
    levainParameterPersistencePort,
} from '#/modules/Levain/useCases';
import { articulationIdResolvers, velocityCalibration } from '#/modules/MIDI/useCases';
import {
    rackProcessorReader,
    storedDrumVoices,
    templateArpeggiatorAuthoring,
    templateDeviceContent,
} from '#/modules/Project/useCases';
import {
    getDrumKitDefByIndex,
    getSynthParamsFromDevices,
    scheduleAutomatedNote,
    scheduleDrumKitNote,
    scheduleKitNote,
    scheduleNote,
    scheduleNoteOffline,
} from '#/modules/Synth/useCases';
import { toasterStore } from '#/modules/Toaster/stores';
import {
    createDefaultToasterDeviceState,
    getAuthoredDefaultPadNames,
    getDefaultPadNames,
    getStoredDrumVoiceMetadata,
} from '#/modules/Toaster/useCases';
import {
    deviceRuntimeParameterWriters,
    kitSwing,
    liveMidiProcessor,
    notePanicParticipants,
    readAppliedAutomationValue,
} from '#/modules/Transport/useCases';
import { readYeastRack, setActiveYeastDevice } from '#/modules/Yeast/stores';
import {
    acceptYeastPreparedOutputNotes,
    addYeastProcessor,
    processYeastMidi,
    setYeastProcessorParam,
    yeastPanic,
} from '#/modules/Yeast/useCases';

type DeviceEnginePorts = {
    nativeBodyVocabularies: Parameters<typeof nativeBodyVocabularyRegistry.configure>[0];
    engineParameterAdmissions: Parameters<typeof engineParameterAdmissionRegistry.configure>[0];
    runtimeParameterWriters: Parameters<typeof deviceRuntimeParameterWriters.configure>[0];
    factoryPresetSources: Parameters<typeof deviceFactoryPresetSources.configure>[0];
    liveMidiProcessor: Parameters<typeof liveMidiProcessor.configure>[0];
    notePanicParticipants: Parameters<typeof notePanicParticipants.configure>[0];
    kitSwing: Parameters<typeof kitSwing.configure>[0];
    engineAttachmentTracking: Parameters<typeof engineAttachmentTracking.configure>[0];
    neuralModelContent: Parameters<typeof neuralModelContent.configure>[0];
    velocityCalibration: Parameters<typeof velocityCalibration.configure>[0];
    articulationIdResolvers: Parameters<typeof articulationIdResolvers.configure>[0];
    rackProcessorReader: Parameters<typeof rackProcessorReader.configure>[0];
    templateArpeggiatorAuthoring: Parameters<typeof templateArpeggiatorAuthoring.configure>[0];
    templateDeviceContent: Parameters<typeof templateDeviceContent.configure>[0];
    storedDrumVoices: Parameters<typeof storedDrumVoices.configure>[0];
    builtinSynthVoice: Parameters<typeof builtinSynthVoice.configure>[0];
};

let productionPorts: DeviceEnginePorts | null = null;
let productionEngine: ReturnType<typeof createAudioEngine> | null = null;

// A template names the device whose rack it writes, as the panel does, so the write never depends on which
// rack is active. The template still pins that device while it writes, which keeps a device that is not yet
// in the track store addressable.
function addTemplateArpeggiator(deviceId: string, type: 'arpeggiator', processorId: string, name: string): void {
    addYeastProcessor(deviceId, type, { processorId, name });
}

async function setTemplateArpeggiatorParam(
    deviceId: string,
    processorId: string,
    name: string,
    value: number
): Promise<void> {
    await setYeastProcessorParam(deviceId, processorId, { name, value });
}

function buildProductionPorts(): DeviceEnginePorts {
    // Macro slots (`macro0`..`macro7`) are deliberately absent: project truth
    // stores them as one `macros` array, not as individually keyed values, so
    // no lane parameter id ever resolves to one.
    const fermenterParamIds: ReadonlySet<string> = new Set(FERMENTER_PARAMS.map((param) => param.id));
    return {
        nativeBodyVocabularies: {
            fermenter: {
                parameterName: (paramId) => mapFermenterParamToDspParam({ paramId }),
                projectPatch: (values) => mapFermenterPatchToDspPatch({ patch: values }),
                addressesParameter: (paramId) => fermenterParamIds.has(paramId),
            },
        },
        engineParameterAdmissions: {
            fermenter: readFermenterEngineParameterValues,
            bacteria: readBacteriaEngineParameterValues,
        },
        runtimeParameterWriters: {
            fermenter: {
                write: applyFermenterRuntimeParam,
                engineParameterName: (paramId) => mapFermenterParamToDspParam({ paramId }),
            },
        },
        factoryPresetSources: [{ module: 'Fermenter', presets: getFermenterFactoryPresets }],
        liveMidiProcessor: {
            processBlock: processYeastMidi,
            readRackProcessors: (rackId) => readYeastRack(rackId).processors,
            acceptPreparedOutputNotes: acceptYeastPreparedOutputNotes,
        },
        notePanicParticipants: {
            settleGeneratedNotes: yeastPanic,
            voiceReleases: [panicCrumbs],
        },
        kitSwing: {
            currentSwing: (deviceId) => toasterStore.value?.[deviceId]?.kit.swing,
        },
        engineAttachmentTracking: {
            markAttached: (instanceId) => markCrumbsEngineAttached({ instanceId }),
            readAttachedInstanceIds: readAttachedCrumbsInstanceIds,
            retractEveryAttachment: retractEveryCrumbsEngineAttachment,
        },
        neuralModelContent: { modelContent: readGrinderNeuralModelContent },
        velocityCalibration: {
            calibratedVelocity: (deviceId, velocity) => {
                const calibration = createGrandBouleStore(deviceId).value?.midiCalibration;
                return calibration ? applyVelocityCurve(velocity, calibration) : null;
            },
        },
        articulationIdResolvers: { levain: getLevainArticulationId },
        rackProcessorReader: {
            readProcessors: (deviceId) => readYeastRack(deviceId).processors,
        },
        templateArpeggiatorAuthoring: {
            focusRack: setActiveYeastDevice,
            addProcessor: addTemplateArpeggiator,
            setProcessorParam: setTemplateArpeggiatorParam,
        },
        templateDeviceContent: {
            stringSectionState: createLevainTemplateDeviceState,
            toasterDeviceState: createDefaultToasterDeviceState,
            toasterPadNames: getAuthoredDefaultPadNames,
            defaultPadNames: getDefaultPadNames,
        },
        storedDrumVoices: { voicesOf: getStoredDrumVoiceMetadata },
        builtinSynthVoice: {
            scheduleAutomatedNote,
            scheduleNote,
            scheduleNoteOffline,
            scheduleKitNote,
            scheduleDrumKitNote,
            getDrumKitDefByIndex,
            getSynthParamsFromDevices,
        },
    };
}

/**
 * Engine and core modules may not import a device module, so the device
 * modules' parameter vocabularies, runtime writes, factory presets, MIDI
 * processing, note releases, live state, saved racks, template content,
 * stored kit voices and the built-in synth and drum synth voices reach them
 * through ports this composition root fills. Called by `bootstrapApplication`
 * and by the app entry point before it first renders `App`, because the entry
 * point loads the two independently and the preset browser can render before
 * bootstrap has run; registering the same ports twice is a no-op. It also
 * builds the audio engine, once, and registers it on `AudioEngineToken`, the
 * engine's only holder.
 */
export function registerDeviceEnginePorts(): void {
    productionEngine ??= createAudioEngine();
    registerAudioEngine(productionEngine);
    productionPorts ??= buildProductionPorts();
    nativeBodyVocabularyRegistry.configure(productionPorts.nativeBodyVocabularies);
    engineParameterAdmissionRegistry.configure(productionPorts.engineParameterAdmissions, {
        fermenter: readFermenterAutomationParameterValues,
        'builtin-crumbs': readCrumbsAutomationParameterValues,
    });
    automationDeviceBaseValuePort.configure(
        (device, paramId) => engineParameterAdmissionRegistry.resolveAutomation(device)?.[paramId]
    );
    deviceRuntimeParameterWriters.configure(productionPorts.runtimeParameterWriters);
    nativeCrumbsParamWriter.configure(writeNativeCrumbsParam);
    deviceFactoryPresetSources.configure(productionPorts.factoryPresetSources);
    liveMidiProcessor.configure(productionPorts.liveMidiProcessor);
    notePanicParticipants.configure(productionPorts.notePanicParticipants);
    kitSwing.configure(productionPorts.kitSwing);
    engineAttachmentTracking.configure(productionPorts.engineAttachmentTracking);
    neuralModelContent.configure(productionPorts.neuralModelContent);
    velocityCalibration.configure(productionPorts.velocityCalibration);
    articulationIdResolvers.configure(productionPorts.articulationIdResolvers);
    rackProcessorReader.configure(productionPorts.rackProcessorReader);
    templateArpeggiatorAuthoring.configure(productionPorts.templateArpeggiatorAuthoring);
    templateDeviceContent.configure(productionPorts.templateDeviceContent);
    storedDrumVoices.configure(productionPorts.storedDrumVoices);
    builtinSynthVoice.configure(productionPorts.builtinSynthVoice);
    bacteriaModAssignmentsProjectionPort.configure(resolveNativeBacteriaModAssignments);
    bacteriaParameterPersistencePort.configure(persistBridgedDeviceParameter);
    crustParameterPersistencePort.configure(persistBridgedDeviceParameter);
    glutenParameterPersistencePort.configure(persistBridgedDeviceParameter);
    grinderParameterPersistencePort.configure(persistBridgedDeviceParameter);
    levainParameterPersistencePort.configure(persistBridgedDeviceParameter);
    grinderFactoryPresetRuntimePort.setEffect(syncGrinderPreset);
}

function syncGrinderPreset(payload: Parameters<typeof applyRectifierHeavyRuntime>[0]): void {
    void applyRectifierHeavyRuntime(payload, {
        play: applyRuntimeGrinderPreset,
        readEffectiveValue: (trackId, deviceId, parameterId) =>
            readAppliedModulationValue(trackId, deviceId, parameterId) ??
            readAppliedAutomationValue(deviceId, parameterId)?.value,
    });
}

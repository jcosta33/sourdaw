// E2E-only input of the SAME build as the app. Direct namespace exports keep
// the App's stores, handlers, inspection provider and audio cache identities.
export * as arrangement from '../../src/modules/Arrangement/stores';
export * as midi from '../../src/modules/MIDI/stores';
export * as automation from '../../src/modules/Automation/stores';
export * as project from '../../src/modules/Project/stores';
export * as crdt from '../../src/modules/CrdtDocument/useCases';
export * as audio from '../../src/modules/AudioEngine/useCases';
export * as command from '../../src/modules/Command/useCases';
export * as yeast from '../../src/modules/Yeast/stores';
export * as toaster from '../../src/modules/Toaster/stores';
export * as collaboration from '../../src/modules/Collaboration/useCases';
export * as transport from '../../src/modules/Transport/stores';
export * as collaborationStores from '../../src/modules/Collaboration/stores';
export { resizeMidiNote } from '../../src/modules/MIDI/useCases';
export {
    buildProjectData,
    applyImportedProjectData,
    getDurableProjectOwnerId,
} from '../../src/modules/Project/useCases';

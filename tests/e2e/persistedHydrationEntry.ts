// E2E-only input of the SAME build as index.html. Direct namespace exports keep
// the App's stores, handlers, inspection provider and audio cache identities.
export * as arrangement from '../../src/modules/Arrangement/stores';
export { runtimeGraphTopology } from '../../src/modules/Arrangement/useCases';
export * as midi from '../../src/modules/MIDI/stores';
export * as automation from '../../src/modules/Automation/stores';
export * as project from '../../src/modules/Project/stores';
export { projectDirectoryBinding } from '../../src/modules/Project/repositories/project/projectDirectoryBinding';
export * as crdt from '../../src/modules/CrdtDocument/useCases';
export * as inspection from '../../src/modules/CrdtDocument/useCases/agentProjectInspectionPort';
export * as audio from '../../src/modules/AudioEngine/useCases';
export * as command from '../../src/modules/Command/useCases';
export * as yeast from '../../src/modules/Yeast/stores';
export * as toaster from '../../src/modules/Toaster/stores';
export * as collaboration from '../../src/modules/Collaboration/useCases';
export * as transport from '../../src/modules/Transport/stores';
export * as collaborationStores from '../../src/modules/Collaboration/stores';

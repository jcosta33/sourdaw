// Public contract surface for cross-module use-case access.
// Re-exports only from files within this folder.

export { completeMidiLearn } from './midiLearn/completeMidiLearn';
export { handleMidiMessage } from './midiLearn/handleMidiMessage';
export { getMidiLearnState } from './getMidiLearnState';
export { migrateLegacyFermenterMidiMappings } from './migrateLegacyFermenterMidiMappings';
export { restoreMidiLearnSnapshot } from './restoreMidiLearnSnapshot';

export { setMidiLearnDependencies } from './midiLearn/midiLearnDependencies';

export { exportHardwareMappings } from './hardware/exportHardwareMappings';
export { importHardwareMappings } from './hardware/importHardwareMappings';
export { matchControllerProfile } from './matchControllerProfile';

export { getControlSurfaceHandlers } from './getControlSurfaceHandlers';

export { createMappedDeviceParameterCoordinator } from './midiLearn/createMappedDeviceParameterCoordinator';

/**
 * Preset action registry.
 *
 * Assembles the category implementations into `PRESET_ACTIONS` and exposes the shared
 * preset context, action and category types.
 */

import { clipPresets } from './Presets/Clip';
import { devicePresets } from './Presets/Device';
import { filePresets, collaborationPresets } from './Presets/FileAndCollaboration';
import { midiPresets } from './Presets/Midi';
import { mixPresets, automationPresets } from './Presets/MixAndAutomation';
import { trackPresets } from './Presets/Track';
import { transportPresets } from './Presets/Transport';
import { workspacePresets } from './Presets/Workspace';

export type { PresetContext, PresetAction, PresetCategory } from './Presets/Types';

export const PRESET_ACTIONS = [
    ...transportPresets,
    ...trackPresets,
    ...devicePresets,
    ...clipPresets,
    ...midiPresets,
    ...workspacePresets,
    ...mixPresets,
    ...automationPresets,
    ...filePresets,
    ...collaborationPresets,
] as const;

export const CATEGORY_ORDER = [
    'Transport',
    'Track',
    'Clip',
    'MIDI',
    'Device',
    'Workspace',
    'Mix',
    'Automation',
    'File',
    'Collaboration',
] as const;

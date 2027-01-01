import { isLoopStationPadDefinitionId, isLoopStationPlayPadDefinitionId } from '../../../models/LoopStationPadShortcut';
import { canonicalShortcutKey, parseShortcutCombo } from '../../../models/ShortcutCombo';

import type { ShortcutAction, ShortcutDefinition } from '../../../stores/shortcutStore';
import type { KeyDescriptor } from './keyDescriptor';

// Held keys re-fire keydown with `repeat: true`. Toggles and one-shots must
// not re-execute, but zoom step commands are meant to keep firing while held.
const REPEATABLE_ON_HOLD_SHORTCUT_IDS = new Set([
    'view.zoomIn',
    'view.zoomOut',
    'view.zoomTracksVerticalIn',
    'view.zoomTracksVerticalOut',
]);

// A focused note editor owns the keyboard for its own content, so only
// shortcuts that act independently of the arrangement behind it are admitted:
// transport, undo/redo, project-level dialogs and workspace panel toggles.
// Everything else (clip clipboard, track creation, selection, time-range and
// zoom commands, tool keys, marker/seek keys) would act on the arrangement from
// inside the editor. `transport.stopPlayback` is excluded on purpose: Escape and
// Enter belong to the note editor, and stopPlayback also clears the arrangement
// clip selection.
const NOTE_EDITOR_SHORTCUT_IDS = new Set([
    'transport.togglePlayback',
    'transport.panicAllNotes',
    'transport.toggleMetronome',
    'transport.toggleRecording',
    'transport.toggleLoop',
    'editing.undo',
    'editing.redo',
    'project.saveProject',
    'project.openExportDialog',
    'project.openPreferencesDialog',
    'workspace.toggleCommandPalette',
    'workspace.toggleSidebar',
    'workspace.toggleInspector',
    'workspace.toggleMixer',
    'workspace.toggleChatPanel',
    'workspace.toggleTrackList',
    'workspace.toggleVirtualKeyboard',
    'workspace.showAutomationPanel',
]);

type ShortcutResolution =
    { kind: 'execute'; action: ShortcutAction } | { kind: 'consume' } | { kind: 'stop' } | { kind: 'fallthrough' };

function matches(desc: KeyDescriptor, keys: string[]): boolean {
    const pressedKey = canonicalShortcutKey(desc.key);
    return keys.some((key) => {
        const combo = parseShortcutCombo(key);
        return (
            combo !== null &&
            combo.key === pressedKey &&
            combo.mod === desc.mod &&
            combo.shift === desc.shift &&
            combo.alt === desc.alt
        );
    });
}

/**
 * Definitions in the order a keypress resolves them; the first match wins.
 * Armed Loop Station is a performance mode (Ableton's computer-keyboard pads):
 * its pads take every key they share with a global binding (R records, M is
 * the metronome, N and Shift+N add tracks, F and Shift+F zoom, A cycles
 * automation, G leads the AI chord), so they resolve first. Unarmed, the
 * shipped order stands.
 */
function dispatchOrder(definitions: ShortcutDefinition[], loopStationArmed: boolean): ShortcutDefinition[] {
    if (!loopStationArmed) {
        return definitions;
    }
    const pads = definitions.filter((definition) => isLoopStationPadDefinitionId(definition.id));
    const rest = definitions.filter((definition) => !isLoopStationPadDefinitionId(definition.id));
    return [...pads, ...rest];
}

function admitsDefinition(
    definition: ShortcutDefinition,
    keyTarget: KeyDescriptor['keyTarget'],
    loopStationArmed: boolean
): boolean {
    // Some shortcuts (like Cmd+K) should work even in inputs
    const allowedInInput = definition.id === 'workspace.toggleCommandPalette';
    if (keyTarget === 'textEntry' && !allowedInInput) {
        return false;
    }
    if (
        keyTarget === 'deviceEditor' &&
        !allowedInInput &&
        definition.id !== 'editing.undo' &&
        definition.id !== 'editing.redo' &&
        definition.id !== 'arrangement.loopFromSelection'
    ) {
        return false;
    }
    if (keyTarget === 'noteEditor' && !NOTE_EDITOR_SHORTCUT_IDS.has(definition.id)) {
        return false;
    }
    // Play pads take unmodified letter and digit keys that transport,
    // track and tool bindings also use, so they fire only while the
    // Loop Station is armed. Record pads fire armed or not; unarmed,
    // a global binding on the same Shift combo (Shift+N adds an
    // audio track) resolves first by definition order.
    if (isLoopStationPlayPadDefinitionId(definition.id) && !loopStationArmed) {
        return false;
    }
    return true;
}

const TOP_ROW_PAD_DIGITS: ReadonlyMap<string, string> = new Map([
    ['Digit1', '1'],
    ['Digit2', '2'],
    ['Digit3', '3'],
    ['Digit4', '4'],
    ['Digit5', '5'],
    ['Digit6', '6'],
    ['Digit7', '7'],
    ['Digit8', '8'],
]);

function topRowDigitForCode(code: string | undefined): string | null {
    return code === undefined ? null : (TOP_ROW_PAD_DIGITS.get(code) ?? null);
}

function matchesTopRowDigitPad(
    desc: KeyDescriptor,
    definition: ShortcutDefinition,
    customMappings: Record<string, string[]>
): boolean {
    if (!isLoopStationPadDefinitionId(definition.id)) {
        return false;
    }
    const digit = topRowDigitForCode(desc.code);
    if (digit === null) {
        return false;
    }
    const effectiveKeys = customMappings[definition.id] ?? definition.defaultKeys;
    const candidate = { ...desc, key: digit };
    return matches(candidate, definition.defaultKeys) && matches(candidate, effectiveKeys);
}

function definitionMatches(
    desc: KeyDescriptor,
    definition: ShortcutDefinition,
    customMappings: Record<string, string[]>
): boolean {
    const keys = customMappings[definition.id] ?? definition.defaultKeys;
    return matches(desc, keys) || matchesTopRowDigitPad(desc, definition, customMappings);
}

export function resolveShortcut(
    desc: KeyDescriptor,
    definitions: ShortcutDefinition[],
    customMappings: Record<string, string[]>,
    loopStationArmed: boolean
): ShortcutResolution {
    for (const def of dispatchOrder(definitions, loopStationArmed)) {
        if (!definitionMatches(desc, def, customMappings)) {
            continue;
        }
        if (!admitsDefinition(def, desc.keyTarget, loopStationArmed)) {
            continue;
        }
        if (desc.blocksSelectionDeletion && def.id === 'editing.deleteSelection') {
            return { kind: 'stop' };
        }
        if (desc.repeat && !REPEATABLE_ON_HOLD_SHORTCUT_IDS.has(def.id)) {
            return { kind: 'consume' };
        }
        return { kind: 'execute', action: def.action };
    }

    // All remaining shortcuts are blocked in input fields — the
    // one exception (`mod+k` → command palette) already matched
    // above via its `allowedInInput` flag — and in note editors, whose
    // admitted shortcuts, like the device editor's, are all definitions.
    if (desc.keyTarget !== 'workspace') {
        return { kind: 'stop' };
    }

    return { kind: 'fallthrough' };
}

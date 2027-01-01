/**
 * Where the key was pressed: the workspace at large, a text-entry surface that
 * consumes typed characters, a note editor, or a floating device editor.
 */
export type KeyTarget = 'workspace' | 'textEntry' | 'noteEditor' | 'deviceEditor';

export type KeyDescriptor = {
    /**
     * The key a shortcut combo names, as `resolveShortcutKey` derives it from
     * the event: the physical key's unmodified character when Alt, or Shift on
     * a non-letter, changed the produced character. Never the raw
     * `KeyboardEvent.key` (Option+D reports `∂`).
     */
    key: string;
    /**
     * Physical `KeyboardEvent.code`, used for layout-independent Loop Station
     * top-row digit pads (`Digit1`..`Digit8`).
     */
    code?: string;
    mod: boolean;
    shift: boolean;
    alt: boolean;
    repeat: boolean;
    keyTarget: KeyTarget;
    blocksSelectionDeletion?: boolean;
};

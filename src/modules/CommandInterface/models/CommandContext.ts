/** The lane a palette automation command would change, or why there is none. */
export type AutomationCommandTarget =
    | { readonly status: 'available'; readonly laneId: string }
    | {
          readonly status: 'unavailable';
          readonly reason:
              | 'Select a track first.'
              | 'Create an automation lane on the selected track first.'
              | 'Expand only the automation lane you want to change.'
              | 'Turn off Inline automation and expand only the lane you want to change.';
      };

/** Immutable read model for palette availability; never mutation authority. */
export type CommandContext = {
    readonly selectedClipId: string | null;
    readonly selectedClipIds: readonly string[];
    readonly selectedClipType: 'audio' | 'midi' | null;
    readonly automationTarget: AutomationCommandTarget;
};

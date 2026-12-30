type CommandPaletteLabels = {
    title: string;
    exportAudio: string;
};

let registeredLabels: CommandPaletteLabels | null = null;

/**
 * AiRuntime may not import CommandInterface, which owns the command palette, so the
 * composition root fills this from CommandInterface's contract surface.
 */
export const commandPaletteLabelsPort = {
    configure(labels: CommandPaletteLabels): void {
        registeredLabels = labels;
    },
    /** Reading before registration throws: an answer would otherwise name controls the app does not show. */
    read(caller: string): CommandPaletteLabels {
        if (registeredLabels === null) {
            throw new Error(
                `${caller}: the command palette labels are not registered; call registerSupportingServicePorts() from #/app/registerSupportingServicePorts (bootstrap does this)`
            );
        }
        return registeredLabels;
    },
};

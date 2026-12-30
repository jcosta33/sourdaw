import { commandPaletteLabelsPort } from '#/modules/AiRuntime/ports';
import { COMMAND_PALETTE_LABELS } from '#/modules/CommandInterface/useCases';

export const fillCommandPaletteLabelsPort = (): void => {
    commandPaletteLabelsPort.configure(COMMAND_PALETTE_LABELS);
};

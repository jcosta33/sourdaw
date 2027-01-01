import { executeUserUndo } from '#/modules/Command/useCases';

export function undoLastAction(): void {
    void executeUserUndo();
}

type Opening = { promise: Promise<boolean>; resolve: (ready: boolean) => void };
const openings = new Map<string, Opening>();

export function beginNativeOpening(id: string): Opening {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const opening = { promise, resolve };
    openings.set(id, opening);
    return opening;
}

export function finishNativeOpening(id: string, opening: Opening, ready: boolean): void {
    if (openings.get(id) === opening) {
        openings.delete(id);
    }
    opening.resolve(ready);
}

export function currentNativeOpening(id: string): Promise<boolean> | undefined {
    return openings.get(id)?.promise;
}

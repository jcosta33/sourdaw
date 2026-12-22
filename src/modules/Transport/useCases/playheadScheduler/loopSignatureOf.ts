export function loopSignatureOf(state: { isLooping: boolean; loopStart: number; loopEnd: number }): string {
    return `${state.isLooping ? 1 : 0}:${state.loopStart}:${state.loopEnd}`;
}

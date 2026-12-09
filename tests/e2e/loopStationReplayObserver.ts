import { expect } from './e2eTest';

type ReplayPage = {
    evaluate: (read: (index: number) => boolean, index: number) => Promise<boolean>;
};

type ReplayWitnessWindow = Window & {
    __firstPassWitness?: {
        launches: { frame: number; frames: number }[];
        outputFrames: () => number;
    };
};

export async function waitForLoopReplay(page: ReplayPage, launchIndex: number): Promise<void> {
    // Two loop periods take about four seconds, plus worklet message delivery and polling.
    await expect
        .poll(
            () =>
                page.evaluate((index) => {
                    const witness = (window as ReplayWitnessWindow).__firstPassWitness;
                    const launch = witness?.launches[index];
                    return !!launch && witness.outputFrames() >= launch.frame + 2 * launch.frames;
                }, launchIndex),
            { timeout: 10_000 }
        )
        .toBe(true);
}

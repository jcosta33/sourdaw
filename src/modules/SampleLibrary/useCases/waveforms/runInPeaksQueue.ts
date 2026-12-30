const MAX_RUNNING = 2;

const waiting: (() => void)[] = [];
let running = 0;

/** Runs at most two jobs at a time, so scrolling a long list never floods the decoder. */
export async function runInPeaksQueue(job: () => Promise<void>): Promise<void> {
    if (running < MAX_RUNNING) {
        running += 1;
    } else {
        await new Promise<void>((resolve) => {
            waiting.push(resolve);
        });
    }
    try {
        await job();
    } finally {
        const next = waiting.shift();
        if (next) {
            next();
        } else {
            running -= 1;
        }
    }
}

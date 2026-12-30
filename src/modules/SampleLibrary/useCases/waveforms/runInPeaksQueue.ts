const MAX_RUNNING = 2;
/** How long a job holds its slot; longer than any read that is still going to end. */
const SLOT_TIMEOUT_MS = 60_000;

const waiting: (() => void)[] = [];
let running = 0;

/** Settles with the job, or when its time is up and the job is left to itself. */
async function holdSlot(job: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SLOT_TIMEOUT_MS);
    });
    try {
        await Promise.race([job(), expired]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Runs at most two jobs at a time, so scrolling a long list never floods the decoder. The newest waiting job
 * starts first, because its row is the one in view.
 */
export async function runInPeaksQueue(job: () => Promise<void>): Promise<void> {
    if (running < MAX_RUNNING) {
        running += 1;
    } else {
        await new Promise<void>((resolve) => {
            waiting.push(resolve);
        });
    }
    try {
        await holdSlot(job);
    } finally {
        const next = waiting.pop();
        if (next) {
            next();
        } else {
            running -= 1;
        }
    }
}

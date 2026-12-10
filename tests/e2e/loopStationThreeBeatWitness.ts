type PcmTap = { pcm: Float32Array; stamps: Int32Array };

const CALLBACK_CAPACITY = 16_384;
const CALLBACK_HEADER_SIZE = 2;
const CALLBACK_WIDTH = 12;

const PRIMARY_CHANNELS = 6;
const MIRROR_CHANNELS = 2;

const workletSource = `
    class LoopStationTapCallbacks {
        constructor(ledger) {
            this.ledger = ledger;
            this.sequence = 0;
            this.offset = 0;
        }

        begin(inputs, quantum, frontier) {
            const ledger = this.ledger;
            const sequence = ++this.sequence;
            const offset = ${CALLBACK_HEADER_SIZE} + ((sequence - 1) % ${CALLBACK_CAPACITY}) * ${CALLBACK_WIDTH};
            this.offset = offset;
            Atomics.store(ledger, offset, 0);
            Atomics.store(ledger, offset + 1, 0);
            ledger[offset + 2] = currentFrame;
            ledger[offset + 3] = quantum;
            ledger[offset + 4] = inputs[0]?.[0]?.length ?? 0;
            ledger[offset + 5] = inputs[0]?.[1]?.length ?? 0;
            ledger[offset + 6] = inputs[1]?.[0]?.length ?? 0;
            ledger[offset + 7] = inputs[1]?.[1]?.length ?? 0;
            ledger[offset + 8] = inputs[2]?.[0]?.length ?? 0;
            ledger[offset + 9] = inputs[2]?.[1]?.length ?? 0;
            ledger[offset + 10] = frontier;
            Atomics.store(ledger, offset, sequence);
            Atomics.store(ledger, 0, sequence);
            // Reserve the whole quantum before any of its slots can overwrite older PCM.
            Atomics.store(ledger, 1, currentFrame + quantum);
        }

        complete(frontier) {
            this.ledger[this.offset + 11] = frontier;
            Atomics.store(this.ledger, this.offset + 1, this.sequence);
        }
    }

    class LoopStationThreeBeatMirror extends AudioWorkletProcessor {
        constructor({ processorOptions: { mirror, callbacks } }) {
            super();
            this.mirror = mirror;
            this.callbacks = new LoopStationTapCallbacks(callbacks);
        }

        process(inputs, [[silence]]) {
            const { pcm, stamps } = this.mirror;
            const capacity = stamps.length - 1;
            const quantum = silence.length;
            this.callbacks.begin(inputs, quantum, Atomics.load(stamps, 0));
            const left = inputs[0]?.[0];
            const right = inputs[0]?.[1];
            if (left?.length === quantum && right?.length === quantum) {
                for (let i = 0; i < quantum; i++) {
                    const frame = currentFrame + i;
                    const slot = frame % capacity;
                    pcm[slot * 2] = left[i];
                    pcm[slot * 2 + 1] = right[i];
                    Atomics.store(stamps, slot + 1, frame + 1);
                }
            }
            const frontier = currentFrame + quantum;
            Atomics.store(stamps, 0, frontier);
            this.callbacks.complete(frontier);
            return true;
        }
    }

    registerProcessor('loop-station-three-beat-mirror', LoopStationThreeBeatMirror);
`;

function createCallbackLedger(): Int32Array {
    return new Int32Array(
        new SharedArrayBuffer(
            (CALLBACK_HEADER_SIZE + CALLBACK_CAPACITY * CALLBACK_WIDTH) * Int32Array.BYTES_PER_ELEMENT
        )
    );
}

function readCallback(ledger: Int32Array, sequence: number) {
    const offset = CALLBACK_HEADER_SIZE + ((sequence - 1) % CALLBACK_CAPACITY) * CALLBACK_WIDTH;
    const entrySequence = Atomics.load(ledger, offset);
    if (entrySequence !== sequence) {
        return null;
    }
    const completion = Atomics.load(ledger, offset + 1);
    const record = {
        entrySequence,
        completionSequence: completion === sequence ? completion : null,
        frame: ledger[offset + 2],
        quantum: ledger[offset + 3],
        channelLengths: {
            monitor: [ledger[offset + 4], ledger[offset + 5]],
            inlet: [ledger[offset + 6], ledger[offset + 7]],
            reference: [ledger[offset + 8], ledger[offset + 9]],
        },
        frontierBefore: ledger[offset + 10],
        frontierAfter: completion === sequence ? ledger[offset + 11] : null,
    };
    return Atomics.load(ledger, offset) === entrySequence ? record : null;
}

function readNearbyCallbacks(ledger: Int32Array, frame: number) {
    const latestSequence = Atomics.load(ledger, 0);
    const firstRetainedSequence = Math.max(1, latestSequence - CALLBACK_CAPACITY + 1);
    let next: ReturnType<typeof readCallback> = null;
    let covering: ReturnType<typeof readCallback> = null;
    let previous: ReturnType<typeof readCallback> = null;
    for (let sequence = latestSequence; sequence >= firstRetainedSequence; sequence--) {
        const record = readCallback(ledger, sequence);
        if (!record) {
            continue;
        }
        if (record.frame > frame) {
            next = record;
            continue;
        }
        if (frame < record.frame + record.quantum) {
            covering = record;
            continue;
        }
        previous = record;
        break;
    }
    return { latestSequence, firstRetainedSequence, previous, covering, next };
}

function readTapNeighborhood(tap: PcmTap, ledger: Int32Array, channels: number, frames: readonly number[]) {
    const { pcm, stamps } = tap;
    const capacity = stamps.length - 1;
    const frontierBefore = Atomics.load(stamps, 0);
    const reservedThroughBefore = Atomics.load(ledger, 1);
    const observations = frames.map((frame) => {
        const slot = frame % capacity;
        const stampBefore = Atomics.load(stamps, slot + 1);
        const raw = readRawPcm(slot * channels);
        const stampAfter = Atomics.load(stamps, slot + 1);
        return { frame, slot, expectedStamp: frame + 1, stampBefore, stampAfter, raw };
    });
    const reservedThroughAfter = Atomics.load(ledger, 1);
    const frontierAfter = Atomics.load(stamps, 0);
    const earliestRetainedFrame = Math.max(frontierAfter, reservedThroughAfter) - capacity;
    const samples = observations.map(({ raw, ...observation }) => {
        const { frame, expectedStamp, stampBefore, stampAfter } = observation;
        // The old stamp can still be present while a new quantum is writing the same slot.
        const attributable =
            stampBefore === expectedStamp &&
            stampAfter === expectedStamp &&
            frame < frontierBefore &&
            frame >= earliestRetainedFrame;
        return {
            ...observation,
            pcm: attributable ? raw : null,
            rawUnattributed: attributable ? null : raw,
        };
    });
    return { capacity, frontierBefore, frontierAfter, reservedThroughBefore, reservedThroughAfter, samples };

    function readRawPcm(offset: number) {
        const monitor = [pcm[offset], pcm[offset + 1]];
        if (channels === PRIMARY_CHANNELS) {
            return {
                monitor,
                inlet: [pcm[offset + 2], pcm[offset + 3]],
                reference: [pcm[offset + 4], pcm[offset + 5]],
            };
        }
        return { monitor };
    }
}

export function createThreeBeatWitness(capacity: number) {
    const primaryCallbacks = createCallbackLedger();
    const mirrorCallbacks = createCallbackLedger();
    const mirror: PcmTap = {
        pcm: new Float32Array(new SharedArrayBuffer(capacity * MIRROR_CHANNELS * Float32Array.BYTES_PER_ELEMENT)),
        stamps: new Int32Array(new SharedArrayBuffer((capacity + 1) * Int32Array.BYTES_PER_ELEMENT)),
    };
    return { workletSource, primaryCallbacks, connectMirror, snapshot };

    function connectMirror(context: AudioContext, monitor: AudioNode): void {
        const tap = new AudioWorkletNode(context, 'loop-station-three-beat-mirror', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 2,
            channelCountMode: 'explicit',
            processorOptions: { mirror, callbacks: mirrorCallbacks },
        });
        const silentPull = context.createGain();
        silentPull.gain.value = 0;
        tap.connect(silentPull).connect(context.destination);
        // This observer shares the monitor source and AudioContext, with its own worklet and storage.
        monitor.connect(tap);
    }

    function snapshot(primary: PcmTap, frame: number) {
        const primaryLedger = readNearbyCallbacks(primaryCallbacks, frame);
        const mirrorLedger = readNearbyCallbacks(mirrorCallbacks, frame);
        const candidates = new Set([frame - 3, frame - 2, frame - 1, frame, frame + 1, frame + 2, frame + 3]);
        for (const { previous, covering, next } of [primaryLedger, mirrorLedger]) {
            for (const callback of [previous, covering, next]) {
                if (callback) {
                    const { frame: start, quantum } = callback;
                    candidates
                        .add(start - 1)
                        .add(start)
                        .add(start + quantum - 1)
                        .add(start + quantum);
                }
            }
        }
        const candidateFrames = Array.from(candidates);
        const frames = candidateFrames.filter((candidate) => candidate >= 0).sort((a, b) => a - b);
        return {
            primary: {
                callbacks: primaryLedger,
                ...readTapNeighborhood(primary, primaryCallbacks, PRIMARY_CHANNELS, frames),
            },
            mirror: {
                callbacks: mirrorLedger,
                ...readTapNeighborhood(mirror, mirrorCallbacks, MIRROR_CHANNELS, frames),
            },
        };
    }
}

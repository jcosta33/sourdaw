export type BlockLoadMetrics = {
    blockFrames: number;
    sampleRate: number;
    budgetMs: number;
    maxBlockMs: number;
    p95BlockMs: number;
    meanBlockMs: number;
    peakLoadRatio: number;
    dropoutCount: number;
    totalBlocks: number;
};

export type ScrollSmoothnessMetrics =
    | {
          measured: true;
          fps: number;
          worstFrameMs: number;
          droppedFrames: number;
          totalFrames: number;
      }
    | {
          measured: false;
          reason: string;
      };

export type MemorySnapshot = {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
};

const FRAME_BUDGET_60HZ_MS = 1000 / 60;

function assertPositiveFinite(value: number, label: string): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${label} must be positive and finite, received ${String(value)}`);
    }
}

export function computeBlockLoadMetrics(
    blockDurationsMs: readonly number[],
    blockFrames: number,
    sampleRate: number
): BlockLoadMetrics {
    if (blockDurationsMs.length === 0) {
        throw new Error('blockDurationsMs must contain at least one duration');
    }
    if (!Number.isInteger(blockFrames) || blockFrames <= 0) {
        throw new Error(`blockFrames must be a positive integer, received ${String(blockFrames)}`);
    }
    assertPositiveFinite(sampleRate, 'sampleRate');

    const budgetMs = (blockFrames / sampleRate) * 1000;
    let maxBlockMs = 0;
    let sumMs = 0;
    let dropoutCount = 0;

    for (const durationMs of blockDurationsMs) {
        if (!Number.isFinite(durationMs) || durationMs < 0) {
            throw new Error(`block duration must be finite and non-negative, received ${String(durationMs)}`);
        }
        if (durationMs > maxBlockMs) {
            maxBlockMs = durationMs;
        }
        if (durationMs > budgetMs) {
            dropoutCount += 1;
        }
        sumMs += durationMs;
    }

    const sorted = [...blockDurationsMs].sort((left, right) => left - right);
    const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
    const p95BlockMs = sorted[p95Index] ?? maxBlockMs;
    const meanBlockMs = sumMs / blockDurationsMs.length;
    const peakLoadRatio = maxBlockMs / budgetMs;

    return {
        blockFrames,
        sampleRate,
        budgetMs,
        maxBlockMs,
        p95BlockMs,
        meanBlockMs,
        peakLoadRatio,
        dropoutCount,
        totalBlocks: blockDurationsMs.length,
    };
}

export function computeExportSpeed(renderedAudioSeconds: number, wallClockSeconds: number): number {
    assertPositiveFinite(renderedAudioSeconds, 'renderedAudioSeconds');
    assertPositiveFinite(wallClockSeconds, 'wallClockSeconds');
    return renderedAudioSeconds / wallClockSeconds;
}

export function computeScrollSmoothness(
    frameDurationsMs: readonly number[],
    unmeasuredReason?: string
): ScrollSmoothnessMetrics {
    if (unmeasuredReason !== undefined && unmeasuredReason.trim().length > 0) {
        return { measured: false, reason: unmeasuredReason.trim() };
    }
    if (frameDurationsMs.length === 0) {
        return { measured: false, reason: 'No scroll frame timings were captured' };
    }

    let totalMs = 0;
    let worstFrameMs = 0;
    let droppedFrames = 0;
    for (const frameMs of frameDurationsMs) {
        assertPositiveFinite(frameMs, 'frameDurationMs');
        totalMs += frameMs;
        if (frameMs > worstFrameMs) {
            worstFrameMs = frameMs;
        }
        if (frameMs > FRAME_BUDGET_60HZ_MS) {
            droppedFrames += 1;
        }
    }

    return {
        measured: true,
        fps: (frameDurationsMs.length * 1000) / totalMs,
        worstFrameMs,
        droppedFrames,
        totalFrames: frameDurationsMs.length,
    };
}

export function captureMemorySnapshot(): MemorySnapshot {
    const usage = process.memoryUsage();
    return {
        rssBytes: usage.rss,
        heapUsedBytes: usage.heapUsed,
        heapTotalBytes: usage.heapTotal,
    };
}

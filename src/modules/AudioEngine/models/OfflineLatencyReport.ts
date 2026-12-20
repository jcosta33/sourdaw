/**
 * The one request a latent built-in device's node sends its processor after an
 * offline render has replayed the device's parameters, and the processor's
 * answer: the engine's own `get_latency_samples()` (Proof Chamber:
 * `get_latency()`), read in the message handler. A port delivers in order, so
 * the answer follows every parameter the handler applied before it.
 *
 * The answer carries `null` when the processor holds no healthy engine, so the
 * render refuses instead of reading a figure that was never measured.
 */
export const REPORT_LATENCY_MESSAGE_TYPE = 'report-latency';
export const LATENCY_REPORT_MESSAGE_TYPE = 'latency-report';

export type LatencyReport = {
    type: typeof LATENCY_REPORT_MESSAGE_TYPE;
    latency: number | null;
};

export function isLatencyReportRequest(message: unknown): boolean {
    return (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === REPORT_LATENCY_MESSAGE_TYPE
    );
}

export function createLatencyReport(latency: number | null): LatencyReport {
    return { type: LATENCY_REPORT_MESSAGE_TYPE, latency };
}

/**
 * Message-type discriminants for the MessagePort protocol between the
 * main-thread worklet-node wrappers and their WASM-backed AudioWorklet
 * processors.
 *
 * Owned here so every main-thread sender and receiver shares one spelling — a
 * drifted discriminant silently drops messages, because neither side errors.
 * The isolated worklet realm cannot import these, so the processors restate
 * them; parity tests pin every copy equal.
 */

/** Hands the processor its telemetry SharedArrayBuffer slot. */
export const INIT_SAB_MESSAGE_TYPE = 'init-sab';

/** Processor → node: the instance's latency in samples changed. */
export const LATENCY_CHANGED_MESSAGE_TYPE = 'latency-changed';

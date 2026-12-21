/**
 * The worklet port a module needs to talk to its own engine, or `null` for a
 * device that is not worklet-backed (built-in Web Audio graphs, and any
 * environment without `AudioWorkletNode` at all).
 */
export function resolveWorkletPort(node: AudioNode): MessagePort | null {
    if (typeof AudioWorkletNode === 'undefined') {
        return null;
    }
    if (!(node instanceof AudioWorkletNode)) {
        return null;
    }
    return node.port;
}

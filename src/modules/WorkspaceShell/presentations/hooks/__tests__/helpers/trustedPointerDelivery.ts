type Delivery = {
    isTrusted?: boolean;
    timeStamp?: number;
};

// jsdom creates untrusted input stamped with its creation time. Model trusted, timed delivery to the
// capture listener while leaving native event identity, flags, and cancellation on the original event.
function deliveredEvent(event: Event, target: Node, { isTrusted = true, timeStamp }: Delivery): Event {
    return new Proxy(event, {
        get(original, property): unknown {
            if (property === 'target') {
                return target;
            }
            if (property === 'isTrusted') {
                return isTrusted;
            }
            if (property === 'timeStamp') {
                return timeStamp ?? original.timeStamp;
            }
            if (property === 'preventDefault') {
                return original.preventDefault.bind(original);
            }
            if (property === 'stopPropagation') {
                return original.stopPropagation.bind(original);
            }
            return Reflect.get(original, property, original);
        },
    });
}

/** Calls every live, signal-bound capture listener that `addListener` saw registered for the event. */
export function deliverToCaptureListeners(
    addListener: { mock: { calls: Parameters<Window['addEventListener']>[] } },
    event: Event,
    target: Node,
    delivery: Delivery = {}
): Event {
    for (const [type, listener, options] of addListener.mock.calls) {
        if (type !== event.type || typeof listener !== 'function' || typeof options !== 'object') {
            continue;
        }
        if (options.capture && options.signal && !options.signal.aborted) {
            listener.call(window, deliveredEvent(event, target, delivery));
        }
    }
    return event;
}

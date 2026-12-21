const portControllers = new WeakMap<MessagePort, AbortController>();

function controllerFor(port: MessagePort): AbortController {
    let controller = portControllers.get(port);
    if (!controller) {
        controller = new AbortController();
        portControllers.set(port, controller);
    }
    return controller;
}

export function getLevainPortCloseSignal(port: MessagePort): AbortSignal {
    return controllerFor(port).signal;
}

export function closeLevainPort(port: MessagePort): void {
    const controller = controllerFor(port);
    if (controller.signal.aborted) {
        return;
    }
    port.close();
    controller.abort(new Error('Levain processor ended during sample-bank loading: port closed'));
}

export function levainPortCloseReason(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) {
        return reason;
    }
    return new Error('Levain processor ended during sample-bank loading: port closed');
}

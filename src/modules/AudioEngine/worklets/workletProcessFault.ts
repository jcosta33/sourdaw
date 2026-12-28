type ProcessFaultCode = 'process-failed' | 'invalid-span';

type ProcessFault = {
    type: 'error';
    message: string;
    code: ProcessFaultCode;
    frame: number;
};

/** Create once per processor. postMessage performs the browser's bounded serialization. */
export function createProcessFault(): ProcessFault {
    return { type: 'error', message: 'Audio processor failed', code: 'process-failed', frame: 0 };
}

export function reportProcessFault(
    port: MessagePort,
    fault: ProcessFault,
    frame: number,
    code: ProcessFaultCode
): void {
    fault.frame = frame;
    fault.code = code;
    port.postMessage(fault);
}

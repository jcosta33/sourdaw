/** `payload` naming the Yeast device whose rack it edits; unchanged when there is no device to name. */
export function namingYeastDevice<Payload extends object>(
    payload: Payload,
    deviceId: string | null
): Payload & { deviceId?: string } {
    return deviceId === null ? payload : { ...payload, deviceId };
}

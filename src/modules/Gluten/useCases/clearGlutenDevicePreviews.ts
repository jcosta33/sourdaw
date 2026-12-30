import { glutenPreviewLedger } from './glutenParamBridge/glutenParamPreviewLedger';

/** Drop a torn-down device's preview ownership without disturbing another Gluten instance. */
export function clearGlutenDevicePreviews(deviceId: string): void {
    glutenPreviewLedger.clearDevice(deviceId);
}

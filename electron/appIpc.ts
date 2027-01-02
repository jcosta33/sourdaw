/**
 * The channels that are not addon commands (REQ-004, REQ-007).
 *
 * Three native dialogs, two path helpers, the machine's total memory, the frameless window's own controls,
 * and the one command whose backend is a separate process rather than the
 * addon in this one. They share the command router's origin guard, because a
 * save dialog opened by something that is not the app is the same failure as a
 * command invoked by it.
 *
 * `scan_plugins` is registered here rather than in the router, and that is the
 * whole point of it being here: the channel is identical, so the surface the
 * renderer sees is unchanged, while the work happens in a `utilityProcess` that
 * can be killed by a hostile plugin without taking the audio device with it.
 * Wiring it in the router instead would load plugin entry points in the process
 * that owns the session.
 */
export type { TrustGuard } from './appIpc/inputs.js';
export type { RegisterScanCommandInput } from './appIpc/scanCommand.js';
export type { NativeDialogs, RegisterDialogChannelsInput } from './appIpc/dialogChannels.js';
export type { RegisterSystemChannelsInput, RegisterPathChannelsInput } from './appIpc/systemChannels.js';
export type { WindowControlTarget, RegisterWindowControlChannelsInput } from './appIpc/windowControlChannels.js';
export type {
    NativeMenuProjectState,
    NativeMenuSaveResult,
    RegisterNativeMenuChannelsInput,
} from './appIpc/nativeMenuChannels.js';
export type { RegisterSafeStartChannelsInput } from './appIpc/safeStartChannels.js';
export type {
    DiagnosticReportDialogs,
    RegisterDiagnosticReportChannelsInput,
} from './appIpc/diagnosticReportChannels.js';
export type { RegisterAppUpdateChannelsInput } from './appIpc/appUpdateChannels.js';
export type {
    DetachedPanelWindowCommandTarget,
    RegisterDetachedPanelChannelsInput,
} from './appIpc/detachedPanelChannels.js';
export { registerScanCommand } from './appIpc/scanCommand.js';
export { registerDialogChannels } from './appIpc/dialogChannels.js';
export { registerPluginFolderChannels } from './appIpc/pluginFolderChannels.js';
export { registerSystemChannels, registerPathChannels } from './appIpc/systemChannels.js';
export { registerWindowControlChannels } from './appIpc/windowControlChannels.js';
export { registerNativeMenuChannels } from './appIpc/nativeMenuChannels.js';
export { registerSafeStartChannels } from './appIpc/safeStartChannels.js';
export { registerDiagnosticReportChannels } from './appIpc/diagnosticReportChannels.js';
export { registerAppUpdateChannels } from './appIpc/appUpdateChannels.js';
export { registerDetachedPanelChannels } from './appIpc/detachedPanelChannels.js';

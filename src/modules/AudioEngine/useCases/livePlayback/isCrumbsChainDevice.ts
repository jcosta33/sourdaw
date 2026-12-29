/**
 * Whether this device type is the Crumbs sampler.
 *
 * Crumbs is the one device the mapper *splices* rather than builds or hosts:
 * the Crumbs command owns one engine instance per device, registered detached,
 * and the native mapper borrows it into the chain exactly as it borrows a
 * hosted plugin — under the device's own id, because that is the instance id
 * the renderer created it with. So it is absent from the built-in body registry
 * on purpose: the engine builds no Crumbs body, and a row there would promise
 * one.
 *
 * The literal is the value every Crumbs device on a project carries and the id
 * the native mapper reads. Named here rather than repeated, because two
 * readings of "is this a Crumbs device" that could disagree is how the carrier
 * law comes to promise a strip the mapper refuses.
 */
export function isCrumbsChainDevice(deviceType: string): boolean {
    return deviceType === 'builtin-crumbs';
}

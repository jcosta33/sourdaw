/**
 * Catalog device ids the offline renderer genuinely cannot render — the only
 * device types an export refuses to produce a file for.
 *
 * ## Why a declared set rather than "anything that failed to build"
 *
 * Refusing on *every* unbuildable type fires far too widely. `addDevice` stores
 * an unmatched string verbatim as the device type, so factory presets that
 * added effects by display name wrote types like `Drum Comp` into projects.
 * That source is fixed, but hydration performs no type validation or migration,
 * so shipped `.sdaw` files still carry those strings — and a project that merely
 * *loaded* a preset would have become unexportable.
 *
 * The line is: refuse only when we would otherwise ship something the session
 * does not contain. A device type the product does not claim is silent in live
 * playback too — no descriptor matches it, so it contributes no node — so
 * dropping it offline reproduces playback exactly. Refusing buys no
 * correctness there, and costs the user their export. A device the product
 * *does* claim and cannot render offline is the opposite case: it plays live and
 * would vanish (or, for an instrument, come back as the fallback synth) in the
 * file.
 *
 * ## What the offline coverage guard checks
 *
 * The offline coverage guard reads this same table, so the runtime gate and the
 * guard share one source rather than two hand-maintained lists. The guard pins
 * it from both sides against real product data — but the strength of the outward
 * side differs by device family, and it is worth being exact about that rather
 * than claiming a uniform "everything is built for real":
 *
 * - **WebAudio builtins** not listed here are built for real against a capable
 *   mock context and must hand back a node. This is a full check.
 * - **Native DSP devices** cannot be built off a real audio device (their
 *   `create` fetches wasm). The guard instead requires each to resolve in both
 *   `NATIVE_DSP_DEVICE_FACTORIES` and the live wasm descriptor registry, so a
 *   device claimed by one and not the other cannot pass. It does not prove the
 *   wasm loads.
 * - **Faust devices** cannot be compiled under Node. The guard requires the
 *   catalog id to be registered in the Faust engine the app primes at startup.
 *   It does not prove the DSP compiles.
 *
 * A new catalog device wired to no factory at all, or to a WebAudio factory that
 * does not build, turns the guard red immediately. A new native or Faust device
 * whose engine is broken at runtime does not — that class degrades with a
 * warning rather than refusing, and is caught by the cross-registry checks only
 * to the extent that it shows up as a missing claim on one side.
 *
 * Every id listed here must still be a real catalog id and must still raise
 * `UnsupportedDeviceTypeError`. That error is raised purely on type dispatch —
 * a registry miss, or a `builtin-` prefix match that resolves to no node — so
 * for any id the verdict is the runtime's verdict. Environment failures
 * (missing WASM asset, unavailable worklet, Faust compile error) are a
 * different class and stay degradable everywhere.
 */
export const UNRENDERABLE_CATALOG_DEVICE_TYPES: Readonly<Record<string, string>> = {};

/**
 * True when the product claims this device type and the offline renderer has no
 * path for it — the only case in which an export refuses rather than degrades.
 */
export function isUnrenderableCatalogDeviceType(deviceType: string): boolean {
    return Object.hasOwn(UNRENDERABLE_CATALOG_DEVICE_TYPES, deviceType);
}

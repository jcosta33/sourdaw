---
type: adr
id: 0072
title: Native recording routes require qualified clocks
status: accepted
date: 2026-12-17
owner: The Sourdaw team
sources:
    - crates/daw-engine/src/device/cpal_backend.rs
    - crates/daw-engine/src/audio_thread.rs
    - crates/daw-engine/src/capture.rs
    - crates/daw-engine/src/capture_clock.rs
---

# 0072 - Native recording routes require qualified clocks

Accepted 2026-12-17. Resolves [#4696](https://github.com/jcosta33/sourdaw/issues/4696) DG-001 under the owner's standing direction to
research decision gates and the Orchestrator's confirmation of existing scope.
Supersedes nothing. See also [#430](https://github.com/jcosta33/sourdaw/issues/430) and
[#3773](https://github.com/jcosta33/sourdaw/issues/3773).

## Decision

A native recording route identifies a stable endpoint qualified by its backend and
one mono channel or an explicit ordered stereo channel pair. Resolve the route
at record admission. Keep it distinct from the existing browser/default
`Track.inputId` semantics. Preserve the stored selection when the endpoint is
lost. Surface an unresolvable endpoint, invalid layout or unavailable channel
before capture. Never silently remap an explicit route or reinterpret old
browser IDs. When the backend reports a detectable topology change, revalidate
the selected channels' meaning. An endpoint ID and an in-range channel number
are insufficient after reordering. If the previous meaning cannot be confirmed,
preserve the selection, surface the stale or unresolvable route and require
explicit reselection before capture. CPAL does not provide a promised stable
identity for each port. A backend may expose fallback only as an explicit
capability and policy.

Multiple native input streams may be admitted only with evidence of a common
sample clock domain and an explicit valid capture-to-engine correlation for
each stream. Equal declared rates, callback order or arrival, ring depth and raw
timestamps alone cannot establish this. The producer must bind the unchanged
PCM block to the engine-frame date of its first sample before monitor shedding
or retiming. The date must identify the current stream and engine and carry
declared validity. Re-establish correlation after invalidation, reopening or a
clock change. Unknown, degraded, incompatible, discontinuous or stale mappings
cannot produce sample-accurate accepted audio.

This decision does not add Windows WASAPI capture or change current runtime
behavior. On Windows, `open_default_input` returns
`InputOpenRefusal::CaptureUnsupportedOnPlatform`. Preserve existing monitoring,
retrospective and browser behavior. The bounded native take path can optionally
publish one interleaved float WAV after a qualified capture completes, without
replacing a destination. Per-route project media, streaming writer integration
and migration remain later work. [#4696](https://github.com/jcosta33/sourdaw/issues/4696) AC-001's
32 WAVs at 48 kHz / 128 frames with zero XRUNs and AC-002's physical count-in
within one sample remain unproved and separate. Existing platform device
evidence under #6247 and #6248 remains deferred.

## Evidence and limits

The current CPAL backend opens the default input on non-Windows platforms.
`CpalOpenInput::start` discards the callback capture timestamps today.
`attach_capture` connects the input to the capture feed. The capture ring can
shed samples for monitoring. `CaptureClockSnapshot` describes the predicted
exclusive end of output, with quality and local uncertainty. It does not date
the input block or establish a qualified mapping for arbitrary native streams.

CPAL's [device identity](https://docs.rs/cpal/0.18.2/cpal/traits/trait.DeviceTrait.html#tymethod.id)
is stable where possible. The [DeviceId structure](https://docs.rs/cpal/0.18.2/cpal/struct.DeviceId.html)
combines a host and device-specific ID.
The [device lookup](https://docs.rs/cpal/0.18.2/cpal/traits/trait.HostTrait.html#method.device_by_id)
may return no device. Its
[input timestamps](https://docs.rs/cpal/0.18.2/cpal/struct.InputStreamTimestamp.html)
and [stream clock](https://docs.rs/cpal/0.18.2/cpal/traits/trait.StreamTrait.html#tymethod.now)
do not guarantee correlation across streams. The
[macOS implementation](https://github.com/RustAudio/cpal/blob/v0.18.2/src/host/coreaudio/macos/device.rs#L723-L737)
derives capture time by subtracting the buffer duration plus optional latency
from AUHAL host time. The [upstream virtual-device report](https://github.com/RustAudio/cpal/issues/1398)
illustrates a timestamp offset in a virtual loopback oracle. It establishes
neither physical accuracy nor a universal correction.

Apple's [Aggregate Device setup](https://support.apple.com/en-us/102171) explains
that reordering subdevices changes input and output numbers. It distinguishes
clock source and drift correction from equal sample rates. Its [AudioTimeStamp](https://developer.apple.com/documentation/CoreAudioTypes/AudioTimeStamp)
exposes timestamp fields whose validity must be checked. Microsoft's
[GetBuffer contract](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer)
reports packet device position, QPC position and status flags. These are
endpoint observations that still need a verified engine correlation.
[Ardour's routing model](https://manual.ardour.org/signal-routing) provides a
per-track routing precedent.

## Verification boundary

The first software regression should send distinguishable callback PCM from a
fake platform backend through the real OpenInput and attach path to a
recording-only consumer before monitor-ring shedding. Two sources with
independently qualified common-domain mappings and skewed delivery must yield
the exact engine first frame and stereo order. Missing or degraded correlation,
equal-rate distinct domains and a stale reopened-stream epoch must produce no
recordable block. This proves only the device-free API boundary. Physical
acceptance requires the separate hardware evidence.

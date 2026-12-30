use super::geometry::{BusGeometry, BusLayoutError};
use super::BusDirection;
use crate::traits::ProgrammeBinding;
use vst3::ComPtr;
use vst3::Steinberg::Vst::{IComponent, IComponentTrait, MediaTypes_};
use vst3::Steinberg::{int32, kResultOk};

/// Record every `default_active` bus in `buses` into `active_mask`.
///
/// Called before any early refusal can abort negotiation or activation so the
/// conservative bitmask remembers every default-active bus until a subsequent
/// `activateBus(..., 0)` explicitly returns `kResultOk`. A changed bus count
/// cannot describe its settled rows, so that refusal seeds every one of them
/// instead.
pub(super) fn seed_default_active_buses(buses: &[BusGeometry], active_mask: &mut u64) {
    for (index, bus) in buses.iter().enumerate() {
        if bus.default_active && index < u64::BITS as usize {
            *active_mask |= 1u64 << index;
        }
    }
}

/// Record every row in `0..count` as possibly active in `active_mask`.
///
/// A changed bus count aborts negotiation before the settled rows can be
/// described, so any of those rows may already be active in the component.
/// Recording every one keeps a later restart from treating a row as inactive
/// until an explicit `activateBus(..., 0)` returns `kResultOk`.
pub(super) fn seed_possibly_active_buses(active_mask: &mut u64, count: int32) {
    let rows = usize::try_from(count).unwrap_or(0).min(u64::BITS as usize);
    *active_mask |= if rows == u64::BITS as usize {
        u64::MAX
    } else {
        (1u64 << rows) - 1
    };
}

/// Record every row in both directions as possibly active.
///
/// A bus count outside the host's supported range leaves the component's
/// actual rows unknown, so any of them may still be active. Recording all bits
/// keeps a later restart from treating an active row as inactive until an
/// explicit `activateBus(..., 0)` returns `kResultOk`.
pub(super) fn seed_all_possibly_active(active_inputs: &mut u64, active_outputs: &mut u64) {
    *active_inputs = u64::MAX;
    *active_outputs = u64::MAX;
}

/// Apply the frozen bus layout's active state for one audio direction: activate
/// the single main bus and explicitly deactivate every non-main bus.
///
/// VST3 marks `kMain` and `kDefaultActive` buses active by default, and
/// `setActive(0)` does not reset per-bus activation state from earlier
/// `activateBus(..., 1)` calls. Leaving any default-active or previously
/// host-activated secondary bus active would let the plugin dereference one
/// of its null channel pointers (on outputs `silenceFlags` is plugin-written),
/// so a non-`kResultOk` deactivation
/// on such a bus whose width is non-zero or unknown refuses activation.
/// Non-`kResultOk` answers on the main bus or on already-inactive `kAux` buses
/// remain tolerated so plugins whose `activateBus` returns `kNotImplemented`
/// keep working. `previously_active` is seeded with every `default_active` bus
/// up front and cleared only on a confirmed `kResultOk` deactivation, so
/// mid-pass errors, confirmed-empty buses that later widen, and `kIoChanged` /
/// `kReloadComponent` restarts never lose track of a still-active bus.
/// Driving `activateBus` from the frozen `buses` slice rather than re-querying
/// the component also eliminates any TOCTOU mismatch if a plugin mutates its
/// bus info after `setBusArrangements`.
///
/// # Safety
/// `component` must be initialised and inactive, and `buses` must match the
/// audio buses negotiated for `direction` on `component`. When present,
/// `programme` must be the admitted main row within those buses.
pub(crate) unsafe fn activate_audio_buses(
    component: &ComPtr<IComponent>,
    direction: BusDirection,
    buses: &[BusGeometry],
    programme: Option<ProgrammeBinding>,
    previously_active: &mut u64,
    name: &str,
) -> Result<(), BusLayoutError> {
    seed_default_active_buses(buses, previously_active);

    for (index, bus) in buses.iter().enumerate() {
        let bit = (index < u64::BITS as usize).then(|| 1u64 << index);
        let was_previously_active = bit.is_some_and(|mask| (*previously_active & mask) != 0);
        let activate = programme.is_some_and(|binding| binding.row == index);
        if activate {
            if let Some(mask) = bit {
                *previously_active |= mask;
            }
        }
        // SAFETY: `component` is a live COM pointer held by the `ComPtr`, and is
        // initialised and inactive by this fn's contract, as `activateBus`
        // requires; `index` is within the frozen layout negotiated from this
        // component.
        let result = unsafe {
            component.activateBus(
                MediaTypes_::kAudio as int32,
                direction.vst3_code(),
                index as int32,
                u8::from(activate),
            )
        };
        if !activate {
            if result == kResultOk {
                if let Some(mask) = bit {
                    *previously_active &= !mask;
                }
            } else if (bus.default_active || was_previously_active)
                && (bus.channels > 0 || !bus.channels_known)
            {
                return Err(BusLayoutError::UnstoppableSecondaryBus {
                    name: name.to_string(),
                    direction,
                    bus_index: index,
                    channels: bus.channels,
                });
            }
        }
    }
    Ok(())
}

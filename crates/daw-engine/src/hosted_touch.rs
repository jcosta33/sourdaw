//! Callback-owned arbitration for a hosted editor's rolling Touch ride.

use crate::plugin_slot::NativePlugin;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};

const TARGET_CAPACITY: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TouchOperation {
    Acquire,
    Write,
    Release,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TouchIdentity {
    pub generation: u64,
    pub gesture: u64,
}

#[derive(Clone, Copy)]
pub struct TouchRequest {
    pub identity: TouchIdentity,
    pub parameter_id: u32,
    pub operation: TouchOperation,
    pub value: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TouchOwnership {
    None,
    Matching,
    Different,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum TouchRefusal {
    Unbound = 1,
    Stale = 2,
    Capacity = 3,
    Busy = 4,
    NoOwner = 5,
    ClockUnavailable = 6,
    Unserved = 7,
}

impl TouchRefusal {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Unbound => "The native callback has no hosted target",
            Self::Stale => "The hosted activation or gesture was replaced",
            Self::Capacity => "The native Touch ownership table is full",
            Self::Busy => "The hosted target could not reserve the live value",
            Self::NoOwner => "This gesture does not own the hosted parameter",
            Self::ClockUnavailable => "The rolling native transport has no installed clock",
            Self::Unserved => "The bound hosted target is not currently processing",
        }
    }
}

#[derive(Clone, Copy)]
pub struct TouchPlacement {
    pub frame: u64,
    pub loop_wraps: u64,
    pub beat: f64,
    pub sample_rate: f32,
}

#[derive(Clone, Copy)]
pub struct TouchResult {
    pub refusal: Option<TouchRefusal>,
    pub ownership: TouchOwnership,
    pub placement: TouchPlacement,
}

/// Constructed control-side, written once by the callback, read control-side.
/// Its final Arc leaves the callback through ordinary graph retirement.
#[derive(Debug)]
pub struct TouchReceipt {
    status: AtomicU8,
    reason: AtomicU8,
    frame: AtomicU64,
    wraps: AtomicU64,
    beat: AtomicU64,
    sample_rate: AtomicU32,
}

impl Default for TouchReceipt {
    fn default() -> Self {
        Self {
            status: AtomicU8::new(0),
            reason: AtomicU8::new(0),
            frame: AtomicU64::new(0),
            wraps: AtomicU64::new(0),
            beat: AtomicU64::new(0),
            sample_rate: AtomicU32::new(0),
        }
    }
}

impl TouchReceipt {
    pub(crate) fn publish(&self, result: TouchResult) {
        self.frame.store(result.placement.frame, Ordering::Relaxed);
        self.wraps
            .store(result.placement.loop_wraps, Ordering::Relaxed);
        self.beat
            .store(result.placement.beat.to_bits(), Ordering::Relaxed);
        self.sample_rate
            .store(result.placement.sample_rate.to_bits(), Ordering::Relaxed);
        let status = match result.refusal {
            None => 1,
            Some(reason) => {
                self.reason.store(reason as u8, Ordering::Relaxed);
                match result.ownership {
                    TouchOwnership::None => 2,
                    TouchOwnership::Matching => 3,
                    TouchOwnership::Different => 4,
                }
            }
        };
        self.status.store(status, Ordering::Release);
    }

    pub fn read(&self) -> Option<TouchResult> {
        let status = self.status.load(Ordering::Acquire);
        if !(1..=4).contains(&status) {
            return None;
        }
        let refusal = if status == 1 {
            None
        } else {
            Some(match self.reason.load(Ordering::Relaxed) {
                1 => TouchRefusal::Unbound,
                2 => TouchRefusal::Stale,
                3 => TouchRefusal::Capacity,
                4 => TouchRefusal::Busy,
                5 => TouchRefusal::NoOwner,
                6 => TouchRefusal::ClockUnavailable,
                7 => TouchRefusal::Unserved,
                _ => return None,
            })
        };
        Some(TouchResult {
            refusal,
            ownership: match status {
                3 => TouchOwnership::Matching,
                4 => TouchOwnership::Different,
                _ => TouchOwnership::None,
            },
            placement: TouchPlacement {
                frame: self.frame.load(Ordering::Relaxed),
                loop_wraps: self.wraps.load(Ordering::Relaxed),
                beat: f64::from_bits(self.beat.load(Ordering::Relaxed)),
                sample_rate: f32::from_bits(self.sample_rate.load(Ordering::Relaxed)),
            },
        })
    }
}

#[derive(Clone, Copy)]
struct Owner {
    effect_id: usize,
    parameter_id: u32,
    identity: TouchIdentity,
}

pub(crate) struct HostedTouchOwners {
    targets: [Option<Owner>; TARGET_CAPACITY],
}

impl HostedTouchOwners {
    pub(crate) fn new() -> Self {
        Self {
            targets: [None; TARGET_CAPACITY],
        }
    }

    pub(crate) fn clear(&mut self) {
        self.targets.fill(None);
    }

    pub(crate) fn retire_effect(&mut self, effect_id: usize) {
        for entry in &mut self.targets {
            if entry.is_some_and(|owner| owner.effect_id == effect_id) {
                *entry = None;
            }
        }
    }

    pub(crate) fn holds(&self, effect_id: usize, parameter_id: u32) -> bool {
        self.targets
            .iter()
            .flatten()
            .any(|owner| owner.effect_id == effect_id && owner.parameter_id == parameter_id)
    }

    pub(crate) fn apply(
        &mut self,
        effect_id: usize,
        request: TouchRequest,
        plugin: Option<&mut dyn NativePlugin>,
        clock_available: bool,
        processing_available: bool,
        placement: TouchPlacement,
    ) -> TouchResult {
        let index = self.targets.iter().position(|entry| {
            entry.is_some_and(|owner| {
                owner.effect_id == effect_id && owner.parameter_id == request.parameter_id
            })
        });
        let existing = index.and_then(|index| self.targets[index].map(|owner| (index, owner)));
        let ownership = match existing {
            None => TouchOwnership::None,
            Some((_, owner)) if owner.identity == request.identity => TouchOwnership::Matching,
            Some(_) => TouchOwnership::Different,
        };
        let refused = |reason| TouchResult {
            refusal: Some(reason),
            ownership,
            placement,
        };
        let Some(plugin) = plugin else {
            if let Some(index) = index {
                self.targets[index] = None;
            }
            return TouchResult {
                ownership: TouchOwnership::None,
                ..refused(TouchRefusal::Unbound)
            };
        };
        if plugin.parameter_event_generation() != Some(request.identity.generation) {
            if let Some((index, _)) = existing.filter(|(_, owner)| {
                Some(owner.identity.generation) != plugin.parameter_event_generation()
            }) {
                self.targets[index] = None;
            }
            let ownership = if self.holds(effect_id, request.parameter_id) {
                TouchOwnership::Different
            } else {
                TouchOwnership::None
            };
            return TouchResult {
                ownership,
                ..refused(TouchRefusal::Stale)
            };
        }
        if request.operation == TouchOperation::Release {
            return match existing {
                Some((index, owner)) if owner.identity == request.identity => {
                    self.targets[index] = None;
                    TouchResult {
                        refusal: None,
                        ownership: TouchOwnership::None,
                        placement,
                    }
                }
                _ => refused(TouchRefusal::NoOwner),
            };
        }
        if !clock_available {
            return refused(TouchRefusal::ClockUnavailable);
        }
        if !processing_available {
            return refused(TouchRefusal::Unserved);
        }
        if request.operation == TouchOperation::Write {
            if ownership != TouchOwnership::Matching {
                return refused(TouchRefusal::NoOwner);
            }
            if !plugin.write_live_parameter_on_audio_thread(request.parameter_id, request.value) {
                return refused(TouchRefusal::Busy);
            }
        } else {
            if existing.is_some_and(|(_, owner)| {
                owner.identity.generation == request.identity.generation
                    && owner.identity.gesture >= request.identity.gesture
            }) {
                return refused(TouchRefusal::Stale);
            }
            let available = index.or_else(|| self.targets.iter().position(Option::is_none));
            let Some(available) = available else {
                return refused(TouchRefusal::Capacity);
            };
            if !plugin.acquire_parameter_on_audio_thread(request.parameter_id, request.value) {
                return refused(TouchRefusal::Busy);
            }
            self.targets[available] = Some(Owner {
                effect_id,
                parameter_id: request.parameter_id,
                identity: request.identity,
            });
        }
        TouchResult {
            refusal: None,
            ownership: TouchOwnership::Matching,
            placement,
        }
    }
}

#[cfg(test)]
mod receipt_tests {
    use super::TouchReceipt;
    use std::sync::atomic::Ordering;

    #[test]
    fn unrecognized_receipt_bytes_never_grant_callback_authority() {
        let receipt = TouchReceipt::default();
        for status in [0, 5, u8::MAX] {
            receipt.status.store(status, Ordering::Release);
            assert!(receipt.read().is_none());
        }
        for status in [2, 3, 4] {
            receipt.status.store(status, Ordering::Release);
            for reason in [0, 8, u8::MAX] {
                receipt.reason.store(reason, Ordering::Relaxed);
                assert!(receipt.read().is_none());
            }
        }
    }
}

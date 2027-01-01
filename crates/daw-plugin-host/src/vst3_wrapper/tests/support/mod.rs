//! The fake VST3 plugin and its harness, grouped by fixture role.

mod buses;
mod component;
mod constants;
mod controller;
mod editor;
mod factory;
mod harness;
mod state;

pub(in crate::vst3_wrapper::tests) use buses::*;
pub(in crate::vst3_wrapper::tests) use component::*;
pub(in crate::vst3_wrapper::tests) use constants::*;
pub(in crate::vst3_wrapper::tests) use controller::*;
pub(in crate::vst3_wrapper::tests) use editor::*;
pub(in crate::vst3_wrapper::tests) use factory::*;
pub(in crate::vst3_wrapper::tests) use harness::*;
pub(in crate::vst3_wrapper::tests) use state::*;

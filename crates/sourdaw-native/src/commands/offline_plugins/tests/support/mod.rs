//! Shared offline-render test fixtures, grouped by the concern they fake.

use super::*;

mod aux_return_fixture;
mod detector_pcm;
mod fixture_plugin;
mod live_instance;
mod render;
mod sectioned_render;
mod ui_thread;

pub(crate) use aux_return_fixture::*;
pub(crate) use detector_pcm::*;
pub(crate) use fixture_plugin::*;
pub(crate) use live_instance::*;
pub(crate) use render::*;
pub(crate) use sectioned_render::*;
pub(crate) use ui_thread::*;

---
type: adr
id: 0081
title: Admit four macro edits against current protection
status: accepted
date: 2026-12-28
owner: The Sourdaw team
---

# 0081 — Admit four macro edits against current protection

## Context

DAWs distinguish protected properties: [Pro Tools](https://apps.avid.com/ProToolsHelp/version2025.12/enu/Content/Pro%20Tools%20Reference%20Guide/Part7_Arranging/Locking_Clips.htm) separates edit and time locks, and [Cubase](https://www.steinberg.help/r/cubase-pro/16.0/en/cubase_nuendo/topics/parts_events/parts_and_events_lock_event_attributes_r.html) locks event attributes separately. [Logic](https://support.apple.com/en-lk/guide/logicpro/lgcpf1cbfd51/10.7/mac/11.0) and [Live](https://www.ableton.com/en/live-manual/12/computer-audio-resources-and-strategies/) also differ in the operations allowed on frozen tracks. [Nuendo](https://www.steinberg.help/r/nuendo/15.0/en/cubase_nuendo/topics/project_window/project_window_edit_history_dialog_r.html) documents history navigation separately; [REAPER](https://dlz.reaper.fm/userguide/ReaperUserGuide762x.pdf#page=303) describes macros as ordered actions. These do not prescribe Sourdaw's intervening-lock history or macro behavior.

## Decision

Macro Reverse Clip, Delete Time, Insert Time and Duplicate Time Range dispatch as fresh edits against current protection, including the selected-track Delete Time variant's existing admission. Lowering, reset and reference remapping precede dispatch; the owning handlers materialize current arguments. Generated creates, tempo and all other macro routes retain recorded replay. A refusal rolls back earlier macro steps and reports any rollback failure.

Single-action Undo and Redo retain their guarded recorded restores, so an intervening lock does not trap history. Grouped Undo and Redo retain their existing batch validators. Broader macro protection policy remains open in #8021.

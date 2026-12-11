# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(Desktop app: the UI renders in a Tauri 2 WebView2 window inside the program, never in a browser tab. Windows first.)

## Stack

Decided with the user's rule "inside the program, as fast and powerful as possible". Tauri 2: Rust core (project model, media probing, proxies, clipboard, compositing, export through ffmpeg) plus a TypeScript UI in WebView2. Chosen because WebView2 gives hardware video decode and GPU compositing for 4K preview, which a pure-Rust egui UI would only get through raw-frame ffmpeg pipes (CPU decode, ~1 GB/s of RGBA at 4K30). Vanilla TypeScript + Vite, timeline and monitor drawn on canvas for speed.

## Users

YouTube creators editing their own videos on a Windows desktop, mostly in 4K, some in 1080p/1440p. Long-form 16:9 videos and 9:16 Shorts. They know Adobe Premiere / After Effects and expect the same muscle memory.

## Product Purpose

NekoVideo is a fast desktop video editor for YouTube: assemble clips on a multi-track timeline, transform layers directly in the program monitor, animate them with keyframes, and export a finished file. Success: editing a video feels as fluid as Premiere without the weight.

## Positioning

Clipboard-first and link-first: anything on the clipboard (a screenshot, copied files, text) pastes straight onto the track at the playhead, and media dropped into the window is referenced by its path on disk, never copied or imported into a cache.

## Operating Context

- Long editing sessions on a large desktop monitor, often in a dark room; dense, keyboard-driven work.
- Source media: screen recordings, camera footage, screenshots, PNG overlays, music and voice tracks, all from local disks.
- Adobe muscle memory: Space play/pause, J/K/L, C razor, V select, Ctrl+K split, I/O, stopwatch keyframes, Easy Ease, scrubbable values.

## Capabilities and Constraints

- Any sequence resolution and frame rate; presets for 16:9 and 9:16 at 1080p, 1440p (2K), 2160p (4K), 4320p (8K). 8K is offered but not tested.
- Program monitor with an on-canvas transform gizmo: move, scale, rotate, anchor point.
- Keyframes on Position, Scale, Rotation, Anchor, Opacity, Volume, with linear, ease (bezier) and hold interpolation.
- Ctrl+V pastes clipboard images, files and text onto the timeline at the playhead.
- Drag-and-drop from Explorer links media by path.
- Export renders with ffmpeg from the Rust core.
- UI language: English by default, Russian selectable in settings.

## Product Principles

1. Speed is the feature: playback, scrubbing and dragging never stall the UI.
2. Adobe muscle memory over novelty: familiar shortcuts and interactions work as expected.
3. Reference, don't copy: media stays where the user keeps it.
4. What you see in the monitor is what gets exported.

## Brand Commitments

- Visual direction chosen by the user (2026-11-21): the category standard, played straight. A Premiere-style dark grey editor with blue selection, made cleanly and without quirks.
- Quality bar: it must hold up next to Premiere Pro, After Effects, DaVinci Resolve and CapCut Desktop.

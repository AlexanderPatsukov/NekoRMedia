# NekoRMedia

(formerly NekoVideo; the source folder, the `.nekov` project files and the default `NekoVideo` download/recording folders keep the old name)

A fast desktop video editor for YouTube: Rust core (Tauri 2) with a Premiere-style UI.

- **Program monitor with an on-canvas gizmo.** Drag a layer to move it, with snapping to the frame centre and edges (Alt turns snapping off). Drag a corner to scale (Shift scales freely), an edge to stretch, or just outside a corner to rotate (Shift snaps to 15°). Ctrl+drag the anchor point to move it without moving the layer.
- **Keyframes like Premiere / After Effects.** Effect Controls has a stopwatch for every property: Position, Scale, Scale width, Rotation, Anchor point, Opacity and audio Level. Values are hot text: drag to scrub, click to type. Keyframes appear in a lane next to each property and as diamonds on the clip. Right-click a keyframe for Linear, Easy ease (F9), Ease in, Ease out or Hold.
- **Clipboard first.** Ctrl+V pastes onto the timeline at the playhead whatever is on the system clipboard: files copied in Explorer, a screenshot (saved once as PNG), a copied path, or plain text (becomes a text clip). Clips copied inside the app paste as clips.
- **Link, don't copy.** Media dropped from Explorer or pasted is referenced at its original path. When a container or codec can't play in the preview (MKV, ProRes, HEVC…), a remuxed or proxy copy is built in the cache automatically; export always reads the original.
- **Timeline.** Video and audio tracks with names and solo, linked video+audio, filmstrip thumbnails, waveforms, snapping, overwrite on drop, ripple delete, ripple trims to the playhead, Alt+drag duplicate, in/out marks, J/K/L shuttle.
- **Edit tools like DaVinci Resolve.** Selection, Trim edit, Blade, plus Ripple, Roll, Slip, Slide and Rate stretch. With the Trim tool the pointer picks the edit: clip edges ripple, the cut itself rolls, the clip body slips and the name bar slides. Linked audio follows, and every tool stops where the source media runs out.
- **Keyboard maps.** DaVinci Resolve by default (A, T, B, Ctrl+B, Ctrl+T…), Premiere Pro in Settings (V, C, Ctrl+K, Q/W, Ctrl+D…). Shortcuts are bound to physical keys, so they work with the Russian layout too. F1 lists them all; click any shortcut there to rebind it (Esc cancels, Backspace unbinds, a key taken from another command moves).
- **Time.** Freeze frame (Shift+F), speed ramps (burst, ramp up/down, slow-motion dip) built from constant-speed pieces, markers (M) that become YouTube chapters (checked against YouTube's rules) when you export.
- **Jump cuts and audio.** Remove silences analyses the voice, previews the pauses on the timeline and ripples them out of every unlocked track. Duck music writes volume keyframes under speech. Audio effects: Voice (high-pass, presence, compressor), 3-band EQ and Noise reduction, heard live and exported identically. Export can normalise to −14 LUFS (YouTube's level) with a true-peak limiter. Peak meters next to the timeline.
- **Effects panel.** Color correction, Gaussian blur, Sharpen, Chroma key (with eyedropper), LUT (.cube), Vignette, Crop, Mask (rectangle or ellipse, feathered, invertible), Flip, Rounded frame and Camera shake, all keyframeable; color looks; animation presets (Ken Burns, pop, slide, spin, punch-in, pulse); fades. Drag from the Effects tab onto a clip, or double-click to apply to the selection. Blend modes (multiply, screen, overlay, soft light, add, difference…) and adjustment layers apply to everything below. Text animations include typewriter wipes and iris reveals. The monitor renders effects on the GPU (WebGL2) with the same formulas the exporter uses; Help → Compare monitor and export checks a frame pixel by pixel.
- **Scopes.** Waveform, RGB parade, vectorscope (with skin-tone line) and histogram over the program monitor, computed from exactly what the monitor shows.
- **Transitions.** Cross dissolve, dips to black/white, wipes, pushes, slides, zoom and blur dissolve, centred on the cut (Ctrl+T / Ctrl+D adds the default one at the nearest cut). Drag their edges on the timeline to change the length; linked audio gets a crossfade.
- **Templates.** Ready-made YouTube titles (lower third, big title, subscribe, like & subscribe, chapter, caption, coming up, Shorts hook) and your own: select clips and save them as a template, or save a whole project as a starting point for the New project dialog, which also offers YouTube and Shorts formats.
- **Thumbnails.** The Thumbnail workspace edits 1280×720 (or Shorts) thumbnails with the same monitor, gizmo and Effect Controls: grab the frame under the playhead (rendered exactly as exported), add images, text, rectangles and circles, start from a layout or your own saved layouts, and export a JPG under YouTube's 2 MB limit. Text looks for thumbnails (gradient fill, outer outline, glow, adjustable shadow, one-click styles), Preview shows every variant at the sizes viewers see (home, phone, search, sidebar; dark or light; with a squint test), and Duplicate as variant / Export all prepare an A/B test.
- **Sequences of any size.** 16:9 and 9:16 presets at 1080p, 1440p, 4K and 8K, or a custom size, at any frame rate.
- **Shorts version.** One command makes a 9:16 copy of the project: full-frame footage is centre-cropped, overlays keep their place and keyframes are remapped.
- **Export** in Rust: every clip is decoded through its own ffmpeg pipe, composited on the CPU with the same transform maths as the monitor, and encoded with libx264/x265, NVENC/QSV/AMF or ProRes. Presets follow YouTube's recommended bitrates; output is converted and tagged as BT.709. The export queue renders several jobs in a row, each a snapshot of its project.
- **Safety nets.** Autosave restores unsaved work after a crash; File → Version history keeps a snapshot every 5 minutes of editing and on every save. File → Relink missing media finds moved footage: locate one file and the rest follow, or search a whole folder or drive.
- **Record and go live (like OBS).** The Record tab is laid out like OBS: the preview, the chosen source's bar, then docks for scenes, sources, an audio mixer (vertical faders and meters), scene transitions (cut or fade) and controls, with a status bar under them. Sources are displays (all or a part) and webcams (round or mirrored), shared by any number of scenes, plus pictures, text (with a live clock) and panels; everything can be moved, resized, hidden or shown with the mouse while recording or streaming, and scenes switch live with a cut or a fade. The settings window has OBS's pages (Output, Stream, Video, Audio, Advanced): video bitrate up to 51 000 kbit/s, sound up to 320 kbit/s, the encoder and its preset (NVENC P1–P7, AMF, QSV, x264), the recording path, file names without spaces and a recording quality that can be the same as the stream's. One encoding goes to a file and, at the same time, live to Twitch, YouTube (RTMPS) and any RTMP server; a dropped stream reconnects by itself while the recording goes on. The timeline's record button records straight onto the timeline: a red region grows at the playhead and the file lands there when you stop. Stream keys are kept encrypted for your Windows user.
- English UI by default, Russian in Settings.

## Requirements

- Windows 10/11 with WebView2 (preinstalled on Windows 11)
- [Rust](https://rustup.rs) with the MSVC toolchain (`rust-toolchain.toml` pins 1.95) and Visual Studio Build Tools (C++)
- Node.js 20+
- `ffmpeg` and `ffprobe` on `PATH`, or next to the executable, or in the folder named by `NEKOVIDEO_FFMPEG_DIR`

## Run

```powershell
npm install
```

```powershell
npm run app:dev
```

`app:dev` first builds `nv-raw` (the camera raw decoder, `src-tauri/nv-raw`) next to the app, then starts it.

## Build an installer

```powershell
npm run app:build
```

The NSIS installer is written to `src-tauri/target/release/bundle/nsis/`. `app:build` builds `nv-raw` in release first and copies it to `src-tauri/binaries/` (git-ignored), from where `src-tauri/tauri.bundle.json` puts it into the installer next to `nekovideo.exe`.

### Where the user's data lives

The same for every build (`npm run app:dev`, the release, an installed copy):

- **Projects** (and their autosaves): `Documents\NekoRMedia`.
- **Settings** (the Player's playlists and folders, layouts, shortcuts, Paint's brushes and the rest the app keeps under `nv.`): `%LOCALAPPDATA%\com.nekovideo.editor\settings.json`, mirrored into the page's storage at start (`src/settingsfile.ts`). The page's storage alone is not enough: it belongs to the address the page is served from, which is `localhost` in the dev build and `tauri.localhost` in the release.
- **Caches, downloaded models, the Downloader's files**: `%LOCALAPPDATA%\com.nekovideo.editor`.

### Size, and how it could be smaller (not done for now)

A release build (2026-12-07) is a 133.6 MB installer and 499.3 MB installed:

| File | Size |
|---|---|
| `ffmpeg.exe` | 231.3 MB |
| `ffprobe.exe` | 231.1 MB |
| `NekoRMedia.exe` (the app, its interface compressed inside) | 30.1 MB |
| `nv-raw.exe` | 6.8 MB |

ffmpeg and ffprobe are over 90% of it: the "full" static build of ffmpeg 7.1 carries every codec in each of the two files. Ways to make it smaller, if the size ever matters:

1. **The shared build** (ffmpeg's libraries as DLLs). `ffmpeg.exe` and `ffprobe.exe` become small and use the same DLLs, so the code is there once instead of twice: about half the size, and nothing in the app changes.
2. **A smaller build with only the codecs the app uses** (gyan.dev's "essentials", or one of our own). Much smaller, but first check that it has everything export (libx264/x265, NVENC/QSV/AMF, ProRes), the picture formats (HEIC, AVIF, JPEG XL, EXR), capture and the Player need.
3. **No `ffprobe.exe`**: read what a file holds through `ffmpeg` instead. Another 231 MB less, but the code that calls ffprobe has to be rewritten and tested again.

Any of these means downloading a different ffmpeg build into `src-tauri/binaries/` and updating its licence text and the table under Third-party licences.

## Updates and releases

An installed copy and a portable folder update themselves from this repository's GitHub Releases (Settings → Updates; `src/update.ts`, `src-tauri/src/update.rs`). They read `latest.json` of the newest release, at start (after 20 s) and every 6 hours, and download only files of `https://github.com/AlexanderPatsukov/NekoRMedia/releases/download/…`, each checked against the signing key's public half in `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`). The installed copy runs the new installer; the portable folder replaces only its own program files (`NekoRMedia.exe`, `ffmpeg.exe`, `ffprobe.exe`, `nv-raw.exe`, the three DLLs and the licence texts) and never touches the data beside them (`assistant\`, `browser\`, `Projects\`, …). A dev build never checks.

**The signing key.** Make it once, on the computer releases are built on:

```powershell
npm run updater:key
```

It writes the secret key to `F:\HardCoding\nekormedia-updater\nekormedia.key` (another folder: `NEKORMEDIA_UPDATER_DIR`), asks for its password (Enter: none), and puts the public key into `tauri.conf.json`, which then needs a commit. The secret key and its password never go into the repository. Keep that folder backed up: **without `nekormedia.key` no new version can reach installed copies**, and a new key would need everyone to install by hand once. To release without typing the password, put it in `password.txt` in the same folder. Until the public key is in `tauri.conf.json`, builds say in Settings that they cannot update themselves.

**A release:**

```powershell
npm run release -- patch          # or minor, major, 1.2.3; --prerelease, --draft to try it out
```

From `main`, clean and equal to `origin/main`: sets the version in `package.json`, `Cargo.toml`, `tauri.conf.json` and `Cargo.lock`, commits "Release vX.Y.Z" and tags it, builds the signed installer, makes and signs `NekoRMedia_X.Y.Z_x64-portable.zip`, writes `latest.json` (its notes are the ROADMAP.md rows added since the last tag), pushes, and publishes the release with all five files. It needs `gh` signed in. When a step fails it says which and takes back the draft release, the tag and the commit it made. A prerelease is not what installed copies see as the newest; to check one, start the app with `NEKORMEDIA_UPDATE_TAG=vX.Y.Z` set, and it reads that release's `latest.json` instead.

## Third-party licences

What matters before the app is **distributed** (an installer given or sold to others). Nothing here applies while it is only built and used yourself. This is a summary, not legal advice.

| Component | Licence | How it is used | What distribution requires |
|---|---|---|---|
| [rawler](https://github.com/dnglab/dnglab) 0.8 (camera RAW decoding) | **LGPL-2.1** | Compiled into `nv-raw.exe` (`src-tauri/nv-raw`), a separate program the app runs; `nekovideo.exe` does not contain it | See below |
| ffmpeg / ffprobe (the "full" build from gyan.dev) | **GPL-3.0** (built with `--enable-gpl --enable-version3`) | Separate programs the app runs | Ship its licence text and say where its source is (gyan.dev / ffmpeg.org). The app's own code is not affected, because it only runs ffmpeg as a separate program |
| [pdf.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist`, PDF import) | Apache-2.0 | Bundled JavaScript | Keep its licence and notices |
| [ag-psd](https://github.com/Agamnentzar/ag-psd) (PSD read/write) | MIT | Bundled JavaScript | Keep its licence text |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) 1.24.4 with DirectML, through the [ort](https://github.com/pykeio/ort) crate (background removal, the render denoiser, the whole-body tracker) | MIT (ort: MIT or Apache-2.0) | `onnxruntime.dll` next to the app, loaded when a model first opens; from Microsoft's NuGet package by `scripts/build-raw.mjs` | Keep its licence text (`onnxruntime-LICENSE.txt`, installed with it) |
| DirectML 1.15.4 (`DirectML.dll`, ONNX Runtime's graphics card backend on Windows) | Microsoft's DirectML licence (not open source); it allows shipping it inside Windows apps built with machine learning frameworks | Next to the app; from Microsoft's NuGet package by `scripts/build-raw.mjs` | Its licence terms (`DirectML-LICENSE.txt`, installed with it); no reverse engineering, notices kept |
| [@mediapipe/tasks-vision](https://github.com/google-ai-edge/mediapipe) 1.2.3 (VTuber face, hand and body tracking) | Apache-2.0 | Bundled JavaScript + WASM; its three model files (face, hand, pose landmarkers, also Apache-2.0) are downloaded on first use after the user agrees | Keep its licence and notices |
| [@pixiv/three-vrm](https://github.com/pixiv/three-vrm) 3.5.5 (VRM avatars) | MIT | Bundled JavaScript | Keep its licence text |
| lucide (icons) | ISC | Bundled JavaScript | Keep its licence text |
| [cpal](https://github.com/RustAudio/cpal) (microphone and system sound for recording) | Apache-2.0 | Compiled into the app | Keep its licence and notices |
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (its ready-made `whisper-server`, the Assistant's voice input) | MIT | Not shipped: downloaded from its GitHub release into `assistant\engine\` beside the program when the person asks, in the Assistant's settings | Keep its licence text |
| Whisper models (GGML files from Hugging Face `ggerganov/whisper.cpp`, OpenAI's weights) | MIT | Downloaded by the user from the Assistant's settings into `assistant\models\` beside the app; not shipped | Nothing while they are not shipped |
| [windows-sys](https://github.com/microsoft/windows-rs) (DPAPI for stream keys) | MIT or Apache-2.0 | Compiled into the app | Keep its licence text |
| [tauri-plugin-updater](https://github.com/tauri-apps/plugins-workspace) 2.14 and [minisign-verify](https://github.com/jedisct1/rust-minisign-verify) (updates and their signatures), with rustls and ring for the downloads | MIT or Apache-2.0 (minisign-verify: MIT; ring: Apache-2.0 and ISC) | Compiled into the app | Keep their licence texts |
| Inter (`@fontsource-variable/inter`) | OFL-1.1 | Bundled font | Keep its licence text; the font may not be sold on its own |
| Dela Gothic One (`@fontsource/dela-gothic-one`, the Player's Anime look; its vertical text uses a small subset of it, `src/music/art/tategaki.woff`) | OFL-1.1 | Bundled font | Keep its licence text; the font may not be sold on its own |

### Placeholder art: the Player's Anime look

The Anime look shows Reimu Hakurei (Touhou Project, © Team Shanghai Alice) in fan art found on [Danbooru](https://danbooru.donmai.us), all rated general, with transparent backgrounds. **These are placeholders for personal use: replace them with art the project owns or has licensed before the app is sold or distributed.** The files are in `src/music/art/`.

| File | Artist | Danbooru post | Original source |
|---|---|---|---|
| `reimu-6714582.webp` (home page) | u_u_zan | [#6714582](https://danbooru.donmai.us/posts/6714582) | gensoueclipse.jp |
| `reimu-2625660.webp` (home page) | izumo_neru | [#2625660](https://danbooru.donmai.us/posts/2625660) | [X / Twitter](https://twitter.com/24h_sleep/status/829571464164687872) |
| `reimu-6857799.webp` (home page) | gunjou_row | [#6857799](https://danbooru.donmai.us/posts/6857799) | pixiv 113242470 |
| `reimu-9386452.webp` (home page) | makir | [#9386452](https://danbooru.donmai.us/posts/9386452) | pixiv 130985089 |
| `reimu-3873050.webp` (the mascot in the side panel) | momendoufu | [#3873050](https://danbooru.donmai.us/posts/3873050) | [pixiv FANBOX](https://www.pixiv.net/fanbox/creator/28985451/post/979929) |

### LGPL and rawler

The LGPL lets a closed-source or paid program use the library, on three conditions when the program is distributed:

1. Say that rawler is included under the LGPL-2.1 and include the licence text.
2. Make rawler's source available, including any changes made to it. A link to the original repository is enough while it is unchanged.
3. Let users replace the library with their own build of it and run the program with that build.

Rust links libraries statically, so a library built into `nekovideo.exe` could not be swapped. That is why rawler lives in its own program, `nv-raw.exe`: the app runs it like ffmpeg (`nv-raw <file>` writes the decoded picture to its output) and does not link rawler itself. The LGPL then covers only `nv-raw`:

- `src-tauri/nv-raw` is licensed LGPL-2.1-or-later. Publish its source with each release (the folder, or a repository with it).
- Users meet condition 3 by building `nv-raw` themselves, with their own rawler if they like, and putting their `nv-raw.exe` next to `nekovideo.exe`, or in the folder named by `NEKOVIDEO_RAW_DIR`.
- The rest of the app can stay closed.

Before a release, still ship the LGPL-2.1 text and the notice from condition 1, for example in the installer's licence page or in a `THIRD-PARTY.txt` next to the program.

## Test Paint

Runs Paint's tests in headless Chrome or Edge (no extra packages; `CHROME_PATH` picks the browser): file formats written and read back (PNG 16-bit, TIFF 8/16-bit with layers, PSD 8/16-bit, `.nvpaint`), undo history with the scratch disk, 16-bit precision through filters and curves, layer bounds on the GPU, and Lab channel edits. It starts its own Vite server on port 1431, so it can run next to `npm run app:dev`. In a running dev server the same tests are at `/tests/paint/index.html`.

```powershell
npm run test:paint
```

## Measure speed

Times the editor's preview and Paint in the real app, on your graphics card, and writes `bench-results.md` (and `.json`). It makes test clips with the bundled ffmpeg once (H.264 8/10-bit, 4K60, MKV, HEVC 8/10-bit, ProRes, VP9 8/10-bit, AV1 8/10-bit, each frame numbered in the picture), starts the dev app (`tauri dev`, serving the dev server itself, so `npm run app:dev` must not be running) and drives it:

- editing: which formats play without a remux or proxy and how long those take, missed frames playing each format, 4K60 and three 1080p60 layers with effects, paused seeks and frame steps (time and whether the right frame shows), sound and picture against the playback clock, the monitor against the exporter for every blend mode and effect, and the memory of the app and its WebView2;
- Paint: ten-layer pictures of 4000² and 8000² (and 4000² 16-bit): brush frames, eyedropper, selections, Liquify, every filter and adjustment, with the pixels read back from the graphics card counted.

Nothing it does is saved (projects, pictures and settings stay as they were). Close NekoRMedia first.

```powershell
npm run bench            # both
npm run bench -- paint   # Paint only
npm run bench -- video   # editing only
```

## Test the exporter

Renders a small keyframed project end to end. `NV_TEST_MEDIA` must point to a folder containing `gameplay.mp4`, `facecam.mkv` and `overlay.png`.

```powershell
$env:NV_TEST_MEDIA = "D:\test-media"; cargo test --manifest-path src-tauri/Cargo.toml --lib renders_keyframed_project
```

## Layout

| Path | What it does |
|---|---|
| `src-tauri/src/export.rs` | Audio mix, per-clip ffmpeg decoders, compositing loop, encoder pipe |
| `src-tauri/src/composite.rs` | Parallel affine compositor (bilinear, premultiplied alpha) |
| `src-tauri/src/fx.rs` | Effects, transitions and fades for export (must match `src/fx.ts` and `src/gl.ts`) |
| `src-tauri/src/model.rs` | Project model and keyframe interpolation (must match `src/keyframes.ts`) |
| `src-tauri/src/media.rs` | Probe, remux/proxy, thumbnails, waveforms |
| `src-tauri/src/clipboard.rs` | Clipboard files, images and text |
| `src-tauri/src/imageio.rs`, `src-tauri/src/heic.rs` | Pictures through ffmpeg (HEIC grids, AVIF with alpha, JPEG XL, EXR…); HEIC writing (HEVC tiles in a HEIF grid) |
| `tests/paint`, `scripts/test-paint.mjs` | Paint's tests and their headless runner |
| `src/monitor.ts` | Program monitor and gizmo |
| `src/timeline.ts`, `src/edits.ts` | Timeline drawing, interaction and edit operations |
| `src/effects.ts` | Effect Controls and keyframe lane |
| `src/fx.ts`, `src/gl.ts` | Effect registry, transition maths and the WebGL2 monitor renderer |
| `src/tools.ts`, `src/keymap.ts` | Trim-style edit tools; Resolve / Premiere key maps |
| `src/library.ts`, `src/anims.ts` | Effects tab: effects, looks, animation presets, transitions |
| `src/templates.ts`, `src/thumbs.ts` | Title and user templates; thumbnail editor |
| `src/player.ts` | Playback clock and media elements |
| `src/audiofx.ts`, `src/meters.ts`, `src-tauri/src/audio.rs` | Live audio effects, meters; silence detection, loudness, denoise |
| `src/silence.ts`, `src/timefx.ts`, `src/markers.ts` | Jump cuts and ducking; freeze frame and speed ramps; markers and chapters |
| `src/scopes.ts`, `src/parity.ts` | Video scopes; monitor-vs-export check |
| `src/thumbprev.ts` | YouTube-style thumbnail preview and A/B |
| `src/exportqueue.ts`, `src/relink.ts`, `src-tauri/src/files.rs` | Export queue; relinking; version history files |
| `src-tauri/src/lut.rs` | .cube parsing and trilinear lookup (matches the 3D texture in `src/gl.ts`) |
| `src/capture.ts`, `src/capconfig.ts`, `src/capscene.ts`, `src/recstate.ts` | The Record tab (OBS-like docks and settings window); its sources and scenes turned into one capture run that every scene fits; drawing the HUD layers and moving them with the mouse; the recording shown on the timeline |
| `src-tauri/src/capture.rs`, `src-tauri/src/capaudio.rs` | Screen/camera capture and the layer stack with HUD pictures, encoding to a file and RTMP streams in one ffmpeg run; the sound mixer (cpal) and its clock; stream keys (DPAPI) |
| `src-tauri/nv-raw` | The camera raw decoder (rawler, LGPL-2.1) as a separate program; `src-tauri/src/raw.rs` runs it |
| `src/calendar/`, `src-tauri/src/calendar/` | The Calendar app: events, tasks and birthdays with repeats (own RRULE subset), the reminder schedule, Windows toasts with Done and Snooze, the tray icon |

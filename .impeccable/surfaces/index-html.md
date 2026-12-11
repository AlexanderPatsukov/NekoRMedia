---
version: 1
slug: "index-html"
primary_target: "index.html"
related_targets: ["src"]
---

## Scope

Whole editor window (index.html + src/): menu bar, media bin, program monitor, effect controls, timeline, export and settings dialogs. Mode: Operate.

## Audience and job

YouTube creators with Premiere muscle memory who assemble, transform, keyframe and export 4K / 1080p / Shorts videos.

## Direction contract

THESIS: The editor a Premiere user already knows, done cleaner and faster. Canonical panels in canonical places, with no novelty layout and no costume.
OWN-WORLD: Flat graphite panels (#1e1e1e app, #232323 panel, #2b2b2b raised, #333 hairlines), #d4d4d4 text, #8c8c8c secondary. Premiere blue #2d8ceb for selection, playhead and focus. Clip series: violet video #8e7cc3, green audio #4caf6a, ochre stills #c9a04a, rose text #c97a9a. Inter at 11 to 12 px, tabular numerals, 2–3 px radii, hairline dividers, no shadows on panels.
STORY: Drop or paste media, and it lands on the timeline linked by path. Select a clip, drag it in the monitor, and keyframes appear in Effect Controls and on the clip. Export to MP4.
FIRST VIEWPORT: Top menu bar with workspace tabs and an Export button. Row 1: Project bin left (~22%), Program monitor centre with the transform gizmo and a blue timecode, Effect Controls right (~26%) with its own keyframe lane. Row 2: timeline across the full width, with track headers left, a ruler, V3–V1 / A1–A2 lanes and a blue playhead. The primary action, Export, sits top right.
FORM: Category standard (canon), chosen by the user over the roll; seed:2fd1a65a069335a2.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

Signature interaction: on-canvas transform gizmo (move, corner scale with Shift for free aspect, rotate outside corners, anchor drag) that writes keyframes live when the stopwatch is on. Motion grammar: instant, no fades; state changes take 0–90 ms.

## Unresolved

Graph editor for value curves (not in v1).

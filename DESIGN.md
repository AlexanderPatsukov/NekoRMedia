---
name: NekoVideo
description: A fast desktop video editor for YouTube, in the Premiere idiom, done cleaner.
colors:
  premiere-blue: "#2d8ceb"
  premiere-blue-hi: "#4ea0f0"
  premiere-blue-dim: "rgba(45, 140, 235, 0.16)"
  clip-video-violet: "#8e7cc3"
  clip-audio-green: "#4caf6a"
  clip-still-ochre: "#c9a04a"
  clip-text-rose: "#c97a9a"
  danger-red: "#e5534b"
  ok-green: "#5fbf7f"
  guide-magenta: "#e04fd0"
  well-black: "#151515"
  field-black: "#1a1a1a"
  lane-black: "#1b1b1b"
  app-graphite: "#1e1e1e"
  panel-graphite: "#232323"
  panel-raised: "#2b2b2b"
  control-graphite: "#313131"
  hover-graphite: "#383838"
  hairline: "#333333"
  hairline-strong: "#3d3d3d"
  text-primary: "#d4d4d4"
  text-secondary: "#9a9a9a"
  text-tertiary: "#8c8c8c"
typography:
  timecode-big:
    fontFamily: "Inter Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 500
    lineHeight: 1.35
    fontFeature: "\"tnum\" 1, \"cv11\" 1"
  title:
    fontFamily: "Inter Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 650
    lineHeight: 1.35
  panel-label:
    fontFamily: "Inter Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: 1.35
  body:
    fontFamily: "Inter Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.35
    fontFeature: "\"tnum\" 1, \"cv11\" 1"
  timecode:
    fontFamily: "Inter Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "12.5px"
    fontWeight: 550
    lineHeight: 1.35
    letterSpacing: "0.01em"
    fontFeature: "\"tnum\" 1"
  meta:
    fontFamily: "Inter Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.35
  canvas-label:
    fontFamily: "Inter Variable, sans-serif"
    fontSize: "10.5px"
    fontWeight: 600
    lineHeight: 1
rounded:
  hair: "2px"
  control: "3px"
  panel: "4px"
  dialog: "6px"
spacing:
  gutter: "4px"
  tight: "6px"
  base: "8px"
  panel-x: "10px"
  dialog-x: "16px"
components:
  button:
    backgroundColor: "{colors.control-graphite}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "26px"
  button-hover:
    backgroundColor: "{colors.hover-graphite}"
  button-primary:
    backgroundColor: "{colors.premiere-blue}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "26px"
  button-primary-hover:
    backgroundColor: "{colors.premiere-blue-hi}"
  icon-button:
    backgroundColor: "transparent"
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.control}"
    size: "26px"
  icon-button-on:
    backgroundColor: "{colors.premiere-blue-dim}"
    textColor: "{colors.premiere-blue}"
  input:
    backgroundColor: "{colors.field-black}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "0 8px"
    height: "26px"
  select:
    backgroundColor: "{colors.lane-black}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "0 22px 0 8px"
    height: "24px"
  panel:
    backgroundColor: "{colors.panel-graphite}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.panel}"
  panel-header:
    backgroundColor: "{colors.panel-graphite}"
    typography: "{typography.panel-label}"
    padding: "0 10px"
    height: "28px"
  workspace-tab:
    textColor: "{colors.text-secondary}"
    padding: "0 10px"
    height: "36px"
  workspace-tab-on:
    textColor: "{colors.text-primary}"
  track-toggle-solo-on:
    backgroundColor: "{colors.clip-still-ochre}"
    textColor: "#141414"
    rounded: "{rounded.hair}"
    size: "20px"
  menu-item-hover:
    backgroundColor: "{colors.premiere-blue}"
    textColor: "#ffffff"
    rounded: "{rounded.hair}"
    height: "26px"
  dialog:
    backgroundColor: "{colors.panel-graphite}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.dialog}"
---

# Design System: NekoVideo

## Overview

**Creative North Star: "The Familiar Bench"**

NekoVideo is the editor a Premiere user already knows, laid out on a cleaner bench. Every panel sits where muscle memory expects it: Project bin left, Program monitor centre, Effect Controls right, Timeline full width below, menu bar and workspace tabs across the top. Nothing is reinvented and nothing is dressed up. The craft is in the restraint: flat graphite panels separated by hairlines and a 4px gutter, one blue that means "this is selected, this is now, this has focus", and four clip hues that let a dense timeline be read at a glance.

Density is professional: 12px Inter with tabular numerals, 26px controls, 27px property rows, 28px panel headers. The canvas surfaces (monitor, timeline lanes, keyframe lane) are drawn, not laid out, and they use the same palette as the DOM so the two never read as different products. Motion is instant: state changes snap (no fades, no slides); the only transition in the build is the export progress fill (90ms linear), dropped under reduced motion.

**Key Characteristics:**
- Canonical Premiere panel geometry, no novelty layout.
- Flat graphite surfaces, depth by tone steps and 1px hairlines; no panel shadows.
- One interaction colour (Premiere blue) for selection, playhead, focus, active tab, live values.
- Four clip-kind hues used as data colour on the timeline, bin thumbnails and swatches.
- Inter at 10.5 to 13px, tabular numerals everywhere numbers move.
- Instant state changes, 0 to 90ms; no fades.

## Colors

A graphite ladder from near-black wells to raised controls, one saturated blue for interaction, and four muted clip hues for media kinds.

### Primary
- **Premiere Blue** (premiere-blue): selection outlines (2px on timeline clips), the playhead line and its pentagon head in ruler, monitor scrubber and keyframe lane, the transform gizmo frame, focus rings (1.5px outline, 1px offset), the active workspace-tab and panel-tab underline (2px), the primary Export button, menu-item hover fill, marquee and in/out range tints, inline edit field borders.
- **Bright Blue** (premiere-blue-hi): blue as *text* on graphite: the current-time timecode, scrubbable property values, armed stopwatches and keyframe-add buttons, link buttons, primary-button hover.
- **Blue Wash** (premiere-blue-dim): toggled icon buttons, selected bin rows (with a 1px inset blue ring at 50%), splitter hover.

### Secondary
- **Video Violet** (clip-video-violet), **Audio Green** (clip-audio-green), **Still Ochre** (clip-still-ochre), **Text Rose** (clip-text-rose, also used for solid clips): the clip-kind series. On the timeline the clip body is the hue mixed 42% over lane-black, the 15px label strip 90%, with label text in #121212 at 600 10.5px. The same hues fill 10px swatches in Effect Controls and tint bin thumbnails.
- **Still Ochre doubles as the Solo-on fill** for audio track S buttons (with #141414 text): the one non-blue toggle state, so solo never reads as selection.

### Tertiary
- **Guide Magenta** (guide-magenta): dashed (4/3) snap guides in the Program monitor only.
- **Signal Red** (danger-red) and **Signal Green** (ok-green): offline-media badges, error toasts and export result lines. Offline clips draw as #5a2020 body with #a33 label strip.

### Neutral
- **Well Black** (well-black): monitor surround and bin thumbnail wells: the darkest surface, framing the picture.
- **Field Black** (field-black): text inputs, textareas, progress track, and the top bar background.
- **Lane Black** (lane-black): timeline canvas ground, select fields, bin search field, monitor scrubber ground. Video lanes are #1f1f1f, audio lanes #1d1f1d (a faint green cast), lane separators #2a2a2a, video/audio divider 2px #3a3a3a.
- **App Graphite** (app-graphite): the window behind the panel gutter.
- **Panel Graphite** (panel-graphite): every docked panel, panel header, timeline ruler, dialog.
- **Raised Panel** (panel-raised): menus and select option lists. Effect Controls section headers sit a half-step lighter at #262626 with #2c2c2c row rules.
- **Control Graphite** (control-graphite) and **Hover Graphite** (hover-graphite): button rest and hover; active press drops to #2a2a2a.
- **Hairline** (hairline) and **Strong Hairline** (hairline-strong): panel borders and dividers; control borders and vertical separators.
- **Text Primary / Secondary / Tertiary** (text-primary, text-secondary, text-tertiary): labels and values; inactive tabs, track names, dialog field labels; metadata, placeholders, empty-state copy, keyframe-lane ruler labels.

### Named Rules
**The One Blue Rule.** Blue means selection, the current time, focus or an armed control, and nothing else. It is never decoration, never a section colour, never a heading.

**The Data Hue Rule.** Violet, green, ochre and rose identify media kinds. They appear on clips, swatches and thumbnails, never on chrome. Solo-on borrowing ochre is the single, recorded exception.

## Typography

**Display Font:** none. **Body Font:** Inter Variable (bundled via @fontsource-variable/inter), falling back to Segoe UI, system-ui.

**Character:** One family at small sizes, weight doing the hierarchy. Tabular numerals (`tnum`) and the open-digit alternate (`cv11`) are on for the whole body, because timecodes and property values change under the cursor and must not jitter.

### Hierarchy
- **Timecode Big** (500, 17px): the timeline's current-time readout, in bright blue.
- **Title** (650, 13px): dialog titles. Brand name is 650 12.5px.
- **Panel Label** (600 to 650, 11.5px): panel tabs, Effect Controls section headers, track IDs (V1, A1).
- **Body** (400, 12px, 1.35): menu items, property names, buttons, bin names (550).
- **Timecode** (550, 12.5px, 0.01em): monitor timecodes; current time in bright blue, duration in text-secondary.
- **Meta** (400, 11 to 11.5px): bin metadata, footers, dialog field labels, shortcut hints, export summary.
- **Canvas Label** (600 10.5px on clips; 400 10px on rulers): text drawn into canvas.

### Named Rules
**The Weight-Not-Size Rule.** The ramp spans 10px to 17px. Hierarchy comes from weight (400 / 550 / 600 / 650) and colour (primary / secondary / tertiary), not from large type. No uppercase labels, no letter-spaced captions.

## Layout

A fixed desktop workspace: a 36px top bar over a CSS grid of docked panels with a 4px gutter, separated by invisible splitters that tint blue-dim on hover or drag. Top row: Project bin, Program monitor, Effect Controls (the latter split into a property list and a sticky keyframe lane, min 236px / max 40%). Bottom row: the Timeline, full width, with a 200px track-header column, a 30px ruler, 56px video tracks and 52px audio tracks.

Rhythm is tight and mostly 4/6/8/10px: panel headers pad 10px horizontally, toolbars 6px, property rows 27px tall with 4px column gaps, dialogs 16px horizontally with 12px form gaps. The window never scrolls; panels scroll internally with 10px slim scrollbars (thumb #3a3a3a, inset 2px by a panel-coloured border).

## Elevation & Depth

Docked surfaces are flat. Depth is a tone ladder (well-black, lane-black, app, panel, raised, control, hover) plus 1px hairlines. Shadows exist only on things that float above the workspace and are dismissed: menus, toasts, the drag chip and dialogs.

### Shadow Vocabulary
- **Float** (`box-shadow: 0 6px 18px rgba(0,0,0,0.45)`): drag chip.
- **Toast** (`box-shadow: 0 8px 24px rgba(0,0,0,0.45)`): toasts.
- **Menu** (`box-shadow: 0 10px 30px rgba(0,0,0,0.5)`): menus and context menus.
- **Modal** (`box-shadow: 0 24px 60px rgba(0,0,0,0.6)`): dialogs, over a 50% black backdrop.

### Named Rules
**The Docked-Is-Flat Rule.** A panel, header, row or track never casts a shadow. Only transient overlays lift.

## Shapes

Barely rounded, rectilinear. Controls and fields take 3px; panels and menus 4px; dialogs 6px; small inner pieces (thumbnails, swatches, track toggles, inline edit fields, stopwatches) 2px. Timeline clips are 3px-rounded rectangles. Borders are always 1px; the only 2px strokes are tab underlines, the selected-clip outline and the drop overlay.

Keyframe marks follow After Effects shape grammar, 10px across in the Effect Controls lane: a **diamond** for linear, a **half-hourglass** on whichever side is eased (both sides for Easy Ease, so it reads as an hourglass), and a **square** for hold. Unselected marks are text-primary with a #111 stroke; selected marks are Premiere Blue with a #bfe0ff stroke. On timeline clips, keyframes show as 4px white diamonds along the clip's bottom edge. The playhead head is a downward pentagon in Premiere Blue.

## Components

### Buttons
- **Shape:** gently squared (3px), 26px tall, 1px strong-hairline border.
- **Default:** control graphite, text primary; hover hover-graphite; press #2a2a2a; disabled 50% opacity.
- **Primary:** Premiere Blue fill and border, white 600 text; hover bright blue. One per surface: Export in the top bar, the confirm action in a dialog.
- **Icon button:** 26px square, transparent, text-secondary icon; hover fills hover-graphite and lifts the icon to primary; toggled-on uses blue icon on blue wash. Sizes 32x30 (transport), 22, 20, 16x18.
- **Track toggle:** 20px square letter button (S for solo) with a 1px border; on, it fills Still Ochre.

### Inputs / Fields
- **Style:** field-black ground, 1px strong-hairline border, 3px radius, 26px tall; selects 24px (22px small) with a drawn chevron.
- **Focus:** the border turns Premiere Blue; no glow.
- **Scrub values:** bright-blue tabular numbers that drag horizontally (ew-resize cursor), dotted underline on hover, and become a 20px inline field with a blue border on click.

### Navigation
- **Menu bar:** flat text buttons, 5px 9px padding, hover-graphite on hover or open.
- **Workspace tabs:** full-height 36px text tabs in text-secondary; active turns text-primary with a 2px blue underline.
- **Panel tab:** 600 11.5px label with a 2px blue underline in a 28px header.
- **Menus:** raised graphite, 4px radius, 26px items; hover fills solid Premiere Blue with white text (the Premiere/Windows convention).

### Panels
- **Corner Style:** 4px. **Background:** panel graphite. **Border:** 1px hairline. **Shadow:** none.
- **Header:** 28px with hairline bottom rule. Empty states are centred, text-tertiary, with a single 600 headline in text-primary and a link-style action.

### Timeline Clip (signature)
Rounded 3px block in its kind hue: a 15px solid label strip carrying the name (and speed %), then thumbnails at 85% opacity (video, stills) or a pale green waveform (audio). Hidden or muted tracks dim the clip. Selection is a 2px Premiere Blue outline; unselected clips carry a 1px 50% black outline.

### Transform Gizmo (signature)
On the Program monitor: a 1px Premiere Blue frame with eight 8px white square handles at corners and edge midpoints, and a white crosshair-in-circle anchor point. Dragging writes keyframes live; magenta dashed guides appear on snap.

### Effect Controls Keyframe Lane (signature)
A #161616 lane with the clip's range lifted to #262626 between #3c3c3c edge rules, a #202020 ruler band aligned with the clip-name row, #3a3a3a interpolation lines, the keyframe shapes above, and its own blue playhead.

## Scoped World: the Player's Anime look

The Player tab has looks the user picks (YouTube, BetterTube, Anime, Compact). The Anime look (`.mp.manga`, also on the mini player) is the one with a world of its own: a manga volume, black ink on newsprint with the accent as a second printing ink, and its own home page. Everything above stays the rule for the rest of the app; inside `.mp.manga` this section wins. Surface brief: `.impeccable/surfaces/src-music-panel-ts.md`.

- **Paper and ink:** newsprint #f5f3ee (app), #edeae3 (side panel), #e3dfd6 (pressed), #fbfaf7 (paper of panels and cards); ink #17151c for text, rules and inked panels, #46434c secondary, #5b5761 tertiary (all at least 4.5:1 on the paper). No tinted paper: the accent (the user's swatch, `--blue`; the look turns the default red into violet) is a spot ink only, on the art's duotone, the play buttons, active text and focus rings. `--mg-v` is the accent mixed 72% into the ink (55% for the light amber and green), at least 4.5:1 with white on it and on the paper.
- **Type:** Dela Gothic One (`--mg-disp`, Latin and Cyrillic) for the hero title, section heads, the lettering on panels, spine titles and volume numbers; Inter for everything else. The vertical margin note 音楽は永遠に uses "NR Tategaki", a 2 KB subset of Dela Gothic One with only those characters.
- **Art as print:** pictures are printed, not pasted. Reimu (WebP with transparent backgrounds, Danbooru placeholders credited in the README) goes through the SVG duotone filter `#mh-duo` (ink to accent to paper, kept in step with the accent by `syncDuo()`), with a dot screentone masked by the figure and seeded speed lines behind. Mix covers with pictures get the same duotone.
- **Panels, not cards:** frames are 2-2.5 px ink rules with square corners (1-3 px). Recommended is a page of panels: the first (the mix of the day) takes four cells where there are four columns or more; folded it is two rows, and "Show all" only shows when panels are hidden. A panel with no picture has its name lettered large in the display face from its foot (an artist's mix: the artist alone); every third one is inked black with the lettering in paper. The track count sits in the corner like a volume number. Hover inks the frame heavier; nothing lifts or casts a shadow.
- **A caption, not a slogan:** the hero has no tagline and no stats line. Under the title sits a narration box (the square caption of a manga panel: 2 px ink rule, square corners, Inter) with one plain sentence on what today's mix holds, the artists in bold ("Today's mix: Hoshino Rin, Aoi Kurose and 7 more"), and an ink play square at its end; a click plays the mix. With nothing in the library it says where to begin and adds a folder. The first button resumes the last played track when there is one, else plays the library.
- **Recently played is a contents page:** read straight across, never rotated. Columns at least 440 px wide (one on a narrow window), each row a 46 px cover (or screentone), the title and the artist, a dotted leader and when it was played ("3 minutes ago"), as in a volume's table of contents. The leader gives way first, so titles keep their room; a title that still does not fit ends in an ellipsis and is whole in the tooltip. The playing row takes the accent on its cover rule and title.
- **Side panel:** Home, Queue, Library, Albums, Recent; Playlists; Sources (YouTube, SoundCloud, Local music with the folders); the mascot at the foot with a speech bubble (a click plays the mix of the day).
- **The desktop widget wears the look too:** its window (`widget.html`, `html[data-look]` from the Player's state) follows whichever look the Player has: YouTube (the dark card, a white play button), Compact (the editor's greys, 4 px corners, the accent play button), BetterTube (the violet night gradient with the accent glowing, gradient play button and progress), Anime (paper #fbfaf7, a 1.5 px ink frame, square corners, `--mg-v` play button with a hard ink offset shadow, light colour scheme).
- **Motion:** short ink-stamp entrances (scale, translate and opacity, 0.16-0.18 s, ease-out) when the home page opens and when the picture changes; nothing moves under reduced motion.
- **Not here:** lavender paper, pill-shaped everything, icon-in-a-circle stamps, count pills, 01/02/03 panel numbers, hover lift with soft shadows, three-beat slogans, oval speech balloons, text rotated to run down a spine.

## Do's and Don'ts

### Do:
- **Do** keep panels where Premiere puts them: bin left, Program centre, Effect Controls right, Timeline below.
- **Do** use Premiere Blue (#2d8ceb) only for selection, playhead, focus and armed state; use the bright variant (#4ea0f0) when blue is text.
- **Do** set every changing number in tabular figures.
- **Do** separate surfaces with 1px hairlines and tone steps, keeping docked panels shadowless.
- **Do** draw keyframes as diamond (linear), half-hourglass (eased side) and square (hold).
- **Do** make state changes instant; the only permitted transition is 90ms linear progress, removed under reduced motion.

### Don't:
- **Don't** add shadows, gradients or glows to docked panels, rows or tracks.
- **Don't** use clip-kind hues on chrome, headers or buttons (Solo-on ochre excepted).
- **Don't** introduce fades, slides or eased UI transitions.
- **Don't** use type larger than 17px, uppercase labels, or tracked-out captions in the editor chrome.
- **Don't** invent layout: no floating cards, sidebars-as-heroes, or decorative panels.

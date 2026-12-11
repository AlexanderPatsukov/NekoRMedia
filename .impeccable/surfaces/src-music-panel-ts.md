---
version: 1
slug: "src-music-panel-ts"
primary_target: "src/music/panel.ts"
related_targets: ["src/styles.css"]
---

## Scope

The Player tab's "Anime" look (src/music/panel.ts + src/styles.css, class `.mp.manga`): home, side nav, list views, the bottom bar, the stage, the mini player. One option among the looks (YouTube, BetterTube, Compact stay as they are). Mode: Operate.

## Audience and job

The app's owner and people like them: a local music and music-video library plus YouTube / SoundCloud finds, played for hours while doing other things. Jobs: start something good with one click, find a track, keep the queue going.

## Direction contract

THESIS: A music player drawn like a manga volume, not YouTube in other colours: a home page that opens the book (hero splash, auto-mixes, recently played), ink on lavender paper, the player bar as the last panel of the page.
OWN-WORLD: Lavender paper #f4f0fb / #ebe4f8 panels, ink #1c1830 text, #5d5578 secondary, violet #7c4dff accent (the accent swatch still rules), hairline ink rules 1.5 px. Dela Gothic One for display (hero, section heads, big counts), Inter for everything else. Art: Reimu Hakurei (Danbooru, transparent backgrounds) printed as a duotone (ink -> violet -> paper) with a halftone screentone and speed lines; a chibi mascot peeks from the nav's foot with a speech bubble; vertical Japanese text (音楽は永遠に) as a margin note. Square-ish panels with 4-6 px radii and a 2 px ink border on the hero, not soft glass.
STORY: Open the Player -> Home: "Моя музыка" splash with Listen / Shuffle -> Recommended row: auto-mixes (Mix of the day, by artist, Forgotten, Favourites, Clips, New), then playlists, albums, folders, "Create playlist" -> Recently played -> one click plays; the bar below shows the big cover, a round violet play, the waveform seek.
FIRST VIEWPORT: Left nav (Home, Queue, Library, Albums, Playlists +, Sources: YouTube, SoundCloud, Local music) with the mascot at its foot; top search across the main column; hero panel (title, tagline, two buttons, Reimu art breaking out of the frame on the right); a row of recommended cards with track-count badges; recently played below; the bar across the bottom.
FORM: Pinned by the user's reference image; seed: none (pinned). User: "манга чернобелый", "переосмыслить дизайн ютуба а не прям просто стили на кнопки накинуть", "Автомиксы всему сделать надо", "Reimu Hakurei".
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

Signature interaction: the home's auto-mix cards — one click plays a mix made from your own listening (play counts and recency kept locally), with no network and no AI claim. Motion grammar: short ink-stamp entrances (120-180 ms, translate + opacity), none under reduced motion.

## Unresolved

The Danbooru art is a placeholder credited in the README; replace it before any sale.

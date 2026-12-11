// Downloads and library tracks into the video project: added to the Project panel, or placed on the timeline at the
// playhead (one after another), as one undo step. The Player and Downloader tabs use it; the workspace switch goes
// through an event main.ts listens to.
import { placeSequential } from "../clipboard";
import { importPaths } from "../media";
import { S, commit, emit, snapshot } from "../store";

/** Adds files to the project's media (files already there are not added twice). How many are in it now. */
export async function addToProject(paths: string[]): Promise<number> {
  if (!paths.length) return 0;
  const items = await importPaths(paths);
  return items.length;
}

/** Adds files to the project and places them on the timeline from the playhead; then the Editing tab opens. */
export async function placeOnTimeline(paths: string[]): Promise<number> {
  if (!paths.length) return 0;
  const before = snapshot();
  const items = await importPaths(paths);
  if (!items.length) return 0;
  const made = placeSequential(items, S.time);
  S.selClips = new Set(made.map((c) => c.id));
  commit(before);
  emit("selection", "project");
  goToWorkspace("edit");
  return items.length;
}

/** Opens another workspace tab ("edit", "music", "grab"…). */
export function goToWorkspace(id: string) {
  window.dispatchEvent(new CustomEvent("nv-workspace", { detail: id }));
}

// The main window's side of the Assistant's layer over the screen (Skydive mode): its own pointer that flies to each
// step with a few words of what it does, and the notes it puts on the screen. The layer's windows are made and drawn by
// Rust (src-tauri/src/assistant/overlay.rs) and the page assistant-overlay.html; this only tells them what to show.
// A failure here never stops a step: the layer is a picture of the work, not the work.
import { invoke } from "../applog";

/** where the pointer goes: a point of the last screen_shot (its pixels), an element from ui_tree, the box that has
 *  the keyboard, the middle of the program in front, the mouse pointer; nothing for "where it is" */
export type Spot = { pic: [number, number] } | { element: number } | { focus: true } | { front: true } | { pointer: true };
/** act: a step; think: the model is writing (dots); wait: the Assistant waits for the person */
export type Mood = "act" | "think" | "wait";

// one after another, as they were given: words sent after a flight never land before it
let queue: Promise<unknown> = Promise.resolve();
const cmd = <T = unknown>(c: Record<string, unknown>): Promise<T> => {
  const r = queue.then(() => invoke<T>("assistant_overlay", { cmd: c }));
  queue = r.catch(() => {});
  return r;
};
const quietly = (p: Promise<unknown>) => void p.catch(() => {});

/** the longest a step waits for the pointer to arrive */
const MAX_FLY = 400;

/** A request in Skydive begins: rings replace the purple frame where the Assistant presses (when the pointer is on). */
export const layerStart = (rings: boolean) => quietly(cmd({ do: "start", rings }));
/** the request ended: the frames are as before for the next one */
export const layerEnd = () => quietly(cmd({ do: "end" }));

/** The pointer to a place with words; resolves once it has arrived (200–350 ms), so the step comes after it. */
export async function fly(at: Spot | null, say: string, mood: Mood = "act"): Promise<void> {
  const r = await cmd<{ ms: number }>({ do: "fly", at, say, mood }).catch(() => ({ ms: 0 }));
  if (r.ms > 0) await new Promise((done) => setTimeout(done, Math.min(MAX_FLY, r.ms)));
}
/** The pointer stays where it is with new words. */
export const say = (words: string, mood: Mood = "act") => quietly(cmd({ do: "fly", at: null, say: words, mood }));
/** the work is over: the pointer fades in 2 s (unless the next request takes it on) */
export const layerDone = () => quietly(cmd({ do: "done" }));
/** Esc twice: the pointer goes now, with the notes that have a time (those to stay until taken away stay) */
export const layerStop = () => quietly(cmd({ do: "stop" }));

/** Notes on the screen (already in pixels of the last picture); answers their ids and how many are shown. */
export const putNotes = (args: Record<string, unknown>) => cmd<{ ids: string[]; on_screen: number }>({ ...args, do: "notes" });
/** one note by its id, or all of them */
export const clearNotes = (id?: string) => cmd<{ on_screen: number }>({ do: "clear", id: id ?? null });
/** the notes and the pointer, all of it */
export const clearLayer = () => cmd<{ on_screen: number }>({ do: "clearall" });

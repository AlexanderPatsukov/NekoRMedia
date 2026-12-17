// What the MCP tools need from the app's shell (main.ts), handed over once it is made: the tools cannot import
// main.ts, which imports them.
import type { EditCmd } from "../keymap";
import type { MediaItem } from "../model";

export interface McpHost {
  /** the programs, as the home screen lists them */
  apps(): { id: string; name: string; open: boolean; unsaved: boolean }[];
  /** the program shown now, "home" for the home screen; the tab for the video editor */
  current(): { app: string; tab: string };
  /** opens the program and shows it (its first tab, or the tab named) */
  show(app: string, tab?: string): void;
  /** the video editor's commands, as its shortcuts run them */
  commands: Record<EditCmd, () => void>;
  /** puts media on the timeline at the playhead, one after another */
  place(items: MediaItem[]): void;
}

let host: McpHost | null = null;
export const setMcpHost = (h: McpHost) => void (host = h);
export function mcpHost(): McpHost {
  if (!host) throw new Error("the app is still starting");
  return host;
}

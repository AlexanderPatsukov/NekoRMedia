// A browser tab's page is a window of its own, drawn over the app's page: a dialog or menu of the app opened over it
// would sit under the page. While one is open, a picture of the page stands in its place and the page itself hides.
// Dialogs and menus of ui.ts are noticed by themselves (they are put on <body>); the browser's own popups call
// coverBrowser / uncoverBrowser.

export interface CoverTarget {
  /** the shown page as a picture (a `data:` address), or null when there is none */
  capture: () => Promise<string | null>;
  /** hide the page, the picture in its place */
  hide: (picture: string | null) => void;
  /** the page back */
  show: () => void;
}

let target: CoverTarget | null = null;
let count = 0;

export function coverTarget(t: CoverTarget) {
  target = t;
}
export const isCovered = () => count > 0;

export function coverBrowser() {
  if (count++ === 0) void start();
}
export function uncoverBrowser() {
  if (count === 0) return;
  if (--count === 0) target?.show();
}

async function start() {
  const t = target;
  if (!t) return;
  let pic: string | null = null;
  try {
    // a picture that takes too long is not waited for: the window must not stay under the page
    pic = await Promise.race([t.capture(), new Promise<null>((r) => setTimeout(() => r(null), 300))]);
  } catch {
    pic = null;
  }
  if (count > 0) t.hide(pic);
}

// the app's dialogs (modal or floating) and menus, as they come and go
let open = false;
const watch = () => {
  const now = !!document.querySelector("body > dialog[open], body > .menu");
  if (now === open) return;
  open = now;
  if (now) coverBrowser();
  else uncoverBrowser();
};
if (typeof MutationObserver !== "undefined" && document.body) new MutationObserver(watch).observe(document.body, { childList: true });

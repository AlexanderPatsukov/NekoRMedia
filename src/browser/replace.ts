// "Change these words on the page": what the Assistant's replace_text runs inside a tab (through `browser_eval`).

/** Changes the words `find` into `rep` in the page's visible text, and keeps them changed: pages that draw their text
 * again (an animated heading split into words anew on a resize, a re-render) get the change again, until the page
 * goes. Visible text only (a hidden copy for screen readers would take the change). In single text nodes, and text
 * split across several (a heading with <br> or a span a word) is matched with its spacing evened out, in the smallest
 * element that holds it all, written into its first text node and into its data-* attributes that hold the words;
 * an element with much more text than that is never flattened. Sent to the page as its source: self-contained. */
function replaceInPage(find: string, rep: string): number {
  const sp = (s: string) => s.replace(/\s+/g, " ").trim();
  const seen = (e: Element | null) => {
    if (!e) return true;
    if (e.checkVisibility && !e.checkVisibility({ visibilityProperty: true })) return false;
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const texts = (root: Node) => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const l: Text[] = [];
    while (w.nextNode()) if (seen((w.currentNode as Text).parentElement)) l.push(w.currentNode as Text);
    return l;
  };
  const once = (f: string, r: string) => {
    const nf = sp(f);
    if (!nf) return 0;
    let n = 0;
    for (const t of texts(document.body)) {
      if (t.data.includes(f)) {
        t.data = t.data.split(f).join(r);
        n++;
      }
    }
    if (!sp(document.body.textContent || "").includes(nf)) return n;
    const vis = (e: Element) => sp(texts(e).map((t) => t.data).join(" "));
    const hit = [...document.body.querySelectorAll("*")].filter((e) => !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName) && sp(e.textContent || "").includes(nf) && seen(e) && vis(e).includes(nf));
    for (const e of hit) {
      if ([...e.children].some((c) => hit.includes(c))) continue;
      const l = texts(e);
      const all = vis(e);
      if (!l.length || all.length > nf.length * 2 + 40) continue;
      l[0].data = all.split(nf).join(r);
      for (const t of l.slice(1)) t.data = "";
      e.querySelectorAll("br").forEach((b) => b.remove());
      let first = true;
      for (const d of [e, ...e.querySelectorAll("*")]) {
        for (const at of [...d.attributes]) {
          if (at.name.startsWith("data-") && sp(at.value).length > 1 && nf.includes(sp(at.value))) {
            at.value = first ? r : "";
            first = false;
          }
        }
      }
      n++;
    }
    return n;
  };
  type Keep = { rules: [string, string][]; once: typeof once; mo?: MutationObserver };
  const g = globalThis as unknown as Record<symbol, Keep>;
  const K = Symbol.for("nekor.replace");
  const st = g[K] ?? (g[K] = { rules: [], once });
  st.once = once;
  const n = once(find, rep);
  if (!n) return 0;
  st.rules = st.rules.filter(([a]) => a !== find && a !== rep);
  st.rules.push([find, rep]);
  if (!st.mo) {
    const opts = { childList: true, subtree: true, characterData: true };
    let wait = 0;
    const mo = new MutationObserver(() => {
      if (wait) return;
      wait = window.setTimeout(() => {
        wait = 0;
        mo.disconnect();
        for (const [a, b] of st.rules) st.once(a, b);
        mo.takeRecords();
        mo.observe(document.body, opts);
      }, 300);
    });
    st.mo = mo;
    mo.observe(document.body, opts);
  }
  return n;
}
export const REPLACE_JS = (find: string, rep: string) => `(${replaceInPage.toString()})(${JSON.stringify(find)}, ${JSON.stringify(rep)})`;

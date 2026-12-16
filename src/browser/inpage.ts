// What the translator runs inside a tab's page (through `browser_eval`): it finds the page's text and pictures, puts
// translations in their place and takes them out again. `pageLib` is sent as its source, so it uses nothing from
// outside itself; it is installed once per page as `globalThis[Symbol.for("nekor.page")]`.

/* eslint-disable */
export function pageLib() {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT", "OPTION", "CODE", "PRE", "KBD", "SAMP", "VAR", "SVG", "MATH", "CANVAS", "VIDEO", "AUDIO", "IFRAME", "OBJECT", "TEMPLATE", "HEAD", "TITLE"]);
  const BLOCKS = "address,article,aside,blockquote,dd,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,table,tr,td,th,ul";
  const VOID = new Set(["BR", "IMG", "WBR", "INPUT", "HR"]);

  // ------------------------------------------------------------ text

  interface Run {
    nodes: Node[];
    /** the run's placeholders: the page's own elements, by number */
    els: Element[];
    lead: string;
    trail: string;
    html: string;
    sent: boolean;
    /** what replaced it (to put the page's own back) */
    put: Node[] | null;
    /** one text node only: its old text (changed in place, so the page's scripts keep their node) */
    old: string | null;
  }
  const runs: Run[] = [];
  /** nodes already in a run, and nodes the translator made */
  const seen = new WeakSet<Node>();
  let skipRe: RegExp | null = null;
  let on = false;
  let changed = true;
  const mo = new MutationObserver(() => (changed = true));

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const skipped = (el: Element) => SKIP.has(el.tagName) || (el as HTMLElement).isContentEditable || el.getAttribute("translate") === "no" || el.classList.contains("notranslate");
  const inline = (el: Element) => {
    if (VOID.has(el.tagName)) return true;
    const d = getComputedStyle(el).display;
    return (d.startsWith("inline") || d === "contents") && !el.querySelector(BLOCKS);
  };

  function ser(n: Node, els: Element[]): string {
    if (n.nodeType === 3) return esc((n as Text).data);
    if (n.nodeType !== 1) return "";
    const el = n as Element;
    const i = els.length;
    els.push(el);
    if (VOID.has(el.tagName) || skipped(el)) return `<span n="${i}"></span>`;
    let inner = "";
    for (const c of el.childNodes) inner += ser(c, els);
    return `<span n="${i}">${inner}</span>`;
  }

  function flush(list: Node[]) {
    if (!list.length) return;
    const text = list.map((n) => n.textContent ?? "").join("");
    const letters = text.match(/\p{L}/gu);
    if (!letters || letters.length < 2) return;
    // already in the language asked for
    if (skipRe && (text.match(skipRe)?.length ?? 0) >= letters.length * 0.5) {
      list.forEach((n) => seen.add(n));
      return;
    }
    const els: Element[] = [];
    let html = list.map((n) => ser(n, els)).join("");
    const lead = html.match(/^\s*/)![0];
    const trail = html.slice(lead.length).match(/\s*$/)![0];
    html = html.trim().replace(/\s+/g, " ");
    list.forEach((n) => seen.add(n));
    runs.push({ nodes: list, els, lead, trail, html, sent: false, put: null, old: null });
  }

  function walk(parent: Element) {
    let cur: Node[] = [];
    for (const n of Array.from(parent.childNodes)) {
      if (seen.has(n)) {
        flush(cur);
        cur = [];
        continue;
      }
      if (n.nodeType === 3) cur.push(n);
      else if (n.nodeType === 1) {
        const el = n as Element;
        if (skipped(el) && !VOID.has(el.tagName)) {
          // code inside a sentence stays as it is but goes with the sentence
          if (cur.length && inline(el)) cur.push(el);
          else {
            flush(cur);
            cur = [];
          }
        } else if (inline(el)) cur.push(el);
        else {
          flush(cur);
          cur = [];
          if (el.getClientRects().length || el.tagName === "BODY") walk(el);
          if (el.shadowRoot) walk(el.shadowRoot as unknown as Element);
        }
      }
    }
    flush(cur);
  }

  function rectOf(r: Run): DOMRect | null {
    for (const n of r.nodes) {
      const el = n.nodeType === 1 ? (n as Element) : n.parentElement;
      const b = el?.getBoundingClientRect();
      if (b && (b.width || b.height)) return b;
    }
    return null;
  }

  /** Up to `max` runs not sent yet, those in sight first. */
  function collect(max: number, skip: string | null) {
    skipRe = skip ? new RegExp(skip, "gu") : null;
    if (!on) {
      on = true;
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    }
    if (changed) {
      changed = false;
      walk(document.body);
    }
    const vh = innerHeight;
    const waiting = runs.map((r, k) => ({ r, k })).filter((x) => !x.r.sent && x.r.nodes.every((n) => n.isConnected));
    const scored = waiting.map((x) => {
      const b = rectOf(x.r);
      const d = !b ? 1e9 : b.bottom < 0 ? -b.bottom + vh : b.top > vh ? b.top : 0;
      return { ...x, d };
    });
    scored.sort((a, b) => a.d - b.d || a.k - b.k);
    let chars = 0;
    const out: { k: number; html: string }[] = [];
    for (const x of scored) {
      if (out.length >= max || (chars > 3500 && out.length)) break;
      chars += x.r.html.length;
      x.r.sent = true;
      out.push({ k: x.k, html: x.r.html });
    }
    return { items: out, left: scored.length - out.length };
  }

  function build(n: Node, els: Element[], out: Node[]) {
    if (n.nodeType === 3) {
      const t = document.createTextNode((n as Text).data);
      seen.add(t);
      out.push(t);
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    const i = el.tagName === "SPAN" && el.hasAttribute("n") ? Number(el.getAttribute("n")) : -1;
    const own = i >= 0 ? els[i] : undefined;
    if (!own) {
      // markup the translation made up: only its text
      for (const c of Array.from(el.childNodes)) build(c, els, out);
      return;
    }
    if (VOID.has(own.tagName) || skipped(own)) {
      const c = own.cloneNode(true);
      seen.add(c);
      out.push(c);
      return;
    }
    const c = own.cloneNode(false) as Element;
    seen.add(c);
    const kids: Node[] = [];
    for (const k of Array.from(el.childNodes)) build(k, els, kids);
    c.append(...kids);
    out.push(c);
  }

  /** Puts translations in place of runs `collect` gave. */
  function apply(items: { k: number; html: string }[]) {
    mo.disconnect();
    let n = 0;
    for (const { k, html } of items) {
      const r = runs[k];
      if (!r || r.put || r.old != null || !html || !r.nodes[0]?.isConnected) continue;
      const tpl = document.createElement("template");
      tpl.innerHTML = html;
      if (r.nodes.length === 1 && r.nodes[0].nodeType === 3 && !r.els.length) {
        const t = r.nodes[0] as Text;
        r.old = t.data;
        t.data = r.lead + (tpl.content.textContent ?? "") + r.trail;
        n++;
        continue;
      }
      const out: Node[] = [];
      for (const c of Array.from(tpl.content.childNodes)) build(c, r.els, out);
      if (r.lead) out.unshift(document.createTextNode(r.lead));
      if (r.trail) out.push(document.createTextNode(r.trail));
      out.forEach((x) => seen.add(x));
      const first = r.nodes[0];
      const parent = first.parentNode;
      if (!parent) continue;
      for (const x of out) parent.insertBefore(x, first);
      for (const x of r.nodes) x.parentNode?.removeChild(x);
      r.put = out;
      n++;
    }
    if (on) mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    return n;
  }

  /** The page's own text back. */
  function restore() {
    on = false;
    mo.disconnect();
    for (const r of runs) {
      if (r.old != null) {
        (r.nodes[0] as Text).data = r.old;
        r.old = null;
      } else if (r.put) {
        const first = r.put.find((x) => x.isConnected);
        const parent = first?.parentNode;
        if (parent) {
          for (const x of r.nodes) parent.insertBefore(x, first!);
          for (const x of r.put) x.parentNode?.removeChild(x);
        }
        r.put = null;
      }
    }
    runs.length = 0;
    changed = true;
    return true;
  }

  // ------------------------------------------------------------ pictures

  type Pic = HTMLImageElement | HTMLCanvasElement;
  const picIds = new WeakMap<Element, number>();
  const pics: Pic[] = [];
  const layers = new Map<number, HTMLCanvasElement>();
  /** the address each layer was painted for: a site that puts another picture into the same element drops the layer */
  const layerSrc = new Map<number, string>();
  const srcOf = (el: Pic) => (el instanceof HTMLImageElement ? el.currentSrc || el.src : "");
  let showLayers = true;
  let looping = false;

  const picId = (el: Pic) => {
    let k = picIds.get(el);
    if (k == null) {
      k = pics.length;
      pics.push(el);
      picIds.set(el, k);
    }
    return k;
  };
  const natural = (el: Pic) => (el instanceof HTMLImageElement ? [el.naturalWidth, el.naturalHeight] : [el.width, el.height]);

  /** Pictures big enough to have speech in them, with where they are on screen. */
  function images(min: number) {
    const out: { k: number; x: number; y: number; w: number; h: number; vis: number; src: string; done: boolean; ahead: boolean }[] = [];
    const list = [...Array.from(document.images), ...Array.from(document.querySelectorAll("canvas"))] as Pic[];
    for (const el of list) {
      if (el.hasAttribute("data-nekor-layer")) continue;
      const [nw, nh] = natural(el);
      const b = el.getBoundingClientRect();
      if (nw < min || nh < min || b.width < min * 0.6 || b.height < min * 0.6) continue;
      const shown = Math.max(0, Math.min(b.bottom, innerHeight) - Math.max(b.top, 0)) * Math.max(0, Math.min(b.right, innerWidth) - Math.max(b.left, 0));
      const k = picId(el);
      const src = srcOf(el);
      // the next pictures of a long strip, read before they come in sight
      const ahead = b.top >= innerHeight && b.top < innerHeight * 2.5;
      out.push({ k, x: b.left, y: b.top, w: b.width, h: b.height, vis: shown / (b.width * b.height), src, done: layers.has(k) && layerSrc.get(k) === src, ahead });
    }
    return out;
  }

  /** The picture under a point of the page (CSS pixels), if any. */
  function imageAt(x: number, y: number) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el instanceof HTMLImageElement || (el instanceof HTMLCanvasElement && !el.hasAttribute("data-nekor-layer"))) return picId(el);
    }
    return -1;
  }

  /** The picture's pixels as a JPEG data URL, at most `max` pixels on its long side; null when the page may not read them. */
  async function imageData(k: number, max: number) {
    const el = pics[k];
    if (!el) return null;
    if (el instanceof HTMLImageElement && !el.complete) await el.decode().catch(() => {});
    const [nw, nh] = natural(el);
    if (!nw || !nh) return null;
    const s = Math.min(1, max / Math.max(nw, nh));
    const c = document.createElement("canvas");
    c.width = Math.round(nw * s);
    c.height = Math.round(nh * s);
    const g = c.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(el, 0, 0, c.width, c.height);
    try {
      return c.toDataURL("image/jpeg", 0.92);
    } catch {
      return null; // from another site: the page may show it but not read it
    }
  }

  function place() {
    for (const [k, cv] of layers) {
      const el = pics[k];
      if (!el?.isConnected || layerSrc.get(k) !== srcOf(el)) {
        cv.remove();
        layers.delete(k);
        layerSrc.delete(k);
        continue;
      }
      // beside the picture, in its place among the page's layers (under the site's own bars and menus)
      if (cv.previousSibling !== el && el.parentNode) el.after(cv);
      const w = (el as HTMLElement).offsetWidth;
      const hgt = (el as HTMLElement).offsetHeight;
      const hide = !showLayers || !w || !hgt;
      cv.style.display = hide ? "none" : "block";
      if (hide) continue;
      const z = getComputedStyle(el).zIndex;
      cv.style.zIndex = z === "auto" ? "auto" : z;
      cv.style.left = `${(el as HTMLElement).offsetLeft + el.clientLeft}px`;
      cv.style.top = `${(el as HTMLElement).offsetTop + el.clientTop}px`;
      cv.style.width = `${el.clientWidth || w}px`;
      cv.style.height = `${el.clientHeight || hgt}px`;
    }
    if (layers.size) requestAnimationFrame(place);
    else looping = false;
  }

  interface Block {
    bbox: number[];
    kind?: string;
    ru?: string;
  }

  /** the middle colour of the pixels around a box (the bubble's paper, the sky behind a caption) */
  function around(px: Uint8ClampedArray, W: number, H: number, x1: number, y1: number, x2: number, y2: number) {
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    const take = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = (Math.round(y) * W + Math.round(x)) * 4;
      rs.push(px[i]);
      gs.push(px[i + 1]);
      bs.push(px[i + 2]);
    };
    const steps = 24;
    for (let i = 0; i <= steps; i++) {
      const x = x1 + ((x2 - x1) * i) / steps;
      const y = y1 + ((y2 - y1) * i) / steps;
      take(x, y1);
      take(x, y2);
      take(x1, y);
      take(x2, y);
    }
    const mid = (a: number[]) => (a.sort((p, q) => p - q), a[a.length >> 1] ?? 255);
    return [mid(rs), mid(gs), mid(bs)];
  }

  /** The bubble around a text: the light area joined to the text's box, as a box (null when it runs off far: no bubble). */
  function bubbleBox(px: Uint8ClampedArray, W: number, H: number, x1: number, y1: number, x2: number, y2: number, bg: number[]) {
    const tw = x2 - x1;
    const th = y2 - y1;
    const wx1 = Math.max(0, Math.floor(x1 - tw * 1.2));
    const wx2 = Math.min(W - 1, Math.ceil(x2 + tw * 1.2));
    const wy1 = Math.max(0, Math.floor(y1 - th * 1.2));
    const wy2 = Math.min(H - 1, Math.ceil(y2 + th * 1.2));
    const ww = wx2 - wx1 + 1;
    const wh = wy2 - wy1 + 1;
    const seen = new Uint16Array(ww * wh);
    // only the bubble's own colour is crossed: the outline and the letters stop the fill (the model's box may lie
    // over the outline, so it is no gate); the fill starts from every paper pixel in the middle of the text's box
    const paper = (x: number, y: number) => {
      const i = (y * W + x) * 4;
      return Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]) < 60;
    };
    // every closed paper area under the model's box is a candidate (the box may be off by a line or two, and may
    // lie over the outline or over open art): the biggest one is the bubble
    let best = 0;
    let bestN = 0;
    let minx = W;
    let maxx = -1;
    let miny = H;
    let maxy = -1;
    const stack: number[] = [];
    let label = 1;
    for (let sy = Math.round(y1); sy <= y2; sy += 3) {
      for (let sx = Math.round(x1); sx <= x2; sx += 3) {
        if (sx < wx1 || sx > wx2 || sy < wy1 || sy > wy2) continue;
        if (seen[(sy - wy1) * ww + (sx - wx1)] || !paper(sx, sy)) continue;
        label++;
        if (label > 250) break;
        let n = 0;
        let open = false;
        let ax = sx;
        let bx = sx;
        let ay = sy;
        let by = sy;
        stack.push(sx, sy);
        while (stack.length) {
          const y = stack.pop()!;
          const x = stack.pop()!;
          if (x < wx1 || x > wx2 || y < wy1 || y > wy2) {
            open = true;
            continue;
          }
          const j = (y - wy1) * ww + (x - wx1);
          if (seen[j] || !paper(x, y)) continue;
          seen[j] = label;
          n++;
          if (x < ax) ax = x;
          if (x > bx) bx = x;
          if (y < ay) ay = y;
          if (y > by) by = y;
          stack.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
        }
        if (open || ax <= wx1 || bx >= wx2 || ay <= wy1 || by >= wy2) continue;
        if (n > bestN) {
          bestN = n;
          best = label;
          [minx, maxx, miny, maxy] = [ax, bx, ay, by];
        }
      }
    }
    // a speck (the inside of a letter) is no bubble
    if (!best || bestN < tw * th * 0.3) return null;
    // what is wiped: the paper itself and the holes in it (the letters), never what joins the outside (the outline)
    const bw = maxx - minx + 3;
    const bh = maxy - miny + 3;
    const out = new Uint8Array(bw * bh);
    const inPaper = (x: number, y: number) => {
      const gx = x + minx - 1;
      const gy = y + miny - 1;
      if (gx < wx1 || gx > wx2 || gy < wy1 || gy > wy2) return false;
      return seen[(gy - wy1) * ww + (gx - wx1)] === best;
    };
    const q: number[] = [];
    for (let x = 0; x < bw; x++) q.push(x, 0, x, bh - 1);
    for (let y = 0; y < bh; y++) q.push(0, y, bw - 1, y);
    while (q.length) {
      const y = q.pop()!;
      const x = q.pop()!;
      if (x < 0 || y < 0 || x >= bw || y >= bh) continue;
      const j = y * bw + x;
      if (out[j] || inPaper(x, y)) continue;
      out[j] = 1;
      q.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
    }
    const mask = new Uint8Array(bw * bh);
    for (let j = 0; j < mask.length; j++) mask[j] = out[j] ? 0 : 1;
    return { box: [minx, miny, maxx, maxy], mask, mx: minx - 1, my: miny - 1, bw, bh };
  }

  function wrap(g: CanvasRenderingContext2D, text: string, width: number) {
    const lines: string[] = [];
    for (const para of text.split(/\n/)) {
      let line = "";
      for (const w of para.split(/\s+/).filter(Boolean)) {
        const t = line ? `${line} ${w}` : w;
        if (g.measureText(t).width <= width || !line) line = t;
        else {
          lines.push(line);
          line = w;
        }
      }
      if (line) lines.push(line);
    }
    return lines;
  }

  /** Draws the picture again with the translations in place of its text, over the page's picture. */
  /** A picture fetched by the program (a data URL), as a JPEG at most `max` pixels on its long side. */
  async function shrink(data: string, max: number) {
    const img = new Image();
    img.src = data;
    await img.decode();
    const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * s));
    c.height = Math.max(1, Math.round(img.naturalHeight * s));
    const g = c.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.92);
  }

  async function paint(k: number, data: string, blocks: Block[], font: string) {
    const el = pics[k];
    if (!el) return false;
    const img = new Image();
    img.src = data;
    await img.decode();
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const cv = layers.get(k) ?? document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const g = cv.getContext("2d")!;
    g.drawImage(img, 0, 0);
    const px = g.getImageData(0, 0, W, H).data;
    const taken = new Set<string>();
    for (const b of blocks) {
      if (!b.ru || !Array.isArray(b.bbox) || b.bbox.length !== 4) continue;
      const [ax, ay, bx, by] = b.bbox.map(Number);
      if (![ax, ay, bx, by].every(Number.isFinite)) continue;
      const x1 = (Math.min(ax, bx) / 1000) * W;
      const x2 = (Math.max(ax, bx) / 1000) * W;
      const y1 = (Math.min(ay, by) / 1000) * H;
      const y2 = (Math.max(ay, by) / 1000) * H;
      if (x2 - x1 < 4 || y2 - y1 < 4) continue;
      // the text's box a little bigger, so no stroke of the old letters shows
      const pad = Math.max(3, Math.min(x2 - x1, y2 - y1) * 0.12);
      const bx1 = Math.max(0, x1 - pad);
      const by1 = Math.max(0, y1 - pad);
      const bx2 = Math.min(W, x2 + pad);
      const by2 = Math.min(H, y2 + pad);
      const sfx = b.kind === "sfx";
      const [r, gg, bb] = around(px, W, H, bx1 - 2, by1 - 2, bx2 + 2, by2 + 2);
      const light = 0.299 * r + 0.587 * gg + 0.114 * bb > 140;
      // a white bubble around the text: wiped whole (so no old letter stays where the model's box fell short) and
      // the words may take more of it than the old text did (a translation is often longer)
      const paper = r > 200 && gg > 200 && bb > 200;
      const found = !sfx && paper ? bubbleBox(px, W, H, Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2), [r, gg, bb]) : null;
      // one bubble, one block: a second box that lands in a bubble already taken keeps its own place
      const key = found ? found.box.join(",") : "";
      const bub = found && !taken.has(key) && (found.box[2] - found.box[0]) * (found.box[3] - found.box[1]) < (x2 - x1 + 2 * pad) * (y2 - y1 + 2 * pad) * 8 ? found : null;
      if (bub) taken.add(key);
      g.fillStyle = `rgb(${r},${gg},${bb})`;
      if (bub) {
        const cut = document.createElement("canvas");
        cut.width = bub.bw;
        cut.height = bub.bh;
        const cg = cut.getContext("2d")!;
        const id = cg.createImageData(bub.bw, bub.bh);
        for (let j = 0; j < bub.mask.length; j++) {
          if (!bub.mask[j]) continue;
          id.data.set([r, gg, bb, 255], j * 4);
        }
        cg.putImageData(id, 0, 0);
        g.drawImage(cut, bub.mx, bub.my);
      } else if (!sfx) {
        const rad = Math.min(bx2 - bx1, by2 - by1) * 0.3;
        g.beginPath();
        g.roundRect(bx1, by1, bx2 - bx1, by2 - by1, rad);
        g.fill();
      }
      let [lx1, ly1, lx2, ly2] = [bx1, by1, bx2, by2];
      if (bub) {
        const [ux1, uy1, ux2, uy2] = bub.box;
        const cx = (ux1 + ux2) / 2;
        const cy = (uy1 + uy2) / 2;
        // the biggest box inside an ellipse is about 0.7 of it
        const hw = ((ux2 - ux1) * 0.74) / 2;
        const hh = ((uy2 - uy1) * 0.74) / 2;
        [lx1, ly1, lx2, ly2] = [cx - hw, cy - hh, cx + hw, cy + hh];
      }
      // the biggest size that fits, the lines in the middle
      const bw = lx2 - lx1;
      const bh = ly2 - ly1;
      let size = Math.min(bh * 0.9, Math.max(10, H / 22));
      let lines: string[] = [];
      for (; size > 7; size *= 0.92) {
        g.font = `${font.replace("{size}", String(Math.round(size)))}`;
        lines = wrap(g, b.ru, bw * 0.96);
        const widest = Math.max(...lines.map((l) => g.measureText(l).width));
        if (lines.length * size * 1.12 <= bh && widest <= bw * 1.02) break;
      }
      g.textAlign = "center";
      g.textBaseline = "middle";
      const lh = size * 1.12;
      const top = (ly1 + ly2) / 2 - ((lines.length - 1) * lh) / 2;
      const mx = (lx1 + lx2) / 2;
      const ink = sfx ? "#111" : light ? "#111" : "#fff";
      if (sfx || !light) {
        g.lineJoin = "round";
        g.lineWidth = Math.max(2, size / 5);
        g.strokeStyle = ink === "#111" ? "#fff" : "#111";
        lines.forEach((l, i) => g.strokeText(l, mx, top + i * lh));
      }
      g.fillStyle = ink;
      lines.forEach((l, i) => g.fillText(l, mx, top + i * lh));
    }
    if (!layers.has(k)) {
      cv.setAttribute("data-nekor-layer", "");
      cv.style.cssText = "position:absolute;pointer-events:none;display:none;margin:0;padding:0;border:0;max-width:none;max-height:none;transform:none;";
      el.after(cv);
      layers.set(k, cv);
    }
    layerSrc.set(k, srcOf(el));
    if (!looping) {
      looping = true;
      requestAnimationFrame(place);
    }
    return true;
  }

  function showImages(v: boolean) {
    showLayers = v;
    return v;
  }
  function dropImages() {
    for (const cv of layers.values()) cv.remove();
    layers.clear();
    layerSrc.clear();
    return true;
  }

  return { collect, apply, restore, images, imageAt, imageData, shrink, paint, showImages, dropImages, state: () => ({ text: runs.some((r) => r.put || r.old != null), images: layers.size }) };
}

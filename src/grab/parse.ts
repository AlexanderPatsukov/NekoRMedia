// The Downloader tab's pure part: search addresses for each source, their answers turned into one kind of result,
// file names that Windows accepts, yt-dlp's command line and the progress lines of yt-dlp and curl.
// Nothing here touches the network or the page, so it is tested in tests/paint/tests.ts ("Grab:").

/** What a result is, for its icon and for the destination folder. */
export type Kind = "video" | "audio" | "image" | "gif" | "doc" | "file";

/** Where a result came from. */
export type Source = "youtube" | "soundcloud" | "booru" | "commons" | "archive" | "web" | "giphy" | "openverse" | "page" | "link";

/** One search result, whatever its source. */
export interface Hit {
  /** unique within one search */
  id: string;
  source: Source;
  title: string;
  /** what is downloaded: a file's address, or a page that yt-dlp understands (viaYtdlp) */
  url: string;
  /** the page it was found on */
  page?: string;
  thumb?: string;
  /** a larger picture for the full view (a booru's sample), when the file itself is big */
  preview?: string;
  kind: Kind;
  ext?: string;
  size?: number;
  width?: number;
  height?: number;
  duration?: number;
  author?: string;
  /** the licence it may be used under ("CC BY 4.0"), when the source says */
  license?: string;
  rating?: string;
  /** downloaded with yt-dlp instead of a plain request */
  viaYtdlp?: boolean;
  /** a playlist (yt-dlp): the number of entries when known */
  entries?: number;
  /** sent as the Referer (Gelbooru's image servers) */
  referer?: string;
  /** the file name to save as */
  name?: string;
}

// ------------------------------------------------------------ file types and names

const EXT_KIND: Record<string, Kind> = {};
const put = (kind: Kind, exts: string) => exts.split(" ").forEach((e) => (EXT_KIND[e] = kind));
put("video", "mp4 webm mkv mov avi m4v wmv flv ogv ts");
put("audio", "mp3 flac ogg oga opus m4a aac wav weba wma aiff mid midi");
put("image", "png jpg jpeg webp bmp svg tif tiff avif heic ico");
put("gif", "gif");
put("doc", "pdf epub djvu doc docx odt rtf txt ppt pptx odp xls xlsx ods csv fb2 mobi");
put("file", "zip rar 7z tar gz iso exe msi apk torrent");

/** The file types offered for a web search, and what each one finds. */
export const FILE_TYPES: { id: string; exts: string[] }[] = [
  { id: "pdf", exts: ["pdf"] },
  { id: "epub", exts: ["epub", "fb2", "djvu", "mobi"] },
  { id: "doc", exts: ["doc", "docx", "odt", "rtf"] },
  { id: "ppt", exts: ["ppt", "pptx", "odp"] },
  { id: "xls", exts: ["xls", "xlsx", "ods", "csv"] },
  { id: "txt", exts: ["txt"] },
  { id: "mp3", exts: ["mp3"] },
  { id: "flac", exts: ["flac"] },
  { id: "ogg", exts: ["ogg", "oga", "opus"] },
  { id: "wav", exts: ["wav"] },
  { id: "mp4", exts: ["mp4", "m4v"] },
  { id: "webm", exts: ["webm"] },
  { id: "gif", exts: ["gif"] },
  { id: "png", exts: ["png"] },
  { id: "jpg", exts: ["jpg", "jpeg"] },
  { id: "svg", exts: ["svg"] },
  { id: "zip", exts: ["zip", "rar", "7z"] },
];

/** The extensions of a file type id ("pdf" → ["pdf"]); an unknown id is taken as an extension itself. */
export function extsOf(type: string): string[] {
  return FILE_TYPES.find((f) => f.id === type)?.exts ?? [type.toLowerCase().replace(/^\./, "")];
}

/** The lower-case extension of an address or a path, without its query or fragment ("" when there is none). */
export function extOf(url: string): string {
  const path = url.split(/[?#]/)[0];
  const last = path.slice(path.search(/[^\\/]*$/));
  const dot = last.lastIndexOf(".");
  if (dot <= 0 || dot === last.length - 1) return "";
  const ext = last.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : "";
}

/** Whether an extension is a known file type (a page's address ends in none, or in .html/.php). */
export const isFileExt = (ext: string) => !!ext && ext.toLowerCase() in EXT_KIND;

export function kindOfExt(ext: string): Kind {
  return EXT_KIND[ext.toLowerCase()] ?? "file";
}

/** The file name at the end of an address, decoded ("" for a bare host or folder). */
export function nameFromUrl(url: string): string {
  let path = url.split(/[?#]/)[0];
  try {
    path = new URL(url).pathname;
  } catch {
    /* a path, not an address */
  }
  const last = path.slice(path.search(/[^\\/]*$/));
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** A file name Windows accepts: no reserved characters or names, no trailing dot or space, at most `max` characters
 *  (the extension is kept), never empty. */
export function sanitizeName(name: string, max = 150): string {
  let s = name
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  if (RESERVED.test(s)) s = `_${s}`;
  if (s.length > max) {
    const ext = extOf(s);
    const keep = ext ? ext.length + 1 : 0;
    s = s.slice(0, max - keep).replace(/[. ]+$/, "") + (ext ? `.${ext}` : "");
  }
  return s || "file";
}

/** `name`, or "name (2).ext", "name (3).ext"… so that it is not in `taken` (compared case-insensitively, as on
 *  Windows). The chosen name is added to `taken`. */
export function uniqueName(name: string, taken: Set<string>): string {
  const ext = extOf(name);
  const stem = ext ? name.slice(0, -(ext.length + 1)) : name;
  let n = 1;
  let out = name;
  while (taken.has(out.toLowerCase())) out = `${stem} (${++n})${ext ? `.${ext}` : ""}`;
  taken.add(out.toLowerCase());
  return out;
}

/** The name a hit is saved under: its own, or the address's, or its title, with an extension. */
export function fileNameOf(hit: Hit): string {
  const fromUrl = nameFromUrl(hit.url);
  let name = hit.name || (extOf(fromUrl) ? fromUrl : "") || hit.title || "file";
  const ext = hit.ext || extOf(hit.url);
  if (ext && extOf(name) !== ext) name = `${name}.${ext}`;
  return sanitizeName(name);
}

/** Bytes as "1.4 MB". */
export function fmtBytes(n: number | undefined): string {
  if (!n || !Number.isFinite(n) || n <= 0) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

// ------------------------------------------------------------ HTML entities

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'" };

/** Decodes the HTML entities a search page uses (named, decimal and hex). */
export function unescapeHtml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+[0-9]*);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k in ENT) return ENT[k];
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith("#")) return String.fromCodePoint(parseInt(k.slice(1), 10));
    return m;
  });
}

const stripTags = (s: string) => unescapeHtml(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

// ------------------------------------------------------------ Gelbooru / Safebooru

/** How much a booru search may show: only general pictures (the default), also "sensitive" ones, or everything
 *  (asked for explicitly, with an 18+ confirmation in the tab). */
export type Rating = "safe" | "sensitive" | "all";
export type BooruSite = "gelbooru" | "safebooru" | "danbooru";

export interface BooruQuery {
  site: BooruSite;
  tags: string;
  /** 0-based page */
  page: number;
  limit: number;
  rating: Rating;
  /** only animated GIFs */
  gif?: boolean;
  /** an account's API access (Gelbooru: Settings → Options; Danbooru: login name and API key); optional */
  apiKey?: string;
  userId?: string;
}

const BOORU_HOST: Record<BooruSite, string> = { gelbooru: "https://gelbooru.com", safebooru: "https://safebooru.org", danbooru: "https://danbooru.donmai.us" };

/** Danbooru searches at most this many tags without an account (its rating: filter is not counted). */
export const DANBOORU_FREE_TAGS = 2;

/** The tags a search sends: the user's, without any rating: tag of theirs unless everything is allowed, plus the
 *  rating filter and "animated_gif" for GIFs. */
export function booruTags(q: Pick<BooruQuery, "site" | "tags" | "rating" | "gif">): string[] {
  let tags = q.tags.trim().split(/\s+/).filter(Boolean);
  if (q.rating !== "all") tags = tags.filter((t) => !/^-?rating:/i.test(t));
  if (q.gif && !tags.some((t) => t.toLowerCase() === "animated_gif")) tags.push("animated_gif");
  if (q.site === "danbooru") {
    // Danbooru's ratings: g(eneral), s(ensitive), q(uestionable), e(xplicit); a list counts as one tag
    if (q.rating === "safe") tags.push("rating:g");
    else if (q.rating === "sensitive") tags.push("rating:g,s");
  } else if (q.site === "safebooru") {
    if (q.rating === "safe") tags.push("rating:safe");
  } else if (q.rating === "safe") tags.push("rating:general");
  else if (q.rating === "sensitive") tags.push("-rating:questionable", "-rating:explicit");
  return tags;
}

export function booruUrl(q: BooruQuery): string {
  if (q.site === "danbooru") {
    const d = new URLSearchParams({ tags: booruTags(q).join(" "), limit: String(q.limit), page: String(q.page + 1) });
    if (q.apiKey && q.userId) {
      d.set("login", q.userId);
      d.set("api_key", q.apiKey);
    }
    return `${BOORU_HOST.danbooru}/posts.json?${d}`;
  }
  const p = new URLSearchParams({ page: "dapi", s: "post", q: "index", json: "1", limit: String(q.limit), pid: String(q.page), tags: booruTags(q).join(" ") });
  if (q.site === "gelbooru" && q.apiKey && q.userId) {
    p.set("api_key", q.apiKey);
    p.set("user_id", q.userId);
  }
  return `${BOORU_HOST[q.site]}/index.php?${p}`;
}

/** Tag suggestions as the user types (Gelbooru's list also serves Safebooru). */
export function booruSuggestUrl(term: string, site: BooruSite = "gelbooru"): string {
  if (site === "danbooru") return `${BOORU_HOST.danbooru}/autocomplete.json?${new URLSearchParams({ "search[query]": term, "search[type]": "tag_query", limit: "10" })}`;
  return `https://gelbooru.com/index.php?${new URLSearchParams({ page: "autocomplete2", term, type: "tag_query", limit: "10" })}`;
}

export interface TagSuggestion {
  tag: string;
  count: number;
}

export function parseTagSuggest(json: unknown): TagSuggestion[] {
  if (!Array.isArray(json)) return [];
  return json
    .map((x: any) => ({ tag: String(x?.value ?? x?.label ?? ""), count: Number(x?.post_count ?? 0) || 0 }))
    .filter((x) => x.tag);
}

/** Whether a post's rating is within what the search allows (a second check after the server's). */
export function ratingAllowed(rating: string, allow: Rating): boolean {
  const r = rating.toLowerCase();
  if (allow === "all") return true;
  const safe = r === "general" || r === "safe" || r === "s" || r === "g";
  if (allow === "safe") return safe;
  return safe || r === "sensitive";
}

const DAN_RATING: Record<string, string> = { g: "general", s: "sensitive", q: "questionable", e: "explicit" };

/** A booru answer as hits: Gelbooru's {post: [...]}, Safebooru's or Danbooru's bare array. Posts over the allowed
 *  rating are dropped, and with `gif` everything that is not a GIF. */
export function parseBooru(json: unknown, site: BooruSite, allow: Rating, gif = false): Hit[] {
  if (site === "danbooru") return parseDanbooru(json, allow, gif);
  const list: any[] = Array.isArray(json) ? json : Array.isArray((json as any)?.post) ? (json as any).post : (json as any)?.post ? [(json as any).post] : [];
  const host = BOORU_HOST[site];
  const out: Hit[] = [];
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const rating = String(p.rating ?? "");
    if (!ratingAllowed(rating, allow)) continue;
    const image = String(p.image ?? "");
    const dir = String(p.directory ?? "");
    let url = String(p.file_url ?? "");
    if (!url && image && dir) url = `${host}/images/${dir}/${image}`;
    if (!url) continue;
    if (url.startsWith("//")) url = `https:${url}`;
    const ext = extOf(url);
    if (gif && ext !== "gif") continue;
    let thumb = String(p.preview_url ?? "");
    if (!thumb && image && dir) thumb = `${host}/thumbnails/${dir}/thumbnail_${image.replace(/\.[^.]+$/, "")}.jpg`;
    const tags = String(p.tags ?? "").trim();
    out.push({
      id: `${site}:${p.id}`,
      source: "booru",
      title: tags.split(/\s+/).slice(0, 6).join(" ") || `#${p.id}`,
      url,
      page: `${host}/index.php?page=post&s=view&id=${p.id}`,
      thumb: thumb || undefined,
      kind: kindOfExt(ext),
      ext,
      width: Number(p.width) || undefined,
      height: Number(p.height) || undefined,
      rating,
      referer: `${host}/`,
      name: `${site}_${p.id}${ext ? `.${ext}` : ""}`,
      preview: p.sample_url && p.sample_url !== url ? String(p.sample_url) : undefined,
    });
  }
  return out;
}

function parseDanbooru(json: unknown, allow: Rating, gif: boolean): Hit[] {
  const out: Hit[] = [];
  for (const p of Array.isArray(json) ? json : []) {
    if (!p || typeof p !== "object") continue;
    // the letter is Danbooru's own: its "s" is sensitive, not Gelbooru's old "safe"
    const rating = DAN_RATING[String(p.rating ?? "")] ?? "explicit";
    if (!ratingAllowed(rating, allow)) continue;
    // posts only members may see come without addresses
    const url = String(p.file_url ?? "");
    if (!/^https?:\/\//.test(url)) continue;
    const ext = String(p.file_ext ?? "") || extOf(url);
    if (gif && ext !== "gif") continue;
    const large = String(p.large_file_url ?? "");
    out.push({
      id: `danbooru:${p.id}`,
      source: "booru",
      title: String(p.tag_string_character || p.tag_string_general || p.tag_string || "").trim().split(/\s+/).slice(0, 6).join(" ") || `#${p.id}`,
      url,
      page: `${BOORU_HOST.danbooru}/posts/${p.id}`,
      thumb: String(p.preview_file_url ?? "") || undefined,
      preview: large && large !== url ? large : undefined,
      kind: kindOfExt(ext),
      ext,
      size: Number(p.file_size) || undefined,
      width: Number(p.image_width) || undefined,
      height: Number(p.image_height) || undefined,
      author: String(p.tag_string_artist ?? "").split(/\s+/)[0] || undefined,
      rating,
      name: `danbooru_${p.id}${ext ? `.${ext}` : ""}`,
    });
  }
  return out;
}

/** Danbooru's "too many tags" answer (HTTP 422 for more than two tags without an account). */
export const danbooruTagLimit = (err: string) => /\b422\b|TagLimitError|more than \d+ tags/i.test(err);

// ------------------------------------------------------------ Wikimedia Commons

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  gif: "image/gif",
  png: "image/png",
  jpg: "image/jpeg",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  flac: "audio/x-flac",
  wav: "audio/wav",
  webm: "video/webm",
  ogg: "application/ogg",
  tif: "image/tiff",
  djvu: "image/vnd.djvu",
};

/** The Commons search keyword for a file type: an exact MIME type when Commons has one, else a broad file type. */
export function commonsFilter(type: string): string {
  if (MIME[type]) return `filemime:${MIME[type]}`;
  const k = kindOfExt(extsOf(type)[0]);
  return k === "audio" ? "filetype:audio" : k === "video" ? "filetype:video" : k === "image" ? "filetype:bitmap" : k === "doc" ? "filetype:office" : "";
}

export function commonsUrl(query: string, type: string, offset = 0, limit = 40): string {
  const search = [query.trim(), commonsFilter(type)].filter(Boolean).join(" ");
  const p = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "search",
    gsrnamespace: "6",
    gsrlimit: String(limit),
    gsroffset: String(offset),
    gsrsearch: search,
    prop: "imageinfo",
    iiprop: "url|size|mime",
    iiurlwidth: "240",
  });
  return `https://commons.wikimedia.org/w/api.php?${p}`;
}

/** Commons' answer as hits in search order, and the offset of the next page (null at the end). */
export function parseCommons(json: any): { hits: Hit[]; next: number | null } {
  const pages: any[] = Object.values(json?.query?.pages ?? {});
  pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const hits: Hit[] = [];
  for (const p of pages) {
    const ii = p?.imageinfo?.[0];
    if (!ii?.url) continue;
    const ext = extOf(ii.url);
    hits.push({
      id: `commons:${p.pageid}`,
      source: "commons",
      title: String(p.title ?? "").replace(/^File:/, "").replace(/\.[^.]+$/, ""),
      url: ii.url,
      page: ii.descriptionurl,
      thumb: ii.thumburl,
      kind: kindOfExt(ext),
      ext,
      size: Number(ii.size) || undefined,
      width: Number(ii.width) || undefined,
      height: Number(ii.height) || undefined,
      name: nameFromUrl(ii.url),
    });
  }
  const next = json?.continue?.gsroffset;
  return { hits, next: typeof next === "number" ? next : null };
}

// ------------------------------------------------------------ Internet Archive

/** The archive's media type that holds a file type. */
export function archiveMediatype(type: string): string {
  const k = kindOfExt(extsOf(type)[0]);
  return k === "audio" ? "audio" : k === "video" ? "movies" : k === "image" || k === "gif" ? "image" : k === "doc" ? "texts" : "";
}

export function archiveSearchUrl(query: string, type: string, page = 1, rows = 20): string {
  const mt = archiveMediatype(type);
  const q = `(${query.trim() || "*"})${mt ? ` AND mediatype:(${mt})` : ""}`;
  const p = new URLSearchParams({ q, rows: String(rows), page: String(page), output: "json" });
  for (const f of ["identifier", "title", "creator"]) p.append("fl[]", f);
  return `https://archive.org/advancedsearch.php?${p}`;
}

export interface ArchiveItem {
  id: string;
  title: string;
  creator: string;
}

export function parseArchiveSearch(json: any): { items: ArchiveItem[]; total: number } {
  const docs: any[] = json?.response?.docs ?? [];
  return {
    items: docs.filter((d) => d?.identifier).map((d) => ({ id: String(d.identifier), title: String(d.title ?? d.identifier), creator: Array.isArray(d.creator) ? d.creator.join(", ") : String(d.creator ?? "") })),
    total: Number(json?.response?.numFound) || 0,
  };
}

export const archiveMetaUrl = (id: string) => `https://archive.org/metadata/${encodeURIComponent(id)}`;

/** The files of one archive item with the wanted extensions, as hits. */
export function parseArchiveFiles(json: any, item: ArchiveItem, exts: string[], max = 60): Hit[] {
  const files: any[] = json?.files ?? [];
  const want = new Set(exts.map((e) => e.toLowerCase()));
  const out: Hit[] = [];
  for (const f of files) {
    const name = String(f?.name ?? "");
    const ext = extOf(name);
    if (!name || !want.has(ext)) continue;
    const enc = name.split("/").map(encodeURIComponent).join("/");
    out.push({
      id: `archive:${item.id}/${name}`,
      source: "archive",
      title: `${item.title} — ${nameFromUrl(name)}`,
      url: `https://archive.org/download/${encodeURIComponent(item.id)}/${enc}`,
      page: `https://archive.org/details/${encodeURIComponent(item.id)}`,
      thumb: `https://archive.org/services/img/${encodeURIComponent(item.id)}`,
      kind: kindOfExt(ext),
      ext,
      size: Number(f.size) || undefined,
      author: item.creator || undefined,
      name: nameFromUrl(name),
    });
    if (out.length >= max) break;
  }
  return out;
}

// ------------------------------------------------------------ the web (DuckDuckGo's HTML page), links on a page

/** A web search for files: the topic with filetype: (one type per search, as search engines take it). */
export function webQuery(query: string, type: string, site = ""): string {
  const ext = extsOf(type)[0];
  return [query.trim(), ext ? `filetype:${ext}` : "", site.trim() ? `site:${site.trim()}` : ""].filter(Boolean).join(" ");
}

export function ddgUrl(query: string, offset = 0): string {
  const p = new URLSearchParams({ q: query });
  if (offset > 0) {
    p.set("s", String(offset));
    p.set("dc", String(offset + 1));
  }
  return `https://html.duckduckgo.com/html/?${p}`;
}

/** Google's results page for the same search, opened in the browser (Google does not allow reading it by program). */
export const googleUrl = (query: string) => `https://www.google.com/search?${new URLSearchParams({ q: query })}`;

/** The result links of DuckDuckGo's HTML page (its redirect links unwrapped, ads left out). `exts`, when given,
 *  keeps only addresses that end in one of them. */
export function parseDdg(html: string, exts: string[] = []): Hit[] {
  const out: Hit[] = [];
  const seen = new Set<string>();
  const re = /<a\b([^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
  for (let m: RegExpExecArray | null; (m = re.exec(html)); ) {
    const href = /\bhref="([^"]*)"/i.exec(m[1])?.[1];
    if (!href) continue;
    let url = unescapeHtml(href);
    if (url.startsWith("//")) url = `https:${url}`;
    try {
      const u = new URL(url);
      if (/(^|\.)duckduckgo\.com$/.test(u.hostname)) {
        const real = u.searchParams.get("uddg");
        if (!real) continue; // an ad (y.js) or an internal link
        url = real;
      }
      if (!/^https?:$/.test(new URL(url).protocol)) continue;
    } catch {
      continue;
    }
    const ext = extOf(url);
    if (exts.length && !exts.includes(ext)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      /* checked above */
    }
    out.push({ id: `web:${url}`, source: "web", title: stripTags(m[2]) || nameFromUrl(url), url, page: url, kind: kindOfExt(ext), ext, author: host, name: nameFromUrl(url) || undefined });
  }
  return out;
}

/** Whether DuckDuckGo answered with its robot check instead of results. */
export const ddgBlocked = (html: string) => /anomaly-modal|challenge-form|detected unusual|bots use DuckDuckGo/i.test(html);

/** Links to files on a page: a[href], img/video/audio/source[src], resolved against the page's address. `exts`
 *  keeps only those extensions; without it every link that ends in a known file type is kept. */
export function pageLinks(html: string, base: string, exts: string[] = []): Hit[] {
  // an inert document: nothing in it loads or runs
  const doc = new DOMParser().parseFromString(html, "text/html");
  let root = base;
  try {
    const b = doc.querySelector("base[href]")?.getAttribute("href");
    if (b) root = new URL(b, base).href;
  } catch {
    /* keep the page's own */
  }
  const out: Hit[] = [];
  const seen = new Set<string>();
  for (const el of doc.querySelectorAll("a[href], img[src], video[src], audio[src], source[src], embed[src]")) {
    const tag = el.tagName.toLowerCase();
    const raw = (el.getAttribute(tag === "a" ? "href" : "src") ?? "").trim();
    if (!raw || /^(javascript|mailto|data|tel|blob):/i.test(raw)) continue;
    let url: string;
    try {
      url = new URL(raw, root).href;
    } catch {
      continue;
    }
    if (!/^https?:/i.test(url)) continue;
    const ext = extOf(url);
    if (exts.length ? !exts.includes(ext) : !ext || !(ext in EXT_KIND)) continue;
    const key = url.split("#")[0];
    if (seen.has(key)) continue;
    seen.add(key);
    const text = (tag === "a" ? el.textContent : (el.getAttribute("alt") ?? el.getAttribute("title"))) ?? "";
    const clean = text.replace(/\s+/g, " ").trim();
    const kind = kindOfExt(ext);
    out.push({
      id: `page:${key}`,
      source: "page",
      title: (clean && clean.length < 160 ? clean : "") || nameFromUrl(url),
      url: key,
      page: base,
      thumb: kind === "image" || kind === "gif" ? key : undefined,
      kind,
      ext,
      referer: base,
      name: nameFromUrl(url) || undefined,
    });
  }
  return out;
}

// ------------------------------------------------------------ Openverse (openly licensed pictures and sounds)

export type OpenverseKind = "images" | "audio";

/** The file types Openverse can find, and which of its two indexes holds each. */
export const OPENVERSE_TYPES: Record<string, OpenverseKind> = { gif: "images", png: "images", jpg: "images", svg: "images", mp3: "audio", flac: "audio", ogg: "audio", wav: "audio" };

/** Openverse's search (no key: up to 20 a page). `type` is a FILE_TYPES id, "" for any. */
export function openverseUrl(kind: OpenverseKind, query: string, type = "", page = 1, size = 20): string {
  const p = new URLSearchParams({ q: query.trim(), page_size: String(size), page: String(page) });
  if (type) p.set("extension", extsOf(type).join(","));
  return `https://api.openverse.org/v1/${kind}/?${p}`;
}

/** A licence as people write it: "by-sa" 4.0 → "CC BY-SA 4.0", cc0 → "CC0", pdm → "Public domain". */
export function licenseName(license: unknown, version?: unknown): string {
  const l = String(license ?? "").toLowerCase().trim();
  if (!l) return "";
  if (l === "pdm") return "Public domain";
  if (l === "cc0") return "CC0";
  return `CC ${l.toUpperCase()}${version ? ` ${version}` : ""}`;
}

/** Openverse's answer as hits, and how many pages the search has. */
export function parseOpenverse(json: any, kind: OpenverseKind): { hits: Hit[]; pages: number } {
  const res: any[] = Array.isArray(json?.results) ? json.results : [];
  const hits: Hit[] = [];
  for (const r of res) {
    const url = String(r?.url ?? "");
    if (!/^https?:\/\//i.test(url)) continue;
    const ext = String(r.filetype ?? "").toLowerCase() || extOf(url);
    const title = String(r.title || r.id || nameFromUrl(url));
    const fromUrl = nameFromUrl(url);
    hits.push({
      id: `openverse:${r.id ?? url}`,
      source: "openverse",
      title,
      url,
      page: r.foreign_landing_url || undefined,
      thumb: (kind === "images" ? r.thumbnail || url : r.thumbnail) || undefined,
      kind: kind === "audio" ? "audio" : ext === "gif" ? "gif" : "image",
      ext: ext || undefined,
      size: Number(r.filesize) || undefined,
      width: Number(r.width) || undefined,
      height: Number(r.height) || undefined,
      duration: kind === "audio" && Number(r.duration) > 0 ? Number(r.duration) / 1000 : undefined,
      author: r.creator || r.source || undefined,
      license: licenseName(r.license, r.license_version) || undefined,
      name: extOf(fromUrl) ? fromUrl : ext ? `${title}.${ext}` : undefined,
    });
  }
  return { hits, pages: Number(json?.page_count) || 0 };
}

// ------------------------------------------------------------ Giphy (only with the user's own API key)

export function giphyUrl(key: string, query: string, rating: Rating, offset = 0, limit = 40): string {
  const r = rating === "safe" ? "g" : rating === "sensitive" ? "pg-13" : "r";
  return `https://api.giphy.com/v1/gifs/search?${new URLSearchParams({ api_key: key, q: query, limit: String(limit), offset: String(offset), rating: r })}`;
}

export function parseGiphy(json: any): Hit[] {
  const data: any[] = json?.data ?? [];
  return data
    .filter((g) => g?.images?.original?.url)
    .map((g) => {
      const o = g.images.original;
      const url = String(o.url).split("?")[0];
      return {
        id: `giphy:${g.id}`,
        source: "giphy" as const,
        title: String(g.title || g.slug || g.id),
        url,
        page: g.url,
        thumb: g.images.fixed_width_small?.url ?? g.images.fixed_width?.url ?? o.url,
        kind: "gif" as const,
        ext: "gif",
        size: Number(o.size) || undefined,
        width: Number(o.width) || undefined,
        height: Number(o.height) || undefined,
        rating: g.rating,
        name: `giphy_${g.id}.gif`,
      };
    });
}

// ------------------------------------------------------------ YouTube and other sites through yt-dlp

const YT_HOST = /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com)$|^youtu\.be$/i;

export const isUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());

export function isYoutubeUrl(s: string): boolean {
  try {
    return YT_HOST.test(new URL(s.trim()).hostname);
  } catch {
    return false;
  }
}

/** The video id of a YouTube address (watch, youtu.be, shorts, embed, live), or "". */
export function youtubeId(s: string): string {
  try {
    const u = new URL(s.trim());
    if (!YT_HOST.test(u.hostname)) return "";
    let id = u.hostname.toLowerCase() === "youtu.be" ? u.pathname.slice(1) : (u.searchParams.get("v") ?? "");
    if (!id) id = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(u.pathname)?.[1] ?? "";
    return /^[\w-]{11}$/.test(id) ? id : "";
  } catch {
    return "";
  }
}

/** Whether an address names a playlist or a channel (several videos) rather than one video. */
export function isPlaylistUrl(s: string): boolean {
  try {
    const u = new URL(s.trim());
    if (!YT_HOST.test(u.hostname)) return /\/(playlist|sets|album)s?\b/i.test(u.pathname);
    if (/^\/(playlist|@[^/]+|channel\/|c\/|user\/)/i.test(u.pathname)) return true;
    return !!u.searchParams.get("list") && !youtubeId(s);
  } catch {
    return false;
  }
}

/** Sites yt-dlp can search by itself. */
export type YtSite = "youtube" | "soundcloud";

/** A search for yt-dlp: YouTube ("ytsearch20:cats") or SoundCloud ("scsearch20:lofi"). */
export const ytSearchTarget = (query: string, n = 20, site: YtSite = "youtube") =>
  `${site === "soundcloud" ? "sc" : "yt"}search${Math.max(1, Math.min(SEARCH_MAX, Math.round(n)))}:${query.trim()}`;
/** the most results a search goes to, page after page */
export const SEARCH_MAX = 500;

/** yt-dlp's arguments for results `from`..`to` (1-based) of a search: the next page, when the list is scrolled down. */
export const ytPageArgs = (query: string, from: number, to: number, site: YtSite = "youtube") => [
  "-J",
  "--flat-playlist",
  "--no-warnings",
  "--encoding",
  "utf-8",
  "--playlist-items",
  `${from}-${to}`,
  "--",
  ytSearchTarget(query, to, site),
];

export const ytThumb = (id: string) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

function ytEntry(e: any, i: number): Hit | null {
  if (!e || typeof e !== "object") return null;
  const id = String(e.id ?? "");
  const isList = e._type === "playlist" || e.ie_key === "YoutubeTab" || /\/playlist\?list=/.test(String(e.url ?? ""));
  let url = String(e.webpage_url ?? e.url ?? "");
  if (!/^https?:/.test(url)) url = id && !isList ? `https://www.youtube.com/watch?v=${id}` : url;
  if (!url) return null;
  const yt = /^[\w-]{11}$/.test(id) && (e.ie_key === "Youtube" || isYoutubeUrl(url));
  const sc = e.ie_key === "Soundcloud" || e.ie_key === "SoundcloudPlaylist" || /(^|\.)soundcloud\.com\//i.test(url);
  const thumbs: any[] = Array.isArray(e.thumbnails) ? e.thumbnails : [];
  // the largest that is still small: sized ones up to 480 px wide, else whatever comes last
  const sized = thumbs.filter((t) => t?.url && t.width && t.width <= 480);
  const thumb = (yt ? ytThumb(id) : "") || sized[sized.length - 1]?.url || thumbs[thumbs.length - 1]?.url || e.thumbnail || undefined;
  return {
    id: `${sc ? "sc" : "yt"}:${id || i}`,
    source: sc ? "soundcloud" : "youtube",
    title: String(e.title ?? id ?? url),
    url,
    page: sc && /^https?:\/\/(www\.)?soundcloud\.com\//.test(String(e.webpage_url ?? "")) ? String(e.webpage_url) : url,
    thumb,
    kind: sc ? "audio" : "video",
    duration: Number(e.duration) || undefined,
    author: e.channel ?? e.uploader ?? undefined,
    viaYtdlp: true,
    entries: isList ? Number(e.playlist_count ?? e.n_entries) || undefined : undefined,
  };
}

/** yt-dlp's -J --flat-playlist answer: a playlist (or search) gives its entries, one video gives itself. */
export function parseYtJson(json: any): { title: string; hits: Hit[]; playlist: boolean } {
  if (json?._type === "playlist" || Array.isArray(json?.entries)) {
    const hits = (json.entries ?? []).map(ytEntry).filter((x: Hit | null): x is Hit => !!x);
    return { title: String(json.title ?? ""), hits, playlist: true };
  }
  const one = ytEntry(json, 0);
  return { title: one?.title ?? "", hits: one ? [one] : [], playlist: false };
}

export type YtMode = "video" | "audio";
export type AudioFormat = "mp3" | "m4a" | "opus" | "flac";

export interface YtOpts {
  url: string;
  dir: string;
  mode: YtMode;
  /** the highest picture height (0 = the best there is) */
  height?: number;
  audioFormat?: AudioFormat;
  /** download a whole playlist (else only the video the address names) */
  playlist?: boolean;
  /** video any player plays: H.264 with AAC sound (YouTube has it up to 1080p) */
  compat?: boolean;
  /** yt-dlp's download archive: the videos listed there are skipped (see archiveText) */
  archive?: string;
}

/** The progress line yt-dlp prints (parsed by parseYtProgress). */
export const YT_PROGRESS =
  "download:NVPROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s %(info.playlist_index)s %(info.n_entries)s";

/** yt-dlp's arguments for one download (the Rust side adds --ffmpeg-location and refuses --exec). */
export function ytdlpArgs(o: YtOpts): string[] {
  const a = ["--newline", "--progress", "--no-colors", "--encoding", "utf-8", "--windows-filenames", "--no-mtime", "--no-simulate"];
  a.push("--progress-template", YT_PROGRESS, "--print", "after_move:NVFILE %(filepath)s");
  a.push(o.playlist ? "--yes-playlist" : "--no-playlist");
  if (o.archive) a.push("--download-archive", o.archive);
  // the id in the name: the Player strips it from the title, and finds SponsorBlock's skips by it
  const name = "%(title)s [%(id)s].%(ext)s";
  a.push("-P", o.dir, "-o", o.playlist ? `%(playlist_title|Playlist)s/%(playlist_index|0)03d - ${name}` : name);
  if (o.mode === "audio") {
    a.push("-f", "bestaudio/best", "-x", "--audio-format", o.audioFormat ?? "mp3", "--audio-quality", "0", "--embed-metadata");
  } else {
    // compat: H.264 + AAC, which every player and editor reads (YouTube has it up to 1080p); else the highest picture
    // up to the height (4K, 8K come as VP9/AV1), with AAC sound where there is a choice so the MP4 plays everywhere
    if (o.compat) a.push("-S", `vcodec:h264,res:${o.height && o.height > 0 ? Math.round(o.height) : 1080},acodec:m4a`);
    else a.push("-S", `${o.height && o.height > 0 ? `res:${Math.round(o.height)}` : "res"},acodec:m4a`);
    a.push("--merge-output-format", "mp4", "--embed-metadata");
  }
  a.push("--", o.url);
  return a;
}

// ------------------------------------------------------------ what was downloaded before

/** The video id a downloaded file carries in its name ("Title [id].ext", as ytdlpArgs names them), or "". */
export function mediaIdOfPath(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  return /\[([\w-]{5,})\]\s*\.[a-z0-9]{2,5}$/i.exec(name)?.[1] ?? "";
}

/** A result's video id ("yt:abc" -> "abc"; "" for a whole playlist or anything not from yt-dlp). */
export const entryIdOf = (hit: Hit) => (hit.viaYtdlp && !hit.entries && /^(yt|sc):./.test(hit.id) ? hit.id.slice(3) : "");

/** A download archive yt-dlp reads (--download-archive): "extractor id" a line; a number may be SoundCloud's. */
export function archiveText(ids: Iterable<string>): string {
  let s = "";
  for (const id of ids) s += /^\d+$/.test(id) ? `soundcloud ${id}\nyoutube ${id}\n` : `youtube ${id}\n`;
  return s;
}

/** A playlist's files in the site's order: those whose id is in `ids` by their place there, the others after,
 *  as they were. */
export function orderByEntries(paths: string[], ids: string[]): string[] {
  const at = new Map(ids.map((id, i) => [id, i] as const));
  return paths
    .map((p, i) => ({ p, i, k: at.get(mediaIdOfPath(p)) ?? Infinity }))
    .sort((a, b) => (a.k === b.k ? a.i - b.i : a.k - b.k))
    .map((x) => x.p);
}

/** -J --flat-playlist for a list of what an address (or a search) holds, without downloading. */
export const ytInfoArgs = (target: string) => ["-J", "--flat-playlist", "--no-warnings", "--encoding", "utf-8", "--", target];

/** -J with one format picked: its plain address plays in the page (video with sound in one file, or the sound). */
export const ytStreamArgs = (url: string, audio = false) => [
  "-J",
  "--no-playlist",
  "--no-warnings",
  "--encoding",
  "utf-8",
  "-f",
  audio ? "bestaudio[protocol^=http][acodec!=none]/bestaudio" : "best[vcodec!=none][acodec!=none][protocol^=http][ext=mp4]/best[vcodec!=none][acodec!=none][protocol^=http]/best",
  "--",
  url,
];

/** The address to play from yt-dlp's -J answer for one picked format ("" when it has none). */
export function streamUrlOf(json: any): string {
  const u = json?.url ?? json?.requested_downloads?.[0]?.url ?? json?.requested_formats?.[0]?.url ?? "";
  return typeof u === "string" && /^https?:\/\//i.test(u) ? u : "";
}

export interface Progress {
  received: number;
  total: number;
  /** bytes a second */
  speed: number;
  /** seconds left */
  eta: number;
  /** within a playlist: this entry (1-based) and how many there are */
  item?: number;
  items?: number;
}

const num = (s: string | undefined) => {
  const v = Number(s);
  return s && s !== "NA" && s !== "None" && Number.isFinite(v) ? v : 0;
};

/** A "NVPROG …" line of yt-dlp (see YT_PROGRESS), or null. */
export function parseYtProgress(line: string): Progress | null {
  const i = line.indexOf("NVPROG ");
  if (i < 0) return null;
  const f = line.slice(i + 7).trim().split(/\s+/);
  const p: Progress = { received: num(f[0]), total: num(f[1]) || num(f[2]), speed: num(f[3]), eta: num(f[4]) };
  if (num(f[5]) > 0) p.item = num(f[5]);
  if (num(f[6]) > 0) p.items = num(f[6]);
  return p;
}

/** The path of a finished file ("NVFILE path"), or null. */
export function parseYtFile(line: string): string | null {
  const i = line.indexOf("NVFILE ");
  return i < 0 ? null : line.slice(i + 7).trim() || null;
}

/** The error yt-dlp gave: its last "ERROR:" line without the prefix. */
export function ytError(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /ERROR:\s*(.*)$/.exec(lines[i]);
    if (m) return m[1].replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, "").trim();
  }
  return lines.filter((l) => l.trim()).pop()?.trim() ?? "";
}

const UNIT: Record<string, number> = { "": 1, k: 1024, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
const curlSize = (s: string) => {
  const m = /^([\d.]+)([kKMGT]?)$/.exec(s);
  return m ? Math.round(parseFloat(m[1]) * UNIT[m[2]]) : NaN;
};
const curlTime = (s: string) => {
  const m = /^(\d+):(\d\d):(\d\d)$/.exec(s);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

/** A row of curl's progress meter ("  45 1234k   45  560k    0     0  1000k      0  0:00:01 …"), or null for its
 *  heading and anything else. */
export function parseCurlMeter(line: string): Progress | null {
  const f = line.trim().split(/\s+/);
  if (f.length < 12 || !/^\d+$/.test(f[0]) || !/^\d+$/.test(f[2])) return null;
  const total = curlSize(f[1]);
  const received = curlSize(f[3]);
  const speed = curlSize(f[11]);
  if (!Number.isFinite(total) || !Number.isFinite(received)) return null;
  return { received, total, speed: Number.isFinite(speed) ? speed : 0, eta: curlTime(f[10]) };
}

/** Seconds as "1:05" or "1:02:03". */
export function fmtDur(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec < 0) return "";
  const s = Math.round(sec);
  const pad = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** What to do with a pasted address: yt-dlp for a site it knows (or anything that is not a file), a plain download
 *  for an address that ends in a file. */
export function linkHit(url: string): Hit {
  const u = url.trim();
  const ext = extOf(u);
  const file = !!ext && ext in EXT_KIND && !isYoutubeUrl(u);
  return {
    id: `link:${u}`,
    source: "link",
    title: file ? nameFromUrl(u) : u,
    url: u,
    page: u,
    kind: file ? kindOfExt(ext) : "video",
    ext: file ? ext : undefined,
    viaYtdlp: !file,
    name: file ? nameFromUrl(u) : undefined,
    thumb: youtubeId(u) ? ytThumb(youtubeId(u)) : file && (kindOfExt(ext) === "image" || ext === "gif") ? u : undefined,
  };
}

// ------------------------------------------------------------ results from several sources

/** Results of several searches as one list: taken in turn from each (so every source shows near the top), the same
 *  address only once. */
export function mergeHits(groups: Hit[][]): Hit[] {
  const out: Hit[] = [];
  const seen = new Set<string>();
  const most = Math.max(0, ...groups.map((g) => g.length));
  for (let i = 0; i < most; i++) {
    for (const g of groups) {
      const x = g[i];
      if (!x || seen.has(x.url)) continue;
      seen.add(x.url);
      out.push(x);
    }
  }
  return out;
}

/** The source a result is shown under in the all-sources search ("danbooru", "youtube", "commons"…). */
export function hitOrigin(x: Hit): string {
  if (x.source === "booru") return x.id.split(":")[0];
  return x.source;
}

/** The YouTube or SoundCloud player for a result, to watch or listen before downloading ("" for other sites). */
export function embedOf(x: Hit): string {
  if (isYoutubeUrl(x.url)) {
    const id = youtubeId(x.url);
    if (id) return `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0&playsinline=1`;
    let list = "";
    try {
      list = new URL(x.url).searchParams.get("list") ?? "";
    } catch {
      /* not an address */
    }
    return /^[\w-]+$/.test(list) ? `https://www.youtube-nocookie.com/embed/videoseries?list=${list}&autoplay=1&rel=0&playsinline=1` : "";
  }
  const sc = [x.page, x.url].find((u) => !!u && /^https?:\/\/(?:[\w-]+\.)*soundcloud\.com\//i.test(u));
  if (sc) return `https://w.soundcloud.com/player/?${new URLSearchParams({ url: sc, auto_play: "true", visual: "true", show_comments: "false" })}`;
  return "";
}

/** The kinds of view the full view has: a picture, a playing video or GIF, a sound with its picture, a site's own
 *  player, or only the thumbnail. */
export type ViewType = "image" | "video" | "audio" | "embed" | "thumb";

/** What the full view shows for a result. */
export function viewOf(x: Hit): { type: ViewType; src: string } {
  if (!x.viaYtdlp) {
    const ext = x.ext ?? extOf(x.url);
    if (x.kind === "image" || x.kind === "gif") return { type: "image", src: x.kind === "image" && x.preview ? x.preview : x.url };
    if (x.kind === "video" && /^(mp4|webm|m4v|ogv|mov)$/.test(ext)) return { type: "video", src: x.url };
    if (x.kind === "audio" && /^(mp3|ogg|oga|opus|wav|flac|m4a|aac|weba)$/.test(ext)) return { type: "audio", src: x.url };
  } else {
    const e = embedOf(x);
    if (e) return { type: "embed", src: e };
  }
  return { type: "thumb", src: x.thumb ?? "" };
}

/** What a card plays while the pointer is over it: a GIF (up to 15 MB, or of unknown size) or a direct video file;
 *  "" for nothing. */
export function hoverSrc(x: Hit): string {
  if (x.viaYtdlp) return "";
  if (x.kind === "gif" && (!x.size || x.size <= 15 * 1024 * 1024)) return x.url;
  if (x.kind === "video" && /^(mp4|webm|m4v)$/.test(x.ext ?? extOf(x.url)) && (!x.size || x.size <= 60 * 1024 * 1024)) return x.url;
  return "";
}

/** The addresses already downloaded, newest last, at most `cap` of them. */
export function rememberUrl(list: string[], url: string, cap = 4000): string[] {
  const out = list.filter((u) => u !== url);
  out.push(url);
  return out.length > cap ? out.slice(out.length - cap) : out;
}

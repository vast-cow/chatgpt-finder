import { english } from "../client/labels.ts";
import { escapeHtml as h } from "../templates/html.ts";
import { label } from "../templates/shared.ts";
import type { ChatTag, ChatToken } from "./syntax.ts";
import { mediaTags } from "./markup.ts";
import { webUrl } from "./references.ts";
import { attributesOf } from "./template.ts";
import { record } from "./values.ts";

interface MediaItem {
  name?: string;
  description?: string;
  query?: string;
  url?: string;
  image?: string;
  pointer?: string;
  price?: string;
  location?: string;
  latitude?: number;
  longitude?: number;
  keys: string[];
}

export interface MediaResource {
  kind: string;
  title?: string;
  items: MediaItem[];
  keys: string[];
}

const str = (x: unknown) => typeof x === "string" && x.trim() ? x.trim() : undefined;
const list = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
const coord = (x: unknown, limit: number) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= limit ? x : undefined;
const key = (x: unknown): string[] => {
  const value = record(x);
  if (typeof value.turn_index === "number" && typeof value.ref_type === "string" && typeof value.ref_index === "number") {
    return [`turn${value.turn_index}${value.ref_type}${value.ref_index}`];
  }
  if (Array.isArray(x)) return x.flatMap(key);
  const scalar = str(x);
  return scalar ? [scalar] : [];
};

const mediaKinds: Record<string, string> = {
  image_group: "images", image_v2: "images", image_inline: "images",
  products: "products", product: "product", product_entity: "product", explore_more: "products",
  businesses_map: "places", map: "places", nav_list: "links", navigation: "links", navlist: "links",
  video: "video", link_title: "links", url: "links", tldr: "links", forecast: "forecast",
};
const imageFile = /^(?:(?:sediment|file-service):\/\/|sandbox:\/|file[_-])/i;

function pointer(value: unknown) {
  const x = str(value) ?? str(record(value).asset_pointer);
  if (!x || !imageFile.test(x)) return;
  return /^(?:sediment|file-service|sandbox):/.test(x) ? x : `file-service://${x}`;
}

function mediaItem(input: unknown): MediaItem {
  const data = record(input);
  const result = record(data.image_result);
  const entity = record(data.entity);
  const source = record(data.source);
  const alt = textFromAlt(data.alt);
  const picture = list(data.image_urls).find((item) => typeof item === "string" || webUrl(record(item).url));
  const latitude = coord(data.latitude ?? data.lat ?? entity.latitude, 90);
  const longitude = coord(data.longitude ?? data.lng ?? data.lon ?? entity.longitude, 180);
  return {
    name: str(data.title ?? data.name ?? data.product_name ?? entity.name ?? result.title) ?? alt?.name,
    description: str(data.description ?? entity.description ?? data.snippet),
    query: str(data.query ?? data.image_search_query),
    url: webUrl(data.url ?? data.website_url ?? entity.website_url ?? data.provider_url ?? entity.provider_url ??
      data.clicked_from_url ?? result.url ?? source.url) ?? alt?.url,
    image: webUrl(data.thumbnail_url ?? result.thumbnail_url ?? result.content_url ?? data.content_url ??
      data.image_url ?? data.src ?? entity.image_url ?? (typeof picture === "string" ? picture : record(picture).url)),
    pointer: pointer(data.asset_pointer ?? data.image_ref_id ?? data.src ?? data.ref ?? list(data.asset_pointer_links)[0]),
    price: str(data.price ?? data.price_str ?? entity.price_str),
    location: str(data.address ?? data.location ?? entity.address),
    latitude, longitude,
    keys: [...key(data.ref), ...key(data.refs), ...key(data.ref_id), ...key(data.cite), ...key(data.id),
      ...key(data.image_ref_id), ...key(data.image_reference_id), ...key(data.video_id)],
  };
}

function textFromAlt(value: unknown): MediaItem | undefined {
  const alt = str(value);
  if (!alt || alt.length > 400 || /^\s*(?:\{|\[\{|)/.test(alt)) return;
  const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(alt);
  return link ? { name: link[1], url: webUrl(link[2]), keys: [] } : { name: alt, keys: [] };
}

export function restoreMedia(sources: unknown[]): MediaResource[] {
  const groups: MediaResource[] = [];
  for (const input of sources) {
    const data = record(input);
    const type = str(data.type) ?? "";
    if (!Object.hasOwn(mediaKinds, type)) continue;
    const kind = mediaKinds[type];
    const citationMap = record(data.cite_map);
    const items = [data.images, data.products, data.entities, data.business_fallbacks, data.items, data.domains]
      .flatMap((value) => list(value).slice(0, 60)).map(mediaItem);
    const item = mediaItem(input);
    if (!items.length) {
      const fallback = textFromAlt(data.alt);
      if (fallback && !item.name) {
        item.name = fallback.name;
        item.url ??= fallback.url;
      }
      items.push(item);
    }
    const title = str(data.title ?? data.display_title);
    const keys = [...key(data.matched_text), ...key(data.ref), ...key(data.refs),
      ...items.flatMap((value) => value.keys), ...Object.keys(citationMap)];
    if (typeof data.id === "string") keys.push(data.id);
    groups.push({ kind, keys, title, items });
  }
  return groups;
}

function json(source: string) {
  try { return JSON.parse(source) as unknown; }
  catch { return undefined; }
}

function terms(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(terms);
  const term = str(value);
  return term ? [term] : [];
}

function parts(node: ChatToken) { return node.payload.split(""); }

function matching(resources: MediaResource[], kind: string, claims: string[], query: string[], allowUnique: boolean) {
  const candidates = resources.filter((r) => r.kind === kind);
  const keys = new Set(claims);
  const matches = candidates.filter((r) => r.keys.some((id) => keys.has(id)));
  if (matches.length) return matches;
  const normalized = new Set(query.map((q) => q.toLowerCase().trim()));
  const byText = candidates.filter((r) => [r.title, ...r.items.flatMap((item) => [item.query, item.name])]
    .some((item) => item && normalized.has(item.toLowerCase().trim())));
  if (byText.length) return byText;
  return allowUnique && candidates.length === 1 ? candidates : [];
}

interface MediaSearchContext {
  media: MediaResource[];
  uniqueToken: (name: string) => boolean;
}

export interface MediaContext extends MediaSearchContext {
  attachment: (source: string) => { href: string; image: boolean; name: string } | undefined;
  mediaPage: string;
}

const kindLabel = {
  images: "images", products: "products", product: "products", places: "locations", links: "externalLinks",
  video: "video", forecast: "forecast",
} as const;

function remoteFrame(url: string, alt: string, aspect: string, page: string) {
  const fragment = encodeURIComponent(JSON.stringify({ url, alt }));
  return `<iframe class="rich-media-image" loading="lazy" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${h(alt || english.images)}" src="${h(page + "#" + fragment)}" style="aspect-ratio:${aspect}"></iframe>`;
}

function coordinateLink(item: MediaItem) {
  if (item.latitude === undefined || item.longitude === undefined) return;
  return `https://www.openstreetmap.org/?mlat=${item.latitude}&mlon=${item.longitude}#map=15/${item.latitude}/${item.longitude}`;
}

function deduplicate(items: MediaItem[]) {
  const unique = new Map<string, MediaItem>();
  for (const row of items) {
    const identity = JSON.stringify([row.name, row.query, row.url, row.pointer, row.image, row.location,
      row.latitude, row.longitude, row.description, row.price]);
    unique.set(identity, row);
  }
  return [...unique.values()];
}

function resolveMedia(node: ChatTag | ChatToken, ctx: MediaSearchContext) {
  if (node.type === "chatTag" && !mediaTags.has(node.name)) return;
  const attrs = node.type === "chatTag" ? attributesOf(node) : {};
  const fields = node.type === "chatToken" ? parts(node) : [];
  const payload = record(json(fields[0] ?? ""));
  const kind = node.type === "chatTag" ? node.name === "MapWidgetV2" ? "places" : "images" :
    node.name === "i" ? "images" : Object.hasOwn(mediaKinds, node.name) ? mediaKinds[node.name] : undefined;
  if (!kind || node.name === "url") return;
  const title = str(attrs.title ?? payload.title);
  const queries = terms(attrs.query ?? payload.query);
  const identifiers = [node.source, ...key(attrs.ref), ...key(payload.selections), ...fields.filter((field) => /^turn\d+\w+\d+$/i.test(field))];
  let rows: MediaItem[] = [];
  let groups = matching(ctx.media, kind, identifiers, queries, node.type === "chatToken" && ctx.uniqueToken(node.name));
  if (!groups.length && kind === "product") {
    const title = str(payload.product_name) ?? str(list(json(fields[0] ?? ""))[1]);
    groups = matching(ctx.media, "products", identifiers, title ? [title] : [], false)
      .map((group) => ({ ...group, items: group.items.filter((item) =>
        item.keys.some((key) => identifiers.includes(key)) || item.name === title) }));
  }
  if (node.name === "MapWidgetV2") {
    rows = list(attrs.points).map((point) => {
      const entry = mediaItem(point);
      const known = ctx.media.filter((group) => group.kind === "places").flatMap((group) => group.items)
        .filter((item) => item.keys.some((id) => entry.keys.includes(id)));
      return known.length === 1 ? { ...known[0], name: entry.name ?? known[0].name, location: entry.location ?? known[0].location } : entry;
    });
    groups = [];
  } else if (node.name === "businesses_map") rows = fields.map((field) => mediaItem(json(field)));
  else if (node.type === "chatTag") {
    const direct = mediaItem({ ...attrs, image_url: attrs.src ?? attrs.url ?? attrs.ref, asset_pointer: attrs.asset_pointer ?? attrs.ref });
    if (direct.image || direct.pointer || direct.description || direct.name) rows.push(direct);
  } else if (node.name === "product") rows = [mediaItem(payload)];
  else if (node.name === "product_entity") {
    const name = str(list(json(fields[0] ?? ""))[1]);
    if (name) rows = [{ name, keys: [] }];
  } else if (["video", "navlist", "link_title", "url"].includes(node.name) && !groups.length && fields[0]) {
    rows = [{ name: fields[0], url: webUrl(fields[1]), keys: [] }];
  }
  const archived = groups.flatMap((group) => group.items);
  if (node.type === "chatTag" && kind === "images" && identifiers.length > 1) {
    const referenced = ctx.media.flatMap((group) => group.items)
      .filter((item) => item.keys.some((id) => identifiers.slice(1).includes(id)));
    rows.push(...referenced);
  }
  rows.push(...archived);
  rows = deduplicate(rows).filter((row) => row.name || row.query || row.description || row.url || row.image || row.pointer ||
    row.price || row.location || row.latitude !== undefined && row.longitude !== undefined).slice(0, 60);
  for (const query of queries) {
    if (!rows.some((row) => row.query === query || row.name === query)) rows.push({ query, keys: [] });
  }
  const heading = title ?? groups[0]?.title;
  const text = [heading, ...rows.flatMap((item) => [item.name, item.description, item.query, item.price, item.location])]
    .filter(Boolean).join(" ");
  return { attrs, payload, kind, heading, rows, text, headings: heading ?? "" };
}

export function mediaSearch(node: ChatTag | ChatToken, ctx: MediaSearchContext) {
  const result = resolveMedia(node, ctx);
  if (result) return { text: result.text, headings: result.headings };
}

export function renderMedia(node: ChatTag | ChatToken, ctx: MediaContext) {
  const result = resolveMedia(node, ctx);
  if (!result) return;
  const { attrs, payload, kind, heading, rows, text, headings } = result;
  const role = kindLabel[kind as keyof typeof kindLabel];
  const ratioValue = attrs.aspectRatio ?? payload.aspect_ratio;
  const ratio = typeof ratioValue === "string" && /^\d+(?:\.\d+)?\s*[:/]\s*\d+(?:\.\d+)?$/.test(ratioValue) ? ratioValue.replace(":", "/") : "16/9";
  const width = typeof attrs.maxWidth === "number" ? `${attrs.maxWidth}px` : str(attrs.maxWidth);
  const groupStyle = width && /^(?:\d+(?:\.\d+)?(?:px|rem|%)?)$/.test(width)
    ? ` style="max-width:${h(/^[\d.]+$/.test(width) ? width + "px" : width)}"` : "";
  const cards = rows.map((item) => {
    const local = item.pointer ? ctx.attachment(item.pointer) : undefined;
    const name = item.name ?? item.query ?? item.location;
    const alt = name ?? item.description ?? "";
    const image = local?.image ? `<img class="rich-media-image" loading="lazy" decoding="async" src="${h(local.href)}" alt="${h(alt || local.name)}">` :
      item.image ? remoteFrame(item.image, alt, ratio, ctx.mediaPage) : "";
    const destination = item.url ?? (kind === "places" ? coordinateLink(item) : undefined) ?? item.image ?? local?.href;
    const coordinates = item.latitude !== undefined && item.longitude !== undefined ? `${item.latitude}, ${item.longitude}` : "";
    const unavailable = kind === "images" && !image ? `<span class="rich-media-status">${label("imageUnavailable")}</span>` : "";
    const renderedName = name ? h(name) : "";
    return `<li>${image}${destination ? `<a href="${h(destination)}" rel="noreferrer">${renderedName || label(kind === "images" ? "openImage" : "openExternal")}</a>` : renderedName}${
      item.price ? `<span class="rich-media-price">${h(item.price)}</span>` : ""}${
      [item.location !== name ? item.location : "", coordinates, item.description].filter(Boolean)
        .map((detail) => `<span class="rich-media-detail">${h(detail!)}</span>`).join("")}${unavailable}</li>`;
  }).join("");
  return {
    html: `<section class="rich-media rich-media-${kind}"${groupStyle}><header>${heading ? h(heading) : label(role)}</header>${
      cards ? `<ul>${cards}</ul>` : `<p>${label("richUnavailable")}</p>`}</section>`,
    text, headings,
  };
}

export function mediaToken(name: string) {
  return name !== "url" && (name === "i" || Object.hasOwn(mediaKinds, name));
}

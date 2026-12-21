import { english } from "../client/labels.ts";
import type { Label } from "../client/labels.ts";

export const publicPath = (base: URL, path = "/") => base.pathname + path.replace(/^\//, "");
export const label = (key: Label) => `<span data-i18n="${key}">${english[key]}</span>`;

export interface SearchDocument {
  id: string;
  title: string;
  description: string;
  headings: string;
  body: string;
  code: string;
}

export const titleFields = ["title"] as const;
export const textFields = ["headings", "description", "body"] as const;
export const codeFields = ["code"] as const;
export const searchFields = [...titleFields, ...textFields, ...codeFields] as const;
export type SearchField = typeof searchFields[number];

export type TokenCount = [token: string, count: number];
export type SearchId = string | number;
export type SegmentedDocument<Id extends SearchId = string> = { id: Id } & Record<SearchField, TokenCount[]>;

export interface ConversationDetails {
  title: string;
  description: string;
  url: string;
}

export interface DisplayDocument extends ConversationDetails {
  id: string;
  published: string;
}

export const searchManifestVersion = 4;
export const searchManifestFile = "manifest.json.gz";
export const searchPageSize = 20;
export const detailsShardSize = 64;
export const searchKinds = ["title", "text", "code"] as const;

export interface SearchManifest {
  version: number;
  generation: string;
  recent: string;
  details: string[];
  title: SearchShard[];
  text: SearchShard[];
  code: SearchShard[];
}

export interface SearchShard {
  start: string;
  end: string | null;
  file: string;
  size: number;
}

export type SearchKind = typeof searchKinds[number];

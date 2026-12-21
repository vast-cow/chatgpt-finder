declare const __FINDER_DATA_REVISION__: string;

export async function hasNewSearchPage(): Promise<boolean> {
  try {
    const response = await fetch(new URL("../", import.meta.url), { cache: "no-cache", signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const shell = new DOMParser().parseFromString(await response.text(), "text/html");
    const revision = shell.querySelector<HTMLMetaElement>('meta[name="finder-data-revision"]')?.content;
    return Boolean(revision && revision !== __FINDER_DATA_REVISION__);
  } catch {
    return false;
  }
}

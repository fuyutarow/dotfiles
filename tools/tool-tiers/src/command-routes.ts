// The one table of names that we replaced, and what to use instead.
import { join } from "node:path";

/** name → route, from the declaration's `name<TAB>route` rows. */
export function parseRoutes(text: string): Map<string, string> {
  return new Map(
    text.split("\n").flatMap((line) => {
      if (line.startsWith("#")) return [];
      const tab = line.indexOf("\t");
      return tab > 0 ? [[line.slice(0, tab), line.slice(tab + 1).trim()]] : [];
    }),
  );
}

export const readRoutes = async (): Promise<Map<string, string>> =>
  parseRoutes(
    await Bun.file(join(import.meta.dir, "command-routes.tsv")).text(),
  );

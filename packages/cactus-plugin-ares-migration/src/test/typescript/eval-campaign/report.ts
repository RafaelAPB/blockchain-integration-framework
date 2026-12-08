/*
 * The tables the command prints on the standard output: plain text, the
 * columns aligned, and nothing else needed to write them or to read them.
 * A table is a line with the head of each column, a rule under it, and a
 * line per row; the columns stand two spaces apart, and a column of
 * numbers stands on the right so that their magnitudes can be compared.
 *
 * A moment and an error of the file system are said here as the command
 * says them: the moment in ISO 8601 form, the error in a few words.
 */

/** How a table is written. */
export interface TableOptions {
  /**
   * The places of the columns whose numbers stand on the right; the others
   * stand on the left.
   */
  readonly right?: readonly number[];
}

/** The space between two columns. */
const GUTTER = "  ";

/**
 * A table as plain text. A cell is made as wide as the widest of its
 * column; a row with fewer cells than the head has empty ones for the
 * rest, and the cells of a row past the head are left out.
 */
export function formatTable(
  head: readonly string[],
  rows: readonly (readonly string[])[],
  options: TableOptions = {},
): string {
  const right = new Set(options.right ?? []);
  const bodies = rows.map((row) => head.map((_, column) => row[column] ?? ""));
  const widths = head.map((title, column) =>
    Math.max(
      textWidth(title),
      ...bodies.map((row) => textWidth(row[column] ?? "")),
    ),
  );
  const line = (cells: readonly string[]): string =>
    head
      .map((_, column) => {
        const cell = cells[column] ?? "";
        const padding = " ".repeat(
          Math.max(0, (widths[column] ?? 0) - textWidth(cell)),
        );
        return right.has(column) ? `${padding}${cell}` : `${cell}${padding}`;
      })
      .join(GUTTER)
      .trimEnd();
  const rule = line(widths.map((width) => "-".repeat(width)));
  return [line(head), rule, ...bodies.map(line)].join("\n");
}

/** The number of characters a text takes on a line. */
function textWidth(text: string): number {
  return text.length;
}

/**
 * A moment as the logs and the state files of the campaign name it: in ISO 8601
 * form, to the millisecond, in UTC.
 */
export function formatTime(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Why a directory could not be made, in a few words: a file of that name
 * is there, a file stands on the way to it, or the permission to make it
 * is not given. Any other cause is said as the system says it.
 */
export function whyNotMade(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case "EEXIST":
      return "a file of that name is there";
    case "ENOTDIR":
      return "a file stands on the way to it";
    case "EACCES":
    case "EPERM":
      return "the permission to make it is not given";
    default:
      return error instanceof Error ? error.message : String(error);
  }
}

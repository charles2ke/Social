export class CsvError extends Error {}

/**
 * Parses RFC 4180 CSV: quoted fields may contain commas, line breaks and
 * doubled quotes. Blank lines are skipped. Each record keeps the line it
 * starts on, which is the row number a text editor shows.
 */
export function parseCsv(input: string): { line: number; fields: string[] }[] {
  const text = input.replace(/^\uFEFF/, "");
  const records: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  /** The current field was quoted, so nothing but a separator may follow. */
  let closed = false;
  let line = 1;
  let start = 1;

  const endField = () => {
    fields.push(field);
    field = "";
    closed = false;
  };
  const endRecord = () => {
    const blank = !fields.length && !field && !closed;
    endField();
    if (!blank) records.push({ line: start, fields });
    fields = [];
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else {
        if (char === "\n") line++;
        field += char;
      }
    } else if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      endRecord();
      line++;
      start = line;
    } else if (closed) {
      throw new CsvError(`Line ${line}: unexpected text after a closing quote`);
    } else if (char === '"') {
      if (field) throw new CsvError(`Line ${line}: a field containing quotes must be quoted`);
      quoted = true;
    } else {
      field += char;
    }
  }
  if (quoted) throw new CsvError(`Line ${start}: a quoted field is never closed`);
  if (field || fields.length || closed) endRecord();
  return records;
}

/** Text a spreadsheet would run as a formula is prefixed with an apostrophe, because exports carry user-written text. */
function csvField(value: string | number | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "number") return String(value);
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const formatCsv = (rows: (string | number | undefined)[][]) => rows.map((row) => `${row.map(csvField).join(",")}\r\n`).join("");

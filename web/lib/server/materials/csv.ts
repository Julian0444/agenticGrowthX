// A small RFC 4180 CSV reader and writer: quoted fields, doubled quotes,
// commas and line breaks inside quotes, CRLF or LF rows. Rows keep every
// column; nothing is trimmed or dropped.

export class CsvFormatError extends Error {
  readonly code = 'CSV_FORMAT';
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let index = 0;
  const source = text.startsWith('﻿') ? text.slice(1) : text;
  while (index < source.length) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 2; continue; }
        quoted = false; index += 1; continue;
      }
      field += char; index += 1; continue;
    }
    if (char === '"') {
      if (field.length > 0) throw new CsvFormatError(`A quote appears inside an unquoted field on row ${rows.length + 1}.`);
      quoted = true; index += 1; continue;
    }
    if (char === ',') { row.push(field); field = ''; index += 1; continue; }
    if (char === '\r' || char === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
      index += char === '\r' && source[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += char; index += 1;
  }
  if (quoted) throw new CsvFormatError('A quoted field is never closed.');
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

function quote(value: string): string {
  return /[",\r\n]/.test(value) || value !== value.trim() ? `"${value.replaceAll('"', '""')}"` : value;
}

export function writeCsv(rows: string[][]): string {
  return rows.map(row => row.map(quote).join(',')).join('\r\n') + (rows.length ? '\r\n' : '');
}

/** Rows as records keyed by the lower-cased header. Every row must have the header's width. */
export function csvRecords(text: string): { header: string[]; records: Array<Record<string, string>> } {
  const rows = parseCsv(text).filter(row => !(row.length === 1 && row[0] === ''));
  if (rows.length === 0) return { header: [], records: [] };
  const header = rows[0].map(name => name.trim().toLowerCase());
  const records = rows.slice(1).map((row, position) => {
    if (row.length !== header.length) throw new CsvFormatError(`Row ${position + 2} has ${row.length} columns; the header has ${header.length}.`);
    return Object.fromEntries(header.map((name, column) => [name, row[column]]));
  });
  return { header, records };
}

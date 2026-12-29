import { RANK_DATA_ROWS_MAX, RANK_LIMITS, type RankDataRow } from '@ts6/common';
import { csvField, encodeText, type CsvDelimiter } from './client-database-export.ts';

// Rank data as a file (#706): JSON with a version, or CSV for a spreadsheet. Pure functions only.

const FORMAT = 'ts6-rank-data';
const VERSION = 1;
/** Fixed names, not translated: a file exported in one language is read in every other. */
const COLUMNS = ['uid', 'nickname', 'hours'] as const;

export function rankDataJson(rows: RankDataRow[], now = new Date()): Uint8Array<ArrayBuffer> {
  return encodeText(`${JSON.stringify({ format: FORMAT, version: VERSION, exportedAt: now.toISOString(), rows }, null, 2)}\n`, 'utf8');
}

/** With a semicolon the hours get a decimal comma: the spreadsheets that expect the one would read 12.5 as a date. */
export function rankDataCsv(rows: RankDataRow[], delimiter: CsvDelimiter): Uint8Array<ArrayBuffer> {
  const hours = (h: number) => (delimiter === ';' ? String(h).replace('.', ',') : String(h));
  // A unique ID can start with + as well, which a spreadsheet takes for a formula.
  const lines = rows.map((r) => [csvField(r.uid, delimiter, true), csvField(r.nickname, delimiter, true), hours(r.hours)].join(delimiter));
  return encodeText(`${[COLUMNS.join(delimiter), ...lines].join('\r\n')}\r\n`, 'utf8-bom');
}

export type RankFileProblem = 'unknown' | 'version' | 'columns' | 'row' | 'empty' | 'tooMany';
export class RankFileError extends Error {
  readonly problem: RankFileProblem;
  /** For 'row': the line of a CSV file, the entry of a JSON file. */
  readonly line: number;
  constructor(problem: RankFileProblem, line = 0) {
    super(problem);
    this.problem = problem;
    this.line = line;
  }
}

/** The records of a CSV text with the line each one starts at; quoted fields may hold the delimiter and line breaks. */
function csvRecords(text: string, delimiter: string): Array<{ line: number; fields: string[] }> {
  const out: Array<{ line: number; fields: string[] }> = [];
  let line = 1;
  let record = { line, fields: [''] };
  let quoted = false;
  const last = () => record.fields.length - 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') line++;
    if (quoted) {
      if (ch !== '"') record.fields[last()] += ch;
      else if (text[i + 1] === '"') { record.fields[last()] += '"'; i++; } else quoted = false;
    } else if (ch === '"' && record.fields[last()] === '') quoted = true;
    else if (ch === delimiter) record.fields.push('');
    else if (ch === '\n') { out.push(record); record = { line, fields: [''] }; } else if (ch !== '\r') record.fields[last()] += ch;
  }
  out.push(record);
  return out.filter((r) => r.fields.some((f) => f.trim()));
}

/** The apostrophe an export puts in front of what a spreadsheet would run as a formula. */
const unguard = (text: string) => text.replace(/^'(?=[=+\-@\t\r])/, '');

function row(uid: unknown, nickname: unknown, hours: unknown, line: number): RankDataRow {
  const h = typeof hours === 'string' && /^\d+([.,]\d+)?$/.test(hours.trim()) ? Number(hours.trim().replace(',', '.')) : hours;
  const id = typeof uid === 'string' ? unguard(uid.trim()) : '';
  if (!id || id.length > 128 || typeof h !== 'number' || !(h >= RANK_LIMITS.hours[0] && h <= RANK_LIMITS.hours[1])) throw new RankFileError('row', line);
  return { uid: id, nickname: typeof nickname === 'string' ? unguard(nickname) : '', hours: h };
}

/** Reads what the export writes, and CSV files with the same column names in any order; the nickname may be missing. */
export function parseRankData(content: string): RankDataRow[] {
  const text = content.replace(/^\uFEFF/, '');
  let rows: RankDataRow[];
  if (text.trimStart().startsWith('{')) {
    let json: any;
    try { json = JSON.parse(text); } catch { throw new RankFileError('unknown'); }
    if (json.format !== FORMAT || !Array.isArray(json.rows)) throw new RankFileError('unknown');
    if (json.version !== VERSION) throw new RankFileError('version');
    rows = json.rows.map((r: any, i: number) => row(r?.uid, r?.nickname, r?.hours, i + 1));
  } else {
    const first = text.split(/\r?\n/, 1)[0];
    const delimiter = [';', '\t', ','].find((d) => first.includes(d)) ?? ',';
    const [head, ...records] = csvRecords(text, delimiter);
    const [uid, nickname, hours] = COLUMNS.map((c) => (head?.fields ?? []).findIndex((f) => f.trim().toLowerCase() === c));
    if (uid < 0 || hours < 0) throw new RankFileError('columns');
    rows = records.map((r) => row(r.fields[uid], r.fields[nickname], r.fields[hours], r.line));
  }
  if (!rows.length) throw new RankFileError('empty');
  if (rows.length > RANK_DATA_ROWS_MAX) throw new RankFileError('tooMany');
  return rows;
}

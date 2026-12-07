// Scores the two teammates' labels for one evaluation output folder:
//   corepack pnpm eval:labels eval-results/<label>
// Reads labels.csv and blind-key.json, writes labels-summary.json and prints it.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scoreLabels, type LabelRow } from '../lib/server/course/eval';
import { csvRecords } from '../lib/server/materials/csv';

const folder = process.argv[2];
if (!folder) { process.stderr.write('Usage: pnpm eval:labels eval-results/<label>\n'); process.exit(1); }
const count = (value: string | undefined) => {
  if (value === undefined || value.trim() === '') return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`Counts must be whole numbers 0 or more, got "${value}".`);
  return number;
};
const rows: LabelRow[] = csvRecords(readFileSync(join(folder, 'labels.csv'), 'utf8')).records.map(row => ({
  briefId: row.brief_id, labeler: row.labeler, corrections: count(row.corrections_needed), blockingProblems: count(row.blocking_problems), notes: row.notes ?? '',
}));
const summary = scoreLabels(rows, JSON.parse(readFileSync(join(folder, 'blind-key.json'), 'utf8')));
writeFileSync(join(folder, 'labels-summary.json'), JSON.stringify(summary, null, 2));
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);

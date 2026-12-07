// Score the blinded revision briefs one at a time, straight into labels.csv.
//
//   corepack pnpm eval:label eval-results/<label> --labeler labeler_1
//   corepack pnpm eval:label eval-results/<label> --merge their-labels.csv --labeler labeler_2
//
// Each answer is saved at once, so you can stop (q) and pick up where you left
// off. You never see the other labeler's answers or which configuration wrote
// a brief. To label on another machine, send a teammate the folder's briefs/
// and labels.csv; when they send labels.csv back, merge it with --merge.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { LABEL_RUBRIC, labelRows, mergeLabels, setLabel, unlabeledFor } from '../lib/server/course/eval';
import { csvRecords, writeCsv } from '../lib/server/materials/csv';

const argument = (name: string) => { const index = process.argv.indexOf(`--${name}`); return index === -1 ? undefined : process.argv[index + 1]; };
const folder = process.argv[2];
const labeler = argument('labeler');
if (!folder || folder.startsWith('--') || (labeler !== 'labeler_1' && labeler !== 'labeler_2')) {
  process.stderr.write('Usage: pnpm eval:label eval-results/<label> --labeler labeler_1|labeler_2 [--merge their-labels.csv]\n');
  process.exit(1);
}
const file = join(folder, 'labels.csv');
let records = csvRecords(readFileSync(file, 'utf8')).records;
const save = () => writeFileSync(file, writeCsv(labelRows(records)));

const merge = argument('merge');
if (merge) {
  const result = mergeLabels(records, csvRecords(readFileSync(merge, 'utf8')).records, labeler);
  records = result.records; save();
  process.stdout.write(`Copied ${result.copied} of ${labeler}'s labels into ${file}.\n`);
  process.exit(0);
}

const whole = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : null);

async function main() {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // Read lines from an iterator so piped answers are not dropped; end of input counts as q.
  const lines = prompt[Symbol.asyncIterator]();
  const ask = async (question: string) => { process.stdout.write(question); const line = await lines.next(); return line.done ? 'q' : String(line.value); };
  const todo = unlabeledFor(records, labeler!);
  const total = records.filter(row => row.labeler === labeler).length;
  process.stdout.write(`\n${LABEL_RUBRIC}\n\n${total - todo.length} of ${total} done. Type q at any prompt to stop; your answers are saved.\n`);
  for (const [index, row] of todo.entries()) {
    process.stdout.write(`\n${'='.repeat(72)}\n${row.brief_id}  (${total - todo.length + index + 1} of ${total})\n${'='.repeat(72)}\n`);
    process.stdout.write(readFileSync(join(folder, 'briefs', `${row.brief_id}.md`), 'utf8'));
    let corrections: number | null = null;
    while (corrections === null) {
      const answer = await ask('\nCorrections needed (0 or more): ');
      if (answer.trim() === 'q') return prompt.close();
      corrections = whole(answer);
    }
    let blocking: number | null = null;
    while (blocking === null || blocking > corrections) {
      const answer = corrections === 0 ? '0' : await ask(`Of those, blocking problems (0-${corrections}): `);
      if (answer.trim() === 'q') return prompt.close();
      blocking = whole(answer);
    }
    const notes = await ask('Notes (optional, Enter to skip): ');
    if (notes.trim() === 'q') return prompt.close();
    records = setLabel(records, row.brief_id, labeler!, { corrections, blocking, notes });
    save();
  }
  prompt.close();
  process.stdout.write(`\nAll ${total} briefs labeled. When both labelers are done: corepack pnpm eval:labels ${folder}\n`);
}

void main();

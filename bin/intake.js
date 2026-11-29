#!/usr/bin/env node
// One command: node bin/intake.js <lead_events.csv> [output_folder]
//   --state <file>   where memory between runs is kept (default: <output_folder>/state.json)
//   --fresh          ignore earlier runs and start with an empty CRM
//   --team <file>    sales team CSV (default: data/sales_team.csv)
//   --open-days <week|n|none>  capacity: weekly quota (default), a lead counts for n days, or forever
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, emptyState } from '../src/pipeline.js';

const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const fresh = args.includes('--fresh'); if (fresh) args.splice(args.indexOf('--fresh'), 1);
const root = fileURLToPath(new URL('..', import.meta.url));
const teamPath = flag('--team') || join(root, 'data/sales_team.csv');
let statePath = flag('--state');
const openDaysArg = flag('--open-days');
const openDays = openDaysArg == null ? undefined : /^(none|never|forever)$/i.test(openDaysArg) ? null : /^week/i.test(openDaysArg) ? 'week' : Number(openDaysArg);
const [input, outDir = 'output'] = args;
if (!input || input === '--help' || input === '-h') {
  console.log('Usage: node bin/intake.js <lead_events.csv> [output_folder] [--state file] [--fresh] [--team file] [--open-days week|n|none]');
  process.exit(input ? 0 : 1);
}
statePath ||= join(outDir, 'state.json');

try {
  const model = JSON.parse(readFileSync(join(root, 'model/model.json'), 'utf8'));
  const state = !fresh && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : emptyState();
  const result = run({
    eventsCsv: readFileSync(input, 'utf8'), teamCsv: readFileSync(teamPath, 'utf8'),
    model, state, fileName: basename(input), openDays,
  });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'crm_import.csv'), result.crmCsv);
  writeFileSync(join(outDir, 'rejected.csv'), result.rejectedCsv);
  writeFileSync(join(outDir, 'run_report.txt'), result.report);
  // The same files per work week, e.g. weeks/week1_2026-11-16/crm_import.csv.
  result.byWeek.forEach((w, i) => {
    const dir = join(outDir, 'weeks', `week${i + 1}_${w.week}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'crm_import.csv'), w.crmCsv);
    writeFileSync(join(dir, 'rejected.csv'), w.rejectedCsv);
  });
  writeFileSync(statePath, JSON.stringify(result.state));
  console.log(result.report);
  console.log(`Wrote ${join(outDir, 'crm_import.csv')}, rejected.csv and run_report.txt, plus one folder per week in ${join(outDir, 'weeks')}. State: ${statePath}`);
} catch (e) {
  console.error('Error: ' + e.message);
  process.exit(1);
}

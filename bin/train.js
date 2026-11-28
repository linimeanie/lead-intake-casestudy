#!/usr/bin/env node
// Learn the lead score from data/historical_leads.csv -> model/model.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parseCsv } from '../src/csv.js';
import { train } from '../src/score.js';

const input = process.argv[2] || new URL('../data/historical_leads.csv', import.meta.url);
const out = process.argv[3] || new URL('../model/model.json', import.meta.url);
const { rows } = parseCsv(readFileSync(input, 'utf8'));
const model = train(rows);
mkdirSync(new URL('../model/', import.meta.url), { recursive: true });
writeFileSync(out, JSON.stringify(model, null, 2) + '\n');
console.log(`Trained on ${model.check.trained_on} leads. Test AUC ${model.check.test_auc}. High score from ${model.high_score}.`);

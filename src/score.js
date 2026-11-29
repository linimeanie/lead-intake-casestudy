// Step 2: Score. A logistic regression learned from historical_leads.csv.
// It only uses facts we know at intake time (not minutes_to_first_contact,
// which happens after routing). Output: win probability and expected EUR.

export const FEATURES = ['channel', 'project_stage', 'phone_given', 'service', 'language'];
const CHANNELS = ['google', 'meta', 'bing', 'organic', 'partner'];

// Map a cleaned intake lead to the same features the history has.
export function featuresOf(lead) {
  let channel = String(lead.utm_source || '').toLowerCase();
  if (lead.source === 'partner_api') channel = 'partner';
  if (!CHANNELS.includes(channel)) channel = channel ? 'other' : 'organic';
  return {
    channel,
    project_stage: lead.project_stage || 'unknown',
    phone_given: lead.phone ? 'yes' : 'no',
    service: lead.service || 'unknown',
    language: lead.language || 'unknown',
  };
}

function encode(model, f) {
  const x = new Array(model.columns.length).fill(0);
  model.columns.forEach((c, j) => { const [k, v] = c.split('='); if (f[k] === v) x[j] = 1; });
  return x;
}
const sigmoid = z => 1 / (1 + Math.exp(-z));

export function fit(rows, { l2 = 1, iters = 3000, lr = 0.5 } = {}) {
  // One-hot, dropping the most common value of each feature as the baseline.
  const columns = [], baseline = {};
  for (const k of FEATURES) {
    const counts = {};
    rows.forEach(r => { counts[r[k]] = (counts[r[k]] || 0) + 1; });
    const vals = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    baseline[k] = vals[0];
    vals.slice(1).sort().forEach(v => columns.push(`${k}=${v}`));
  }
  const model = { columns, baseline, intercept: 0, weights: columns.map(() => 0) };
  const X = rows.map(r => encode(model, r)), y = rows.map(r => +r.won);
  const n = rows.length;
  for (let it = 0; it < iters; it++) {
    let g0 = 0; const g = model.weights.map(() => 0);
    for (let i = 0; i < n; i++) {
      const p = sigmoid(model.intercept + dot(model.weights, X[i]));
      const e = p - y[i];
      g0 += e;
      for (let j = 0; j < g.length; j++) if (X[i][j]) g[j] += e;
    }
    model.intercept -= lr * g0 / n;
    for (let j = 0; j < g.length; j++) model.weights[j] -= lr * (g[j] / n + l2 * model.weights[j] / n);
  }
  return model;
}
const dot = (w, x) => w.reduce((s, wj, j) => s + wj * x[j], 0);

export function predict(model, f) {
  return sigmoid(model.intercept + dot(model.weights, encode(model, f)));
}

export function auc(scores, labels) {
  const pairs = scores.map((s, i) => [s, labels[i]]).sort((a, b) => a[0] - b[0]);
  let rank = 0, sumPos = 0, pos = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i; while (j < pairs.length && pairs[j][0] === pairs[i][0]) j++;
    const avg = (i + j + 1) / 2;
    for (let k = i; k < j; k++) if (pairs[k][1]) { sumPos += avg; pos++; }
    rank = j; i = j;
  }
  const neg = pairs.length - pos;
  return (sumPos - pos * (pos + 1) / 2) / (pos * neg);
}

// Train on the full history and record the numbers we explain in the app.
export function train(history) {
  const rows = history.map(h => ({ ...h, won: +h.won, value: +h.contract_value_eur_net || 0 }));
  // Honest check: learn on older leads, test on the most recent 30%.
  const sorted = [...rows].sort((a, b) => a.created_at_utc.localeCompare(b.created_at_utc));
  const cut = Math.floor(sorted.length * 0.7);
  const trial = fit(sorted.slice(0, cut));
  const test = sorted.slice(cut);
  const testAuc = auc(test.map(r => predict(trial, r)), test.map(r => r.won));
  // Calibration on the same held-out leads: does a predicted 30% really win
  // about 30% of the time? Brier score = mean squared error of the predicted
  // chance (lower is better), compared with always predicting the base rate.
  const tp = test.map(r => ({ p: predict(trial, r), won: r.won }));
  const testRate = tp.reduce((a, x) => a + x.won, 0) / tp.length;
  const brier = tp.reduce((a, x) => a + (x.p - x.won) ** 2, 0) / tp.length;
  const brierBase = tp.reduce((a, x) => a + (testRate - x.won) ** 2, 0) / tp.length;
  const byP = [...tp].sort((a, b) => a.p - b.p);
  const mean = (g, f) => g.reduce((a, x) => a + f(x), 0) / g.length;
  const calibration = [0, 1, 2, 3, 4].map(i => { const g = byP.slice(Math.floor(i * byP.length / 5), Math.floor((i + 1) * byP.length / 5)); return { group: `${i * 20}-${(i + 1) * 20}%`, n: g.length, predicted: round(mean(g, x => x.p), 3), actual: round(mean(g, x => x.won), 3) }; });

  const model = fit(rows);
  const won = rows.filter(r => r.won);
  const valueByService = {};
  for (const r of won) (valueByService[r.service] ||= []).push(r.value);
  const avg = a => Math.round(a.reduce((s, v) => s + v, 0) / a.length);
  model.value_by_service = Object.fromEntries(Object.entries(valueByService).map(([k, v]) => [k, avg(v)]));
  model.value_overall = avg(won.map(r => r.value));
  model.base_rate = won.length / rows.length;
  const preds = rows.map(r => predict(model, r)).sort((a, b) => a - b);
  model.high_score = round(preds[Math.floor(preds.length * 0.8)], 2); // top 20% of past leads
  model.low_score = round(preds[Math.floor(preds.length * 0.3)], 2); // bottom 30% of past leads
  // How each priority tier did in the past: share of leads and real win rate.
  const scored = rows.map(r => ({ p: predict(model, r), won: r.won, value: r.value }));
  model.tiers = [['hot', model.high_score, 1.01], ['standard', model.low_score, model.high_score], ['low', 0, model.low_score]].map(([name, from, to]) => {
    const g = scored.filter(x => x.p >= from && x.p < to);
    const w = g.filter(x => x.won);
    return { name, from, share: round(g.length / rows.length, 3), n: g.length, win_rate: round(w.length / g.length, 3) };
  });
  const calTiers = [['hot', model.high_score, 1.01], ['standard', model.low_score, model.high_score], ['low', 0, model.low_score]].map(([name, from, to]) => {
    const g = tp.filter(x => x.p >= from && x.p < to);
    return { name, n: g.length, predicted: round(mean(g, x => x.p), 3), actual: round(mean(g, x => x.won), 3) };
  });
  model.check = { trained_on: rows.length, test_auc: round(testAuc, 3), test_size: test.length,
    calibration: { brier: round(brier, 4), brier_base: round(brierBase, 4), predicted_mean: round(mean(tp, x => x.p), 3), actual_rate: round(testRate, 3), quintiles: calibration, tiers: calTiers } };
  // In-sample tiers: the predicted average next to the real win rate.
  for (const t of model.tiers) { const g = scored.filter(x => tierOf(model, x.p) === t.name); t.predicted = round(g.reduce((a, x) => a + x.p, 0) / g.length, 3); }
  model.win_rates = winRates(rows);
  model.speed = speedTable(rows);
  model.odds = Object.fromEntries(model.columns.map((c, j) => [c, round(Math.exp(model.weights[j]), 2)]));
  model.weights = model.weights.map(w => round(w, 4));
  model.intercept = round(model.intercept, 4);
  return model;
}

function winRates(rows) {
  const out = {};
  for (const k of [...FEATURES, 'weekend']) {
    const g = {};
    for (const r of rows) { (g[r[k]] ||= [0, 0]); g[r[k]][0] += r.won; g[r[k]][1]++; }
    out[k] = Object.fromEntries(Object.entries(g).map(([v, [w, n]]) => [v, { rate: round(w / n, 3), n }]));
  }
  return out;
}
function speedTable(rows) {
  const bands = [[0, 15, 'within 15 min'], [16, 60, '16 to 60 min'], [61, 240, '1 to 4 hours'], [241, 1e9, 'over 4 hours']];
  return bands.map(([a, b, label]) => {
    const g = rows.filter(r => +r.minutes_to_first_contact >= a && +r.minutes_to_first_contact <= b);
    return { label, rate: round(g.reduce((s, r) => s + r.won, 0) / g.length, 3), n: g.length };
  });
}
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

// Priority tier of a score: hot (top 20% of past leads), low (bottom 30%), else standard.
export function tierOf(model, score) {
  if (score >= model.high_score) return 'hot';
  if (score < (model.low_score ?? 0.1)) return 'low';
  return 'standard';
}

// Why a lead got its score: start from the baseline lead and multiply the odds
// by each factor that differs from it. Fully transparent, no black box.
export function explain(model, f) {
  const factors = [];
  model.columns.forEach((c, j) => {
    const [k, v] = c.split('=');
    if (f[k] === v) factors.push({ feature: k, value: v, weight: model.weights[j], odds: round(Math.exp(model.weights[j]), 2) });
  });
  return { base: round(sigmoid(model.intercept), 3), factors, score: predict(model, f) };
}

export function scoreLead(model, lead) {
  const f = featuresOf(lead);
  const p = predict(model, f);
  const value = model.value_by_service[lead.service] ?? model.value_overall;
  return { score: round(p, 2), expected: Math.round(p * value), features: f };
}

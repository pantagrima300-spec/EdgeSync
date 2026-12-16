// Summarises the send-buffer A/B: loadtest/results/mem-sb*-run*.json (scripts/memprofile.ps1 -SendBuffer) and
// burst-sb*-*.json (scripts/sendbuffer-burst.ps1). Prints markdown; every number is computed from those files.
//   node loadtest/sbsummary.js > loadtest/results/SEND-BUFFER-SUMMARY.md
const fs = require('fs'), path = require('path')
const dir = path.join(__dirname, 'results')
const rd = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^﻿/, ''))
const med = (x) => { const s = [...x].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const cell = (x, d = 1) => `${med(x).toFixed(d)} (${Math.min(...x).toFixed(d)}-${Math.max(...x).toFixed(d)})`
const SB = [256, 128, 64, 32, 16]
const mem = fs.readdirSync(dir).filter((f) => /^mem-sb\d+-.*-run\d+\.json$/.test(f)).map(rd)
const by = {}; for (const r of mem) (by[r.label] ??= []).push(r)
const M = {
  'working set, steady (MB)': (r) => r.before_gc.process.working_set_mb,
  'working set after forced GC (MB)': (r) => r.after_forced_gc.process.working_set_mb,
  'live heap after GC (MB)': (r) => r.after_forced_gc.memstats.heap_alloc_mb,
  'HeapInuse (MB)': (r) => r.before_gc.memstats.heap_inuse_mb,
  'StackInuse (MB)': (r) => r.before_gc.memstats.stack_inuse_mb,
}
console.log('# Send-buffer A/B (generated)\n\nMedian (min-max) of 3 runs. 5000 peers, 1000 rooms x 5.\n')
for (const mode of ['idle', 'load']) {
  console.log(`### Memory, ${mode}\n\n| metric | ${SB.map((s) => `buffer ${s}`).join(' | ')} |\n|---|${SB.map(() => '---').join('|')}|`)
  for (const [k, f] of Object.entries(M)) console.log(`| ${k} | ${SB.map((s) => cell((by[`sb${s}-${mode}-5000`] || []).map(f))).join(' | ')} |`)
  const base = med(by[`sb256-${mode}-5000`].map(M['live heap after GC (MB)']))
  console.log(`| live heap saved vs 256 (KB/peer) | ${SB.map((s) => ((base - med(by[`sb${s}-${mode}-5000`].map(M['live heap after GC (MB)']))) * 1024 / 5000).toFixed(1)).join(' | ')} |\n`)
}
console.log('### False kicks under bursts (healthy readers; 20 rooms x 5 peers, 2 writers/room, 10 s window)\n')
console.log('| buffer | rate per writer | total updates/s | kicks per run (3 runs) | delivery ratio per run | p99 latency ms (median) |\n|---|---|---|---|---|---|')
for (const s of SB) for (const r of [50, 200, 1000]) {
  const js = [1, 2, 3].map((k) => rd(`burst-sb${s}-r${r}-run${k}.json`))
  console.log(`| ${s} | ${r} | ${med(js.map((j) => j.updates_sent_per_s)).toFixed(0)} | ${js.map((j) => j.relay_healthz.after.kicks - j.relay_healthz.before.kicks).join(', ')} | ${js.map((j) => j.delivery_ratio.toFixed(3)).join(', ')} | ${med(js.map((j) => j.latency_ms.p99)).toFixed(2)} |`)
}
console.log('\n### Same burst at scale: 1000 rooms x 5 peers = 5000 peers, 2 writers/room, 10 s window\n')
console.log('| buffer | rate per writer | total updates/s | kicks per run (3 runs) | delivery ratio per run | p99 latency ms (median) |\n|---|---|---|---|---|---|')
for (const s of [256, 128, 64]) for (const r of [10, 20]) {
  const js = [1, 2, 3].map((k) => rd(`scale-sb${s}-r${r}-run${k}.json`))
  console.log(`| ${s} | ${r} | ${med(js.map((j) => j.updates_sent_per_s)).toFixed(0)} | ${js.map((j) => j.relay_healthz.after.kicks - j.relay_healthz.before.kicks).join(', ')} | ${js.map((j) => j.delivery_ratio.toFixed(3)).join(', ')} | ${med(js.map((j) => j.latency_ms.p99)).toFixed(2)} |`)
}
console.log('\n### A peer that stops reading (200 updates/s per writer)\n\n| buffer | kicks per run | how the stalled peer ended |\n|---|---|---|')
for (const s of SB) {
  const js = [1, 2, 3].map((k) => rd(`burst-sb${s}-stall-run${k}.json`))
  console.log(`| ${s} | ${js.map((j) => j.relay_healthz.after.kicks - j.relay_healthz.before.kicks).join(', ')} | ${js.map((j) => JSON.stringify(j.stalled_peers.how_they_ended)).join(' ')} |`)
}

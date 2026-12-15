// Turns loadtest/results/*.json into a Markdown table: median of the runs, with the min-max range, per scenario.
// Usage: node loadtest/summarize.js > loadtest/results/SUMMARY.md
const fs = require('fs')
const path = require('path')
const dir = path.join(__dirname, 'results')
const by = {}
for (const f of fs.readdirSync(dir)) {
  const m = f.match(/^(.+)-run(\d+)\.json$/)
  if (!m) continue
  const gen = JSON.parse(fs.readFileSync(path.join(dir, f)))
  const relayFile = path.join(dir, `${m[1]}-run${m[2]}.relay.json`)
  const rel = fs.existsSync(relayFile) ? JSON.parse(fs.readFileSync(relayFile)) : null
  ;(by[m[1]] ||= []).push({ run: +m[2], gen, rel })
}
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2 }
const cell = (xs, d = 2) => {
  const v = xs.filter((x) => x != null && !Number.isNaN(x))
  if (!v.length) return 'n/a'
  const f = (x) => (Math.round(x * 10 ** d) / 10 ** d).toString()
  return v.length === 1 ? f(v[0]) : `${f(med(v))} (${f(Math.min(...v))}-${f(Math.max(...v))})`
}
const order = ['floor-100', 'A-100', 'A-400', 'B-500', 'B-1000', 'B-2000', 'B-5000', 'C-writers', 'D-db-1000', 'E-control', 'E-stall', 'F-storm', 'B-10000', 'S-hot']
const names = Object.keys(by).sort((a, b) => order.indexOf(a) - order.indexOf(b))
console.log('Median of the runs, with (min-max) across runs. Latency in ms, measured sender-to-receiver on one clock.\n')
console.log('| scenario | runs | peers up | delivery % | p50 | p95 | p99 | max | deliveries/s | relay peak MB | relay mean cores |')
console.log('|---|---|---|---|---|---|---|---|---|---|---|')
for (const n of names) {
  const rs = by[n].sort((a, b) => a.run - b.run)
  const g = (fn) => rs.map((r) => fn(r.gen))
  console.log(
    `| ${n} | ${rs.length} | ${cell(g((x) => x.peers.connected), 0)}/${rs[0].gen.peers.target} | ${cell(g((x) => x.delivery_ratio * 100), 2)} | ${cell(g((x) => x.latency_ms.p50), 3)} | ${cell(g((x) => x.latency_ms.p95), 3)} | ${cell(g((x) => x.latency_ms.p99), 3)} | ${cell(g((x) => x.latency_ms.max), 1)} | ${cell(g((x) => x.deliveries_per_s), 0)} | ${cell(rs.map((r) => r.rel?.relay_process.peak_working_set_mb), 0)} | ${cell(rs.map((r) => r.rel?.relay_process.mean_cpu_cores_busy), 2)} |`,
  )
}
console.log('\nPer-scenario extras (first run shown; see the JSON for all):\n')
for (const n of names) {
  const r = by[n][0].gen
  const extra = []
  if (r.stalled_peers) extra.push(`stalled peers ended: ${JSON.stringify(r.stalled_peers.how_they_ended)}`)
  if (r.reconnect_storm) extra.push(`storm: killed ${r.reconnect_storm.connections_killed}, rejoined ${r.reconnect_storm.rejoined}, failed ${r.reconnect_storm.rejoin_failed}, rejoin p50 ${r.reconnect_storm.rejoin_to_first_frame_ms.p50} ms p95 ${r.reconnect_storm.rejoin_to_first_frame_ms.p95} ms max ${r.reconnect_storm.rejoin_to_first_frame_ms.max} ms; replay ${r.join_replay_not_counted.frames} frames / ${(r.join_replay_not_counted.bytes / 1024).toFixed(0)} KiB not counted`)
  if (Object.keys(r.peers.unexpected_disconnects || {}).length) extra.push(`unexpected disconnects: ${JSON.stringify(r.peers.unexpected_disconnects)}`)
  if (r.write_errors || r.writer_ticks_skipped_no_connection) extra.push(`generator write errors ${r.write_errors}, skipped ticks ${r.writer_ticks_skipped_no_connection}`)
  const h = r.relay_healthz?.delta
  if (h) extra.push(`relay counters: kicks +${h.kicks}, rejected +${h.rejected}, persisted +${h.persisted_updates}, persist_errors +${h.persist_errors}, pending after ${r.relay_healthz.after.pending_updates}`)
  if (extra.length) console.log(`- **${n}**: ${extra.join('; ')}`)
}

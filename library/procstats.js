// A process's own memory and CPU, for the Processes page's list of every process Thoth runs.
//   own()        { rss, heapUsed, cpuMs, at } of this process
//   report(send) in a helper process the server forked: its stats sent every 2 s ({ type: 'stats', … })
// Processes the server only knows by their files (a crawl, a download run) write own() into their progress file.
'use strict';
function own() {
  const m = process.memoryUsage(), c = process.cpuUsage();
  return { rss: m.rss, heapUsed: m.heapUsed, cpuMs: Math.round((c.user + c.system) / 1000), at: Date.now() };
}
function report(send) {
  const tick = () => { try { send(Object.assign({ type: 'stats' }, own())); } catch { /* the server is gone */ } };
  tick();
  setInterval(tick, 2000).unref();
}
module.exports = { own, report };

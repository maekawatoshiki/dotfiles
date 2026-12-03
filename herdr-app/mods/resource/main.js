// Resource: CPU and memory of the machine the shown space runs on.
// Follows the focused space (This computer, ssh machines). Inside a container
// (k8s pod, docker) it reads the cgroup, so numbers are against the pod's limits.
// The collector is collect.sh, inlined below so it also runs on remote machines.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, focused, spaces, theme, window } from "herdr";

const SCRIPT = String.raw`# Resource collector: prints "key value..." lines; one ~1 s sample.
# macOS: top/vm_stat/sysctl. Linux: /proc, and the container's cgroup (k8s pod, docker)
# when inside one, so CPU/memory are against the pod's limits, not the node's.
LC_ALL=C; export LC_ALL
os=$(uname -s)
echo "host $(hostname 2>/dev/null | cut -d. -f1)"
if [ "$os" = Darwin ]; then
  echo "os darwin"; echo "mode host"
  echo "ncpu $(sysctl -n hw.ncpu)"
  echo "load $(sysctl -n vm.loadavg | tr -d '{}')"
  vm_stat | awk -v total="$(sysctl -n hw.memsize)" '
    /page size of/ { ps = $8 }
    /^Anonymous pages/ { a = $3 } /^Pages purgeable/ { p = $3 }
    /^Pages wired down/ { w = $4 } /^Pages occupied by compressor/ { c = $5 }
    END { gsub(/\./, "", a); gsub(/\./, "", p); gsub(/\./, "", w); gsub(/\./, "", c)
          printf "mem %.0f %.0f\n", (a - p + w + c) * ps, total }'
  sysctl -n vm.swapusage | awk '{ u = $6; t = $3; sub(/M/, "", u); sub(/M/, "", t); printf "swap %.0f %.0f\n", u * 1048576, t * 1048576 }'
  top -l 2 -n 0 -s 1 | awk '/^CPU usage/ { i = $7 } END { sub(/%/, "", i); printf "cpu %.1f\n", 100 - i }'
  exit 0
fi

echo "os linux"
cg=/sys/fs/cgroup
container=0
{ [ -n "$KUBERNETES_SERVICE_HOST" ] || [ -d /var/run/secrets/kubernetes.io ] || [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ -f $cg/memory.max ]; } && container=1
ncpu=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN)
memtotal=$(awk '/^MemTotal/ { print $2 * 1024 }' /proc/meminfo)

cg_cpu_usec() { # cumulative CPU of this cgroup, microseconds
  if [ -f $cg/cpu.stat ] && [ -f $cg/cgroup.controllers ]; then awk '/^usage_usec/ { print $2 }' $cg/cpu.stat
  elif [ -f $cg/cpuacct/cpuacct.usage ]; then awk '{ printf "%.0f\n", $1 / 1000 }' $cg/cpuacct/cpuacct.usage
  fi
}
host_cpu() { awk '/^cpu / { t = 0; for (i = 2; i <= NF; i++) t += $i; print t, $5 + $6 }' /proc/stat; }

if [ $container = 1 ]; then
  echo "mode container"
  limit=""
  if [ -f $cg/cpu.max ]; then limit=$(awk '$1 != "max" { printf "%.2f", $1 / $2 }' $cg/cpu.max)
  elif [ -f $cg/cpu/cpu.cfs_quota_us ]; then limit=$(awk -v p="$(cat $cg/cpu/cpu.cfs_period_us)" '$1 > 0 { printf "%.2f", $1 / p }' $cg/cpu/cpu.cfs_quota_us)
  fi
  [ -n "$limit" ] && ncpu=$limit
  if [ -f $cg/memory.current ]; then
    used=$(( $(cat $cg/memory.current) - $(awk '/^inactive_file / { print $2 }' $cg/memory.stat) ))
    max=$(cat $cg/memory.max); [ "$max" = max ] && max=$memtotal
    sw=$(cat $cg/memory.swap.current 2>/dev/null || echo 0); swmax=$(cat $cg/memory.swap.max 2>/dev/null || echo 0)
    [ "$swmax" = max ] && swmax=$(awk '/^SwapTotal/ { print $2 * 1024 }' /proc/meminfo)
  else
    used=$(( $(cat $cg/memory/memory.usage_in_bytes) - $(awk '/^total_inactive_file / { print $2 }' $cg/memory/memory.stat) ))
    max=$(cat $cg/memory/memory.limit_in_bytes); [ "$max" -gt "$memtotal" ] && max=$memtotal
    sw=0; swmax=0
  fi
  echo "mem $used $max"; echo "swap $sw $swmax"
  c1=$(cg_cpu_usec)
else
  echo "mode host"
  awk '/^MemTotal/ { t = $2 } /^MemAvailable/ { a = $2 } /^SwapTotal/ { st = $2 } /^SwapFree/ { sf = $2 }
       END { printf "mem %.0f %.0f\nswap %.0f %.0f\n", (t - a) * 1024, t * 1024, (st - sf) * 1024, st * 1024 }' /proc/meminfo
  h1=$(host_cpu)
fi
echo "ncpu $ncpu"
echo "load $(cut -d' ' -f1-3 /proc/loadavg)"
u1=$(cut -d" " -f1 /proc/uptime)
sleep 1
u2=$(cut -d" " -f1 /proc/uptime)
dt=$(awk -v a="$u1" -v b="$u2" 'BEGIN { d = b - a; print (d > 0.2 ? d : 1) }')
if [ $container = 1 ]; then
  c2=$(cg_cpu_usec)
  [ -n "$c1" ] && awk -v a="$c1" -v b="$c2" -v n="$ncpu" -v dt="$dt" 'BEGIN { printf "cpu %.1f\n", (b - a) / 10000 / n / dt }'
else
  echo "$h1 $(host_cpu)" | awk '{ dt = $3 - $1; di = $4 - $2; printf "cpu %.1f\n", (dt > 0 ? (dt - di) * 100 / dt : 0) }'
fi
`;
const POLL_MS = 10000;

function parse(out) {
  const d = {};
  for (const line of out.split("\n")) {
    const [k, ...v] = line.trim().split(/\s+/);
    if (k === "mem" || k === "swap") d[k] = { used: +v[0], total: +v[1] };
    else if (k === "load") d.load = v.join(" ");
    else if (k === "cpu" || k === "ncpu") d[k] = +v[0];
    else if (k) d[k] = v.join(" ");
  }
  return d;
}

const gib = (b) => (b / 1073741824).toFixed(b >= 10 * 1073741824 ? 0 : 1) + "G";
const size = (b) => b >= 1073741824 ? gib(b) : (b / 1048576).toFixed(0) + "M";

export default class Resource extends View {
  init(_props, cx) {
    this.data = {};        // machine key -> parsed sample
    this.errors = {};
    this.busy = false;
    this.width = 300;
    this.machine = this.current();
    this.poll(cx);
    cx.timer.every(POLL_MS, (cx) => { if (window()?.visible !== false) this.poll(cx); });
  }

  current() {
    const id = focused()?.space;
    const s = spaces().find((x) => x.id === id);
    return s?.machine ?? null;
  }

  poll(cx) {
    if (this.busy) return;
    this.busy = true;
    const m = this.machine;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", SCRIPT], { on: m, timeout: 15000 });
        this.data[m ?? ""] = parse(r.stdout);
        delete this.errors[m ?? ""];
      } catch (e) {
        this.errors[m ?? ""] = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  bar(pct, t) {
    const p = Math.max(0, Math.min(100, pct || 0));
    const c = p >= 90 ? t.ansi1 : p >= 70 ? t.ansi3 : t.accent;
    const w = Math.max(0, this.width - 32);
    return div().w_full().h(4).rounded(2).bg(t.raised).child(div().w((w * p) / 100).h(4).rounded(2).bg(c));
  }

  card(title, right, pct, sub, t) {
    return v_flex().gap(3)
      .child(h_flex().items_center()
        .child(div().flex_1().text_color(t.muted).child(title))
        .child(div().text_color(t.foreground).font_medium().child(right)))
      .child(this.bar(pct, t))
      .child(div().text_size(11).text_color(t.dim).truncate().child(sub));
  }

  render(cx) {
    const t = theme();
    const m = this.current();
    if (m !== this.machine) { this.machine = m; this.poll(cx); }
    const key = m ?? "";
    const d = this.data[key];
    const err = this.errors[key];
    const label = m ?? "This computer";

    // Styled like the sidebar's Spaces / Agents sections.
    const root = v_flex().id("root").size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(12)
      .on_size_change((s, cx) => { if (Math.abs(s.width - this.width) > 1) { this.width = s.width; cx.notify(); } });
    if (this.width < 120) return root; // collapsed sidebar

    root.child(h_flex().px(16).h(41).pt(14).pb(5).flex_none().items_center().gap(6)
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Resource"))
      .child(d?.mode === "container" ? div().px(4).rounded(3).bg(t.accent).text_color(t.accent_foreground).text_size(10).child("pod") : div())
      .child(div().flex_1())
      .child(div().text_size(11).text_color(t.dim).truncate().child(d?.host && d.host !== label ? `${label} · ${d.host}` : label)));

    const body = v_flex().flex_1().min_h(0).px(16).pb(8).gap(8);
    if (!d) return root.child(body.child(div().text_color(err ? t.ansi1 : t.dim).child(err ?? "measuring…")));

    const pod = d.mode === "container";
    const cores = d.ncpu ? `${d.ncpu}${pod ? " cpu limit" : " cores"}` : "";
    body.child(this.card("CPU", `${(d.cpu ?? 0).toFixed(0)}%`, d.cpu, `${cores} · load ${d.load ?? "-"}${pod ? " (node)" : ""}`, t));
    if (d.mem) {
      const pct = (d.mem.used / d.mem.total) * 100;
      const sw = d.swap?.total ? ` · swap ${size(d.swap.used)}/${size(d.swap.total)}` : "";
      body.child(this.card("Memory", `${gib(d.mem.used)} / ${gib(d.mem.total)}`, pct, `${pct.toFixed(0)}%${pod ? " of limit" : ""}${sw}`, t));
    }

    if (err) body.child(div().text_size(11).text_color(t.ansi1).truncate().child(err));
    return root.child(body);
  }
}

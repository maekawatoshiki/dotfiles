# Resource collector: prints "key value..." lines; one ~1 s sample.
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

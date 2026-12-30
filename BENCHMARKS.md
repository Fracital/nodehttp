# Benchmarks

Canonical benchmark file for `@sysce/nodehttp`. Keep this file mirrored with the
`## Benchmarks` section of [readme.md](./readme.md). `holywisp pm-build` reads
`BENCHMARKS.md` and renders it into the `#benchmarks` tab on `pm.eli.gift`.

## Charts

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./bench/charts/http-rps-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./bench/charts/http-rps.png" />
  <img src="./bench/charts/http-rps.png" alt="HTTP throughput comparison across nodehttp, node:http, Hono, Fastify, and Express" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./bench/charts/http-latency-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./bench/charts/http-latency.png" />
  <img src="./bench/charts/http-latency.png" alt="HTTP p50 and p99 latency comparison across nodehttp, node:http, Hono, Fastify, and Express" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./bench/charts/ws-echo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./bench/charts/ws-echo.png" />
  <img src="./bench/charts/ws-echo.png" alt="WebSocket 1 KiB echo throughput and latency comparison across nodehttp and ws" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./bench/charts/evolution-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./bench/charts/evolution.png" />
  <img src="./bench/charts/evolution.png" alt="nodehttp 1.9.1 vs 1.9.2 throughput and latency evolution" />
</picture>

## Environment

- CPU: `12th Gen Intel(R) Core(TM) i7-1265U` (12 logical CPUs)
- Kernel and OS: `linux 6.19.10-300.fc44.x86_64 x64`
- Node: `v24.24.0`
- Load average: start `14.12, 11.62, 10.43`, end `13.74, 12.03, 10.66` (shared host with concurrent background load; paired rotated 3-round medians used)
- Run config: 3 paired rotated rounds, 16 keep-alive connections, 100 warmup + 5,000 requests/run (HTTP), 32 warmup + 2,000 x 1 KiB messages/run (WebSocket), 4,193-byte static HTML file, 0 errors across all runs

## Package versions and runtime dependencies

| Package | Version | Direct deps | Transitive runtime deps |
| --- | --- | ---: | ---: |
| `@sysce/nodehttp` | `1.9.2` | **0** | **0** |
| `node:http` | `v24.24.0` (built-in) | 0 | 0 |
| `fastify` | `5.12.5` | 15 | 45 |
| `hono` (+ `@hono/node-server`) | `4.13.16` (`2.1.6`) | 0 (0) | 0 (0) |
| `express` | `5.3.0` | 28 | 64 |
| `ws` | `8.23.2` | 0 | 0 |

## HTTP benchmarks

Medians of 3 paired rotated rounds on loopback with 16 keep-alive connections and 0 errors. Best value in each column is in **bold**.

### Bench A: plaintext `GET /ping` -> `200 "ok"`

| Target | req/s | p50 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: |
| **nodehttp 1.9.2 (custom)** | **16,771** | **0.864** | **2.111** |
| node:http | 13,399 | 1.066 | 4.329 |
| hono 4.13.16 | 12,494 | 1.142 | 2.957 |
| fastify 5.12.5 | 12,389 | 1.224 | 3.351 |
| nodehttp 1.9.2 (native) | 10,210 | 1.404 | 5.511 |
| express 5.3.0 | 9,860 | 1.512 | 4.521 |

### Bench B: JSON `GET /json` -> `200 {"hello":"world","ok":true}`

| Target | req/s | p50 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: |
| **nodehttp 1.9.2 (custom)** | **16,344** | **0.851** | **2.520** |
| node:http | 16,043 | 0.969 | 4.996 |
| hono 4.13.16 | 10,975 | 1.301 | 3.983 |
| fastify 5.12.5 | 10,550 | 1.301 | 4.786 |
| nodehttp 1.9.2 (native) | 9,714 | 1.513 | 4.557 |
| express 5.3.0 | 8,444 | 1.758 | 3.767 |

### Bench C: 20-route table + wildcard `GET /route-19`

| Target | req/s | p50 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: |
| **nodehttp 1.9.2 (custom)** | **13,200** | **0.980** | **3.817** |
| hono 4.13.16 | 10,542 | 1.329 | 6.915 |
| node:http | 9,037 | 1.126 | 7.485 |
| nodehttp 1.9.2 (native) | 8,106 | 1.747 | 6.367 |
| express 5.3.0 | 7,040 | 2.205 | 6.931 |
| fastify 5.12.5 | 5,153 | 2.748 | 8.752 |

### Bench D: 4 KiB static HTML (`/index.html`, 4,193 B)

| Target | req/s | p50 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: |
| **node:http** | **6,861** | **2.268** | **3.720** |
| fastify 5.12.5 | 5,433 | 2.870 | 5.953 |
| nodehttp 1.9.2 (custom) | 4,714 | 3.207 | 8.120 |
| nodehttp 1.9.2 (native) | 3,525 | 4.910 | 9.167 |
| express 5.3.0 | 3,473 | 4.454 | 10.395 |
| hono 4.13.16 | 2,890 | 4.981 | 12.266 |

## WebSocket benchmarks

### Bench E: WebSocket 1 KiB echo (2,000 x 1 KiB)

| Target | msg/s | MiB/s | p50 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: | ---: |
| **nodehttp 1.9.2 (custom)** | **22,258** | **21.74** | **0.671** | 3.038 |
| nodehttp 1.9.2 (native) | 20,819 | 20.33 | 0.695 | **1.519** |
| ws 8.23.2 | 14,922 | 14.57 | 0.974 | 2.639 |

## nodehttp 1.9.1 vs 1.9.2 evolution

The 1.9.1 baseline ran at lower host load than the 1.9.2 run (start loadavg `14.12`, end `13.74`), so raw throughput on CPU-bound plaintext and 20-route runs reflects higher contention. Even under heavier host load, 1.9.2 cuts p50 latency across all five workloads, cuts p99 latency on all four HTTP workloads (static 4 KiB p99 drops from 52.291 ms to 8.120 ms), raises WebSocket echo throughput by 1.20x, and doubles JSON throughput (2.03x).

| Workload | 1.9.1 throughput | 1.9.2 throughput | Delta | 1.9.1 p50 -> 1.9.2 p50 | 1.9.1 p99 -> 1.9.2 p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Plaintext (`GET /ping`) | 18,107 req/s | 16,771 req/s | 0.93x (-7%) | 0.915 -> **0.864 ms** | 3.082 -> **2.111 ms** |
| JSON (`GET /json`) | 8,043 req/s | **16,344 req/s** | **2.03x (+103%)** | 1.646 -> **0.851 ms** | 4.686 -> **2.520 ms** |
| 20 routes (`GET /route-19`) | 16,625 req/s | 13,200 req/s | 0.79x (-21%) | 1.905 -> **0.980 ms** | 5.557 -> **3.817 ms** |
| Static 4 KiB HTML | 4,309 req/s | **4,714 req/s** | **1.09x (+9%)** | 11.061 -> **3.207 ms** | 52.291 -> **8.120 ms** |
| WebSocket 1 KiB echo | 18,612 msg/s | **22,258 msg/s** | **1.20x (+20%)** | 0.758 -> **0.671 ms** | 2.578 -> 3.038 ms |

## Reproducibility

```sh
node bench/rival-bench.mjs --rounds 3 --out bench/results.json
python3 bench/charts.py
node bench/http-bench.js
```

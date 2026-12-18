---
title: Run a cluster
description: Size the nodes, label failure domains, write the node config and run leader0-node under systemd or as a Kubernetes StatefulSet.
sidebar:
  order: 1
---

This page takes you from the 3-node cluster in the [quickstart](/quickstart) to one you
can run for real: which binary, what hardware, how to label failure domains, what goes in each
node's config file, and how to run it under systemd or Kubernetes.

## Pick a binary

There are two node binaries, built from the same source and reading the same config files.

| Binary                | Runs                                                                         | Build                                                             |
| --------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `leader0-node-single` | One node, one copy of every batch                                            | `cargo build --release -p leader0-node --bin leader0-node-single` |
| `leader0-node`        | A cluster: replication, repair, placement, moving streams, the control plane | `cargo build --release -p leader0-cluster --bin leader0-node`     |

Both are open source (Apache-2.0). The single-node binary refuses anything that needs a second
node, by name, before it writes anything: `peers`, `target_copies` above 1, a stream with
`copies` above 1, `control: true`, write caching (`flush_delay_ms` above 0, since with one
copy a power cut would lose what was acknowledged), `object_store.takeover_ms` and
`object_store.destinations`, and a data directory a cluster has used.

```text
Error: --nodes 3: this binary runs one node; for a cluster run leader0-node (Core), see /editions/ in the docs
```

The rest of this page is about `leader0-node`. It also runs one node, from a one-node config
(`leader0-node init --nodes 1`).

### Release binaries

Each [release](https://github.com/aperiodic-io/leader0/releases) has both binaries for Linux,
x86_64 and aarch64, in `leader0-<version>-<arch>-unknown-linux-gnu.tar.gz`
(`leader0-0.9.0-x86_64-unknown-linux-gnu.tar.gz`), and `SHA256SUMS` for every tarball. Check
them with `sha256sum -c SHA256SUMS`. They're linked against glibc.

### The container image

`ghcr.io/aperiodic-io/leader0` is published from version tags (`:<version>`, `:<major.minor>`
and `:latest`; linux/amd64 and linux/arm64). Its entrypoint is `leader0-node`, so the container's
arguments are the command line (`serve --config ...`). It runs as user 65532 with its working
directory at `/data`. Pin a version tag, never `latest`: a pod restarted after a release would
run another build than its peers.

There's no image of the single-node binary. To run one node from the image, write a one-node
config and start only that node:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/node:/data/node" \
  ghcr.io/aperiodic-io/leader0:0.9.0 init --nodes 1 --dir /data/node
```

(`ghcr.io/aperiodic-io/leader0-community` isn't published any more; its 0.9.0 tags remain.)

## Hardware

leader0 doesn't publish a sizing table yet. Here's what the design tells you.

- **Disk latency is your append latency.** By default every ack waits for an `fsync` on
  each node that holds a copy. Use local SSDs with low fsync latency (NVMe-class), one data
  directory per disk. `leader0_fsync_seconds` shows what you're getting.
- **Disk space is preallocated.** The log is made of segment files, 1 GiB each by default
  (`segment_size`), and the node keeps spare segments ready. The write gate also keeps two
  segments' worth free (`disk_reserve_bytes`). Locally, use `init --segment-mb 64`.
- **RAM goes to recent data, not to history.** Batches in the active segment cost about
  340 bytes each in RAM until the segment is sealed. Once sealed they cost about 6 bytes each.
  So a node that retains tens of millions of batches (one market-data deployment keeps
  about 74 GiB of log per node) still fits in a modest pod. A smaller `segment_size` lowers
  the active segment's share.
- **Many streams are cheap when idle.** A stream in RAM costs about 1.6 KB. One nobody has
  used for 10 minutes leaves RAM and costs about 37 bytes
  (see [Retention](/operate/retention#dormant-streams)).
- **Set a memory limit.** Under a cgroup memory limit (a pod's or systemd's `MemoryMax`) the
  node sizes its caches and its dedup budget to fit, and logs the result at startup:
  `memory plan: limit ... MiB; tail cache ..., requests in flight ..., dedup ids ...`.
- **CPU:** by default `serve` runs the network and replication on one thread, which is the
  least CPU per record. `--runtime multi-thread` gets about 37% more peak throughput on 2
  cores, at about 30% more CPU per batch. Use it only on a node with 2+ cores to itself.
- **Recovery is single-threaded.** A restart reads the segment index files and replays the
  tail of the log. It logs its progress every 5 s (`recovery_progress_ms`).

A cluster can have at most 32 nodes (the ack carries a 32-bit node mask).

## Memory bounds

Everything a node holds in memory has a budget. Under a cgroup memory limit, the budgets you
leave unset are a share of the limit, never more than their fixed default:

| Budget                    | Share of the limit                 | Without a limit | What it holds                                                                                              |
| ------------------------- | ---------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------- |
| `tail_cache_bytes`        | a sixteenth                        | 64 MiB          | Recent batches, for live subscribers.                                                                      |
| `inflight_bytes`          | a sixteenth, three times           | 256 MiB, ×3     | Requests being served: clients', as much again for peers, and again for copies sent after an ack.          |
| `dedup_max_total_entries` | an eighth, at about 28 bytes an id | 32,000,000 ids  | Dedup ids across all streams. Past it, every stream's window shortens.                                     |
| `memory_reserve_bytes`    | a tenth                            | none            | The write gate refuses appends (retryably) while less than this is available.                              |
| `hot_streams_bytes`       | fixed                              | 256 MiB         | Streams in RAM. Past it, idle streams leave early ([dormant streams](/operate/retention#dormant-streams)). |
| `summary_cache_bytes`     | fixed                              | 64 MiB          | Page cache of the streams database.                                                                        |

Past `inflight_bytes`, the node stops reading a connection until there's room, so the sender
waits. The node logs what the budgets come to at startup, and warns if they add up to more than
the limit:

```text
memory plan: limit 4000 MiB; tail cache 64, requests in flight 750 (clients, peers, copies after an ack), streams in RAM 256, summaries 64, dedup ids 499, write gate reserve 400: 2033 MiB in all
```

Per-stream caps keep one stream or one client from taking the rest: `max_writer_logs_per_stream`,
`compacted_stream_bytes_max`, `max_held_batches_per_feed` and `max_conns` (see the
[config reference](/reference/config#limits)). What's left grows with the active segment's
batches, about 340 bytes each until the segment is sealed.

## Failure domains

Every node has a `domain` label: a rack, a zone, a host. leader0 puts at most one copy of a
stream in each domain, and an ack's `copies` counts distinct domains, not nodes. So:

- Give nodes that can fail together the same label, and nodes that can't, different ones.
- A stream lives on `target_copies` nodes (3 by default), one per domain. If your nodes share
  domains, each stream has fewer holders than `target_copies`.
- With no more nodes than copies, each in its own domain, every node holds every stream.

The labels are free text. Nothing checks they match the real topology, so get them right.

## The node config

Each node reads one JSON file. `leader0-node init` writes one with nearly every key at its
default (it leaves out the budgets the node sizes from its memory limit at startup); start from
that. These are the keys you'll actually touch:

```json
{
  "id": 0,
  "domain": "eu-west-1a",
  "data_dir": "/var/lib/leader0",
  "listen_tcp": "0.0.0.0:7000",
  "listen_metrics": "10.0.1.10:9464",
  "token": "<32 hex chars>",
  "peers": [
    { "id": 1, "domain": "eu-west-1b", "addr": "tcp://10.0.1.11:7000" },
    { "id": 2, "domain": "eu-west-1c", "addr": "tcp://10.0.1.12:7000" }
  ],
  "target_copies": 3,
  "dedup_window_ms": 300000,
  "retention_bytes": 800000000000,
  "retention_ms": null,
  "streams": {
    "nasdaq/*": { "retention_ms": 604800000 }
  },
  "flush_delay_ms": 0,
  "drain_timeout_ms": 10000
}
```

| Key                               | What it does                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `domain`                    | This node's number and failure-domain label. Ids are unique in the cluster.                                                     |
| `data_dir`                        | Where the log, indexes and stream summaries live. One node per directory; a second node on the same directory refuses to start. |
| `listen_tcp`                      | The client and peer port. An IP and port, not a hostname.                                                                       |
| `listen_metrics`                  | Plain-HTTP `/metrics`, `/health` and `/live`. See [Monitoring](/operate/monitoring).                                            |
| `token`                           | The cluster's token. Clients and peers present it. See [TLS and tokens](/operate/security).                                     |
| `peers`                           | Every other node: `id`, `domain`, `addr` (`tcp://host:port` or `tls://host:port`).                                              |
| `target_copies`                   | How many nodes hold each stream. If the file leaves it out: 3, or the number of nodes if fewer.                                 |
| `dedup_window_ms`                 | Turns dedup on. **Off by default.** See [Dedup](/concepts/dedup).                                                               |
| `retention_bytes`, `retention_ms` | The node's cap on its log. See [Retention](/operate/retention).                                                                 |
| `streams`                         | Per-stream and per-class settings (retention, compaction, copies).                                                              |
| `flush_delay_ms`                  | 0 (default) fsyncs before every ack. Above 0 is write caching. See [Durability](/concepts/durability).                          |
| `drain_timeout_ms`                | How long a SIGTERM drain may take (default 10 s).                                                                               |
| `rpc_timeout_ms`                  | How long a peer request may take (default 1 s, plus the request's bytes at 4 MB/s).                                             |
| `repair_interval_ms`              | How often each node runs a repair pass against its peers (default 1 s).                                                         |
| `tls`, `peer_token`, `tokens`     | Encryption and scoped tokens. See [TLS and tokens](/operate/security).                                                          |

Every other key, with its default, is in the [config reference](/reference/config).

:::caution
Unknown keys are ignored, not refused. A typo such as `"retention_hours"` starts a node
without the setting you meant. Diff your file against what `init` writes.
:::

Every node needs the same node list, `target_copies` and `copies` of every stream class.
Nothing checks the configs against each other. Once you've run
[`leader0-node place`](/operate/scaling), the list `place` gave takes over from each
config's `peers`, so this only bites before then.

## cluster.json: what clients get

`init` also writes `cluster.json`. It's what the CLI's `--cluster` flag reads, and what you hand
to the people running producers and consumers:

```json
{
  "token": "<32 hex chars>",
  "nodes": [
    "tcp://10.0.1.10:7000",
    "tcp://10.0.1.11:7000",
    "tcp://10.0.1.12:7000"
  ],
  "ca": "/etc/leader0/ca.pem"
}
```

`ca` is optional: the PEM file of CAs that `tls://` nodes' certificates are checked against.
`init` writes `cluster.json` and the node configs owner-only (`0600`, directory `0700`),
because they hold the token. Keep them that way.

## serve

```sh
leader0-node serve --config /etc/leader0/node.json
```

| Flag                     | What it does                                                                                                                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <path>`        | The node's config file. Required.                                                                                                                                                                                       |
| `--member-from-hostname` | The config lists every node in `peers`, this one included. The node takes its `id` and `domain` from the entry whose id is the ordinal at the end of `$HOSTNAME` (`leader0-2` is node 2). For a Kubernetes StatefulSet. |
| `--threads <n>`          | Worker threads. Implies `--runtime multi-thread`.                                                                                                                                                                       |
| `--runtime <r>`          | `current-thread` (default unless `--threads` is given) or `multi-thread` (all cores unless `--threads` says otherwise). `--threads` with `current-thread` is refused.                                                   |

The single-node binary's `serve` takes `--config` and `--threads` only.

### Stopping: SIGTERM drains

Once a node is serving, the first SIGTERM starts a drain. The node takes no new connections
or requests, answers the ones it already took, syncs its log, and exits 0. It exits when
drained or `drain_timeout_ms` after the signal, whichever comes first. A second SIGTERM exits
at once. A SIGTERM before the node is serving (during recovery) exits at once.

```text
SIGTERM: draining (a second SIGTERM exits at once) deadline=10s
drained: exiting
```

Exit code 70 means the node's storage faulted (an I/O error fences the log). Let your
supervisor restart it; the start recovers from the log.

## systemd

One unit per node. This is the unit leader0 ships for bare metal, cut to the lines that matter
(the full one also sandboxes the process: `ProtectSystem=strict` with only the data directory
writable, no capabilities, `@system-service` system calls):

```ini
# /etc/systemd/system/leader0-node.service
[Unit]
Description=leader0 node
After=network-online.target
Wants=network-online.target
# don't start on the root disk if the data volume isn't mounted
RequiresMountsFor=/var/lib/leader0
# a disk that keeps failing makes the node exit at each start: give up after 5 in 5 minutes
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
User=leader0
Group=leader0
ExecStart=/usr/local/bin/leader0-node serve --config /etc/leader0/node.json
Environment=RUST_LOG=info,openraft=warn NO_COLOR=1
Restart=always
RestartSec=2
# SIGTERM drains; give it longer than drain_timeout_ms (10 s by default)
KillSignal=SIGTERM
TimeoutStopSec=15
LimitNOFILE=1048576
# the node sizes its caches to this limit at startup
MemoryMax=4G
StateDirectory=leader0
StateDirectoryMode=0700
UMask=0077

[Install]
WantedBy=multi-user.target
```

Install the config owned by `leader0`, mode `0600`, since it holds the tokens. Logs go to stderr;
`RUST_LOG` sets the level (default `info`; the control plane's library is chatty at `info`, hence
`openraft=warn`).

## Kubernetes

Run the nodes as a StatefulSet with one config for all pods and `--member-from-hostname`. This
follows the manifest leader0 runs (3 nodes, 3 copies, node-local disks):

```yaml
apiVersion: v1
kind: Service
metadata:
  name: leader0
spec:
  clusterIP: None # headless: pods resolve as leader0-N.leader0
  publishNotReadyAddresses: true # peers must resolve before they're ready
  selector: { app.kubernetes.io/name: leader0 }
  ports:
    - { name: rpc, port: 7000 }
    - { name: metrics, port: 9464 }
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: leader0
spec:
  serviceName: leader0
  replicas: 3
  podManagementPolicy: Parallel # no leader to elect: start them together
  selector:
    matchLabels: { app.kubernetes.io/name: leader0 }
  template:
    metadata:
      labels: { app.kubernetes.io/name: leader0 }
    spec:
      affinity:
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - labelSelector:
                matchLabels: { app.kubernetes.io/name: leader0 }
              topologyKey: kubernetes.io/hostname
      securityContext: { runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532 }
      terminationGracePeriodSeconds: 30
      containers:
        - name: leader0
          image: ghcr.io/aperiodic-io/leader0:<version>
          args:
            [
              'serve',
              '--config',
              '/etc/leader0/cluster.json',
              '--member-from-hostname',
            ]
          ports:
            - { name: rpc, containerPort: 7000 }
            - { name: metrics, containerPort: 9464 }
          resources:
            requests: { cpu: '1', memory: 4000Mi }
            limits: { cpu: '1', memory: 4000Mi }
          readinessProbe:
            httpGet: { path: /health, port: metrics }
            periodSeconds: 5
          livenessProbe:
            httpGet: { path: /live, port: metrics }
            periodSeconds: 10
            failureThreshold: 3
          volumeMounts:
            - { name: config, mountPath: /etc/leader0, readOnly: true }
            - { name: tls, mountPath: /etc/leader0/tls, readOnly: true }
            - { name: data, mountPath: /var/lib/leader0 }
      volumes:
        - name: config
          secret: { secretName: leader0-config, defaultMode: 0440 }
        - name: tls
          secret: { secretName: leader0-tls, defaultMode: 0440 }
  volumeClaimTemplates:
    - metadata: { name: data }
      spec:
        accessModes: [ReadWriteOnce]
        resources: { requests: { storage: 150Gi } }
```

And the config, as the key `cluster.json` of the Secret `leader0-config`, since it holds the
tokens (generate each with `openssl rand -hex 32`; never put them in a ConfigMap or a manifest):

```json
{
  "id": 0,
  "domain": "",
  "data_dir": "/var/lib/leader0",
  "listen_tcp": "0.0.0.0:7000",
  "listen_metrics": "0.0.0.0:9464",
  "token": "<generated>",
  "peer_token": "<generated, another>",
  "tls": {
    "cert": "/etc/leader0/tls/tls.crt",
    "key": "/etc/leader0/tls/tls.key",
    "ca": "/etc/leader0/tls/ca.crt"
  },
  "peers": [
    {
      "id": 0,
      "domain": "leader0-0",
      "addr": "tls://leader0-0.leader0.<namespace>.svc.cluster.local:7000"
    },
    {
      "id": 1,
      "domain": "leader0-1",
      "addr": "tls://leader0-1.leader0.<namespace>.svc.cluster.local:7000"
    },
    {
      "id": 2,
      "domain": "leader0-2",
      "addr": "tls://leader0-2.leader0.<namespace>.svc.cluster.local:7000"
    }
  ],
  "target_copies": 3,
  "dedup_window_ms": 300000
}
```

Notes:

- `id` and `domain` must be present in the file, but `--member-from-hostname` replaces them
  with the `peers` entry whose id is the pod's ordinal.
- A pod's domain comes from its ordinal, not from where it's scheduled. Here each pod is its
  own domain and the anti-affinity puts each on its own host. To use zones, pin each ordinal to
  its zone and name the zone in its entry.
- `/live` answers 200 while the node recovers (a big log takes a minute or two); `/health`
  answers 503 until it serves, and again if its storage faults. A fenced node exits 70 and the
  kubelet restarts it.
- Give `terminationGracePeriodSeconds` more than `drain_timeout_ms`.
- `/metrics` isn't behind a token. Add a NetworkPolicy that lets only the nodes and your clients
  reach port 7000, and only your Prometheus reach 9464 (it needs a network plugin that enforces
  policies).

## Limits

- No sizing table or published benchmarks for specific hardware on this page; see
  [the benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks).
- Nothing checks that nodes agree on the node list, `target_copies` or `copies` until you use
  `place`.
- At most 32 nodes.

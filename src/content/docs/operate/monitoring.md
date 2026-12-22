---
title: Monitoring
description: Expose Prometheus metrics and health checks, know which metrics matter, and start from a set of alert rules.
sidebar:
  order: 5
---

Each node serves Prometheus metrics and health checks over plain HTTP on a port of its own.
This page shows how to turn it on, which metrics to watch, and alerts to start from.

Metrics about peers, repair and the control plane (`leader0_peer_up`,
`leader0_under_replicated_batches`) only matter on a cluster, which is in the [Enterprise edition](/editions).

## Turn it on

```json
{ "listen_metrics": "10.0.1.10:9464" }
```

Off by default (`null`). The port answers three paths:

| Path       | Answers                                                                                                                                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/metrics` | Prometheus text format once the node serves. `503` while it recovers.                                                                                                                                                         |
| `/health`  | `200 ok` while the node serves. `503` while it recovers (with how far it got, e.g. `recovering: index replay: 120 of 500 records`), once its storage is fenced (`storage fenced`), and on a node whose control plane stopped. |
| `/live`    | `200` while the process is alive, recovery included. `503` once storage is fenced.                                                                                                                                            |

```sh
curl -s http://10.0.1.10:9464/health
curl -s http://10.0.1.10:9464/metrics | grep '^leader0_peer_up'
```

```text
ok
leader0_peer_up{peer="1"} 1
leader0_peer_up{peer="2"} 1
```

Use `/live` for a liveness probe (don't kill a node that's recovering) and `/health` for
readiness and load balancer checks.

:::caution
The metrics port has no token and no TLS, and it names streams and reader groups. Bind it to
an address only your scraper can reach.
:::

## The metrics that matter

All are per node. Counters count since the node started. Labels shown are the ones you'll
filter on.

### Is it up and safe?

| Metric                                                                 | Meaning                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `leader0_fatal`                                                        | 1 once storage faulted. The node exits with code 70 for its supervisor to restart.                                                   |
| `leader0_peer_up{peer}`                                                | 1 while this node has a live connection to that peer.                                                                                |
| `leader0_under_replicated_batches`                                     | Batches this node accepted that a peer hasn't confirmed yet. Normally 0; grows while a peer is down and drains as repair catches up. |
| `leader0_logs_held_at_gap`                                             | Writer logs that have waited at a gap longer than `gap_held_ms` (5 min). Repair normally fills gaps well within that.                |
| `leader0_contested_batches`                                            | Batches under one identity with different bytes on different nodes. Should be 0. See [Guarantees](/reference/guarantees).            |
| `leader0_build_info{version,commit}`, `leader0_node_info{node,domain}` | What's running where.                                                                                                                |
| `leader0_placement_version`                                            | The node-list version this node goes by. Should match across nodes.                                                                  |

### Disk and the write gate

The write gate refuses new appends before the disk or memory runs out, with an answer the SDK
retries. Retention and deletes still run and free space.

| Metric                                                                                     | Meaning                                                               |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `leader0_write_gate_closed{resource="disk"\|"memory"}`                                     | 1 while that half of the gate refuses appends.                        |
| `leader0_write_gate_refused_total{resource}`                                               | Appends refused by the gate.                                          |
| `leader0_write_gate_unknown{resource}`                                                     | 1 when the node can't measure that resource (that half stays open).   |
| `leader0_data_dir_free_bytes`, `leader0_data_dir_capacity_bytes`, `leader0_data_dir_bytes` | The data directory's volume.                                          |
| `leader0_log_bytes`, `leader0_retention_bytes_limit`                                       | The log's size and its cap (no cap series without `retention_bytes`). |

### Latency and throughput

| Metric                                                                              | Meaning                                                                                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `leader0_append_seconds{outcome}`                                                   | Histogram of client appends, from request to ack, by outcome (`ok`, `duplicate`, `rejected`, `error`).              |
| `leader0_fsync_seconds`                                                             | Histogram of fsyncs. Your append latency floor with fsync-before-ack.                                               |
| `leader0_replicate_seconds{peer}`                                                   | Histogram of replication to each peer.                                                                              |
| `leader0_appended_events_total{stream}`, `leader0_appended_bytes_total{stream}`     | What clients appended through this node, by config key: a stream named in the config, a class, or `*` for the rest. |
| `leader0_replicated_events_total{stream}`, `leader0_replicated_bytes_total{stream}` | What peers replicated to it, by config key.                                                                         |
| `leader0_requests_total{kind,outcome}`                                              | Requests by kind (`append`, `read`, `subscribe`, ...) and outcome (`ok`, `error`, `forbidden`, `unauthenticated`).  |
| `leader0_connections{role="client"\|"peer"}`                                        | Open connections.                                                                                                   |
| `leader0_forwarded_total`                                                           | Requests passed on to a node that holds the stream.                                                                 |

### Consumers

| Metric                                                                | Meaning                                                                                                                                        |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `leader0_group_lag_events{group,stream}`                              | A reader group's lag, for streams named in the config or covered by no class.                                                                  |
| `leader0_group_commit_age_seconds{group,stream}`                      | Time since that group last committed.                                                                                                          |
| `leader0_class_lag_events{stream}`, `leader0_class_positions{stream}` | Lag and positions per [stream class](/operate/retention#stream-classes), one series per class. The lag counts the class's streams in RAM only. |

### Retention, dedup and deletes

| Metric                                            | Meaning                                                                                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leader0_retention_forced_total{stream}`          | Times the node cut a stream short of its own retention to stay under its cap.                                                                                          |
| `leader0_retention_copied_bytes_total`            | Bytes the segment cleaner copied forward.                                                                                                                              |
| `leader0_retention_trimmed_batches_total{stream}` | Batches a stream's own retention removed.                                                                                                                              |
| `leader0_dedup_dropped_total{stream}`             | Events dropped as duplicates, by config key.                                                                                                                           |
| `leader0_dedup_window_seconds`                    | How far back the dedup index actually reaches right now. Once the node has run longer than `dedup_window_ms`, a value below it means the id caps shortened the window. |
| `leader0_dedup_capped_ids_total{dropped}`         | Ids let go early because of the caps.                                                                                                                                  |
| `leader0_deleted_oldest_seconds{copy}`            | Age of the oldest delete whose bytes may still be on disk (`copy="disk"`) or in the object store (`copy="archive"`). 0: none.                                          |
| `leader0_delete_within_seconds`                   | The configured `delete_within_ms`, in seconds.                                                                                                                         |

### Streams in RAM

| Metric                                           | Meaning                                                                                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `leader0_streams_hot`, `leader0_streams_dormant` | Streams in RAM and streams resting on disk.                                                                             |
| `leader0_streams_crowded`                        | 1 when streams in RAM are over budget and none can leave. Appends to streams not in RAM get the answer the SDK retries. |
| `leader0_stream_loads_total`                     | Dormant streams woken.                                                                                                  |

Plus `process_resident_memory_bytes`, `process_cpu_seconds_total` and `process_open_fds`.

### The object store

| Metric                                        | Meaning                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `leader0_archive_lag_seconds{destination}`    | How long ago the oldest batch was logged that this node has yet to put in the store. 0: none. |
| `leader0_archive_failures_total{destination}` | Passes that failed. The node's log says why.                                                  |
| `leader0_archive_skipped_total{destination}`  | Batches the node dropped (its cap, a stream's retention) before the store held them.          |

The archive's other series, `leader0_archive_chunks_total`, `leader0_archive_bytes_total` and
the rest of `leader0_archive_*_total`, count what the node put, pruned and compacted. If you cap uploads
with `object_store.upload_bytes_per_sec`, `leader0_upload_waited_seconds_total` and
`leader0_upload_bytes_total` show what the cap held back and what went out, and
`leader0_upload_limit_lifted` is 1 while the cap is lifted because the disk write gate is closed.

### Repair

Every node follows each peer's log and fetches what it lacks
([Architecture](https://github.com/aperiodic-io/leader0/blob/main/docs/ARCHITECTURE.md)). These
show what that costs:

| Metric                                      | Meaning                                                                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leader0_repair_pass_seconds`               | Histogram of completed repair passes, failed ones included. A caught-up pass is cheap; a long one means this node has a backlog.                            |
| `leader0_peer_requests_total{kind}`         | This node's requests to peers: `Placement`, `Inventory` (one per page) and `FetchLog`. Failed ones count.                                                   |
| `leader0_inventory_frontiers_total`         | Log frontiers decoded from peers' inventory pages, repeats included.                                                                                        |
| `leader0_inventory_frontiers_dropped_total` | Of those, frontiers skipped because this node doesn't hold the stream.                                                                                      |
| `leader0_repair_resent_total`               | Batches a repair pass sent a peer again because the peer hadn't confirmed them. A pass sends at most about 64 MiB, so a large backlog takes several passes. |
| `leader0_repair_fetched_bytes_total{peer}`  | Bytes this node fetched from each peer to fill its own logs.                                                                                                |

### Export

With an [`export`](/operate/retention#export-to-parquet-delta-and-iceberg) section configured, a node
reports its passes: `leader0_export_rows_total`, `leader0_export_files_total`,
`leader0_export_commits_total`, `leader0_export_removed_files_total`,
`leader0_export_compactions_total` and `leader0_export_checkpoints_total` (Delta only) count
what it wrote.
`leader0_export_failures_total` counts passes that failed (the log says why), and
`leader0_export_lag_seconds` is how long the oldest event waiting to be exported has waited (0:
none). `leader0_export_skipped_total` counts sequences of a `tier: false` class that retention trimmed
before the export read them; alert when it rises. `leader0_export_late_copies_total` counts
keyed events skipped as a copy of an id already exported within the dedup window.

### Moving streams

`leader0_streams_leaving`, `leader0_streams_released_total` and `leader0_nodes_replaced_total`
are covered in [Add, remove and replace nodes](/operate/scaling).

## Alerts

These rules are a starting set. The thresholds are starting points, not an SLO: tune them to
your traffic.

Because `/metrics` answers 503 while a node recovers, "down" is judged from `/live`, not from the
scrape. Scrape every node twice, with the same `instance` label: `/metrics` as job `leader0`, and
`/live` through Prometheus's blackbox exporter as job `leader0-live`:

```yaml
scrape_configs:
  - job_name: leader0
    static_configs: [{ targets: [node0:9464, node1:9464, node2:9464] }]
  - job_name: leader0-live
    metrics_path: /probe
    params: { module: [http_2xx] }
    static_configs: [{ targets: [node0:9464, node1:9464, node2:9464] }]
    relabel_configs:
      - source_labels: [__address__]
        target_label: __param_target
        replacement: 'http://$1/live'
      - { source_labels: [__address__], target_label: instance }
      - { target_label: __address__, replacement: blackbox-exporter:9115 }
```

```yaml
groups:
  - name: leader0-nodes
    rules:
      # a fenced node exits 70 within a second, so restarts are what a scrape sees
      - alert: Leader0NodeFenced
        expr: leader0_fatal == 1
        labels: { severity: page }
      - alert: Leader0NodeRestarting
        expr: resets(leader0_retention_seconds_count[30m]) >= 3
        labels: { severity: page }
      - alert: Leader0NodeDown
        expr: probe_success{job="leader0-live"} == 0
        for: 2m
        labels: { severity: page }
      - alert: Leader0NodeRecovering
        expr: up{job="leader0"} == 0 and on (instance) probe_success{job="leader0-live"} == 1
        for: 30m
        labels: { severity: warn }
      - alert: Leader0LiveProbeAbsent
        expr: absent(probe_success{job="leader0-live"})
        for: 10m
        labels: { severity: page }
      - alert: Leader0PeerUnreachable
        expr: leader0_peer_up == 0
        for: 5m
        labels: { severity: page }

      - alert: Leader0DiskFilling
        expr: leader0_data_dir_free_bytes / leader0_data_dir_capacity_bytes < 0.10
        for: 10m
        labels: { severity: page }
      - alert: Leader0LogOverCap
        expr: leader0_log_bytes > 1.05 * leader0_retention_bytes_limit
        for: 15m
        labels: { severity: warn }
      # no retention_bytes, or one within 5% of the volume
      - alert: Leader0CapDoesNotFitVolume
        expr: >
          leader0_retention_bytes_limit > 0.95 * leader0_data_dir_capacity_bytes
          or (leader0_data_dir_capacity_bytes unless leader0_retention_bytes_limit)
        for: 15m
        labels: { severity: warn }
      - alert: Leader0RetentionForced
        expr: increase(leader0_retention_forced_total[1h]) > 0
        labels: { severity: page }
      # a pass every retention_interval_ms (10 s)
      - alert: Leader0RetentionStalled
        expr: increase(leader0_retention_seconds_count[10m]) == 0
        for: 10m
        labels: { severity: page }

      - alert: Leader0RepairBehind
        expr: leader0_under_replicated_batches > 0
        for: 15m
        labels: { severity: warn }
      - alert: Leader0HandOffStuck
        expr: leader0_streams_leaving > 0
        for: 6h
        labels: { severity: warn }
      - alert: Leader0SettleWaits
        expr: max by (instance, node) (leader0_settle_waits_for) > 0
        for: 1h
        labels: { severity: warn }
      - alert: Leader0PlacementDisagrees
        expr: max(leader0_placement_version) != min(leader0_placement_version)
        for: 15m
        labels: { severity: warn }

      - alert: Leader0AppendsUnknown
        expr: >
          sum by (instance) (rate(leader0_append_seconds_count{outcome="error"}[5m]))
          / sum by (instance) (rate(leader0_append_seconds_count[5m])) > 0.01
        for: 5m
        labels: { severity: page }
      - alert: Leader0AppendsSlow
        expr: >
          histogram_quantile(0.99,
            sum by (instance, le) (rate(leader0_append_seconds_bucket{outcome="ok"}[5m]))) > 1
        for: 10m
        labels: { severity: warn }
      # a disk on its way out is slow before it fails
      - alert: Leader0FsyncSlow
        expr: >
          histogram_quantile(0.99,
            sum by (instance, le) (rate(leader0_fsync_seconds_bucket[5m]))) > 0.25
        for: 10m
        labels: { severity: warn }

      # about 1.6 KB a stream against the default 256 MiB is 168,000 streams
      - alert: Leader0StreamsInRamOverBudget
        expr: leader0_streams_hot > 250000
        for: 10m
        labels: { severity: warn }
      - alert: Leader0DeleteOverdue
        expr: >
          leader0_deleted_oldest_seconds
            > ignoring(copy) group_left leader0_delete_within_seconds
        for: 10m
        labels: { severity: page }
      # only on nodes with an object_store
      - alert: Leader0ArchiveBehind
        expr: leader0_archive_lag_seconds > 300
        for: 5m
        labels: { severity: page }
      - alert: Leader0VersionsDiffer
        expr: count(count by (version, commit) (leader0_build_info)) > 1
        for: 2h
        labels: { severity: warn }
```

Also alert on `process_resident_memory_bytes` near your memory limit, and add consumer-lag
alerts on `leader0_group_lag_events` or `leader0_class_lag_events` with thresholds that fit each
reader.

For an end-to-end check, run one of your own that appends and reads back through an SDK.

## Other things worth watching

- **Startup log.** The node logs its memory plan (`memory plan: limit ... MiB; ...`) and warns
  when budgets add up to more than the cgroup limit, or when streams' own retention adds up to
  more than the node's cap can keep (half of it with the default `copy_ratio`).
- **`leader0-node status --cluster cluster.json`** (a cluster adds `--node N`) prints a node's counters and the
  frontiers of its first 4,096 writer logs as JSON (`logs_total` says how many it holds).
- **`leader0-node stored --cluster cluster.json`** prints streams and bytes per node.

## Limits

- No cluster-wide totals: every metric is one node's. Sum in Prometheus.
- A scrape visits every reader position the node holds, so it costs more with more positions
  (the series count stays bounded).
- A stream that no class covers and no config names keeps a series per reader group, and
  those positions don't expire. Give session-style streams a class (`"*"` covers everything).

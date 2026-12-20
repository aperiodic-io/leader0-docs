---
title: Node configuration
description: Every key in a leader0 node's JSON config file, with its type, default and what it does.
sidebar:
  order: 2
---

Each node reads one JSON file (`serve --config`). `leader0-node init` writes one with every key
at its default, which is the easiest starting point. Both binaries read the same file; the
single-node binary (`leader0-node-single`) refuses the keys that need a cluster, by name.

Required keys: `id`, `domain`, `data_dir`, `token`, `peers`. Everything else has a default.
Sizes are bytes, times milliseconds, unless the name says otherwise.

:::caution
Unknown top-level keys are ignored. A misspelled key starts a node without the setting you
meant. The exceptions: sections that were renamed, `archive` and `packs`, are refused by name
(see [Upgrades](/operate/upgrades)), and `tokens` entries, `object_store` and `export`
refuse unknown fields.
:::

Some defaults depend on the node's cgroup memory limit (a pod's, or systemd's `MemoryMax`).
They're marked "memory plan": a share of the limit, never more than the fixed default shown.

## Identity and network

| Key                        | Type        | Default  | What it does                                                                                                       |
| -------------------------- | ----------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `id`                       | integer     | required | This node's id, unique in the cluster, below 32. A node has at most 31 `peers`.                                    |
| `domain`                   | string      | required | Failure-domain label. A stream gets at most one copy per domain.                                                   |
| `data_dir`                 | path        | required | Where the log, indexes and stream summaries live.                                                                  |
| `listen_tcp`               | `"ip:port"` | none     | The port clients and peers connect to. An IP, not a hostname.                                                      |
| `listen_metrics`           | `"ip:port"` | none     | Plain-HTTP `/metrics`, `/health` and `/live`. No token: bind it privately.                                         |
| `peers`                    | list        | required | The other nodes, each `{"id", "domain", "addr"}` (below). `[]` for a single node.                                  |
| `token`                    | string      | required | The unscoped token: every request a client can make, on every stream. Peers use it too unless `peer_token` is set. |
| `peer_token`               | string      | none     | The token peers present. Required once `tokens` is non-empty.                                                      |
| `tokens`                   | list        | `[]`     | Scoped client tokens (below).                                                                                      |
| `tls`                      | object      | none     | Serve TLS on `listen_tcp` and dial peers with it (below).                                                          |
| `max_conns`                | integer     | `16384`  | Client connections served at once; past it, new ones are closed.                                                   |
| `rpc_timeout_ms`           | integer     | `1000`   | How long a request to a peer may take, plus the request's bytes at 4 MB/s.                                         |
| `write_timeout_ms`         | integer     | `300000` | A client that reads none of its answers this long, with its socket full, is dropped. Idle connections are kept.    |
| `drain_timeout_ms`         | integer     | `10000`  | How long a SIGTERM drain may take before the node exits anyway.                                                    |
| `require_encrypted_volume` | bool        | `false`  | Refuse to start unless `data_dir` is on dm-crypt (LUKS).                                                           |

### `peers` entries

| Key      | Type    | What it is                                                                          |
| -------- | ------- | ----------------------------------------------------------------------------------- |
| `id`     | integer | The peer's `id`.                                                                    |
| `domain` | string  | The peer's failure-domain label.                                                    |
| `addr`   | string  | `tcp://host:port`, or `tls://host:port` when `tls` is set. Hostnames are fine here. |

### `tokens` entries

| Key                  | Type            | Default  | What it does                                                                                                                                           |
| -------------------- | --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `token`              | string          | required | The secret.                                                                                                                                            |
| `prefixes`           | list of strings | required | Streams it reaches. End each with `/` or `.`.                                                                                                          |
| `read`               | bool            | `true`   | May read.                                                                                                                                              |
| `write`              | bool            | `true`   | May append and delete.                                                                                                                                 |
| `append_bytes_per_s` | integer         | none     | Append rate through this node, with one second of burst. Each node counts on its own: a client that appends through three nodes gets three times this. |

Unknown fields in a token entry are refused. See [TLS and tokens](/operate/security).

### `tls`

| Key    | Type | Default  | What it is                                                                                 |
| ------ | ---- | -------- | ------------------------------------------------------------------------------------------ |
| `cert` | path | required | The node's certificate chain, PEM. Reloaded when the file changes.                         |
| `key`  | path | required | Its private key, PEM. Reloaded when the file changes.                                      |
| `ca`   | path | none     | CAs that peers' certificates are checked against. Needed with peers. Read once at startup. |

## Durability and the write path

| Key                          | Type    | Default                                             | What it does                                                                                                                                                                               |
| ---------------------------- | ------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `target_copies`              | integer | 3, or the node count if fewer                       | How many nodes hold each stream. Same on every node.                                                                                                                                       |
| `flush_delay_ms`             | integer | `0`                                                 | `0`: fsync before every ack. Above 0: write caching, the fsync follows within this many ms and durability rests on the other copies. Cluster only. See [Durability](/concepts/durability). |
| `flush_bytes`                | integer | 8 MiB                                               | With write caching, also fsync once this many bytes are unsynced.                                                                                                                          |
| `commit_delay_us`            | integer | `4000`                                              | Once a group commit held `commit_siblings` batches, the next waits up to this long (and no longer than the last fsync took) for more batches to share its fsync. `0`: no wait.             |
| `commit_siblings`            | integer | `4`                                                 | See `commit_delay_us`.                                                                                                                                                                     |
| `replicate_frames_in_flight` | integer | `4`                                                 | Replication frames a node sends a peer before waiting for an answer.                                                                                                                       |
| `segment_size`               | integer | 1 GiB                                               | Size of each log segment file. Smaller means less RAM for the active segment and shorter pauses at each roll.                                                                              |
| `fallocate_spares`           | bool    | unset                                               | How spare segments are reserved: `true` fallocate, `false` zero-fill. Unset: fallocate with write caching, zeros without.                                                                  |
| `disk_reserve_bytes`         | integer | two segments                                        | The write gate refuses appends while the volume has less than this free. `0`: no gate, and a full disk stops the node.                                                                     |
| `memory_reserve_bytes`       | integer | memory plan: a tenth of the limit; none without one | The write gate refuses appends while available memory is below this. `0`: off.                                                                                                             |
| `inflight_bytes`             | integer | memory plan: 256 MiB                                | Request bytes held while being served, for clients (as much again for peers, and again for copies sent after an ack). Past it, a connection isn't read until there's room.                 |
| `tail_cache_bytes`           | integer | memory plan: 64 MiB                                 | Recent batches kept in memory for subscribers.                                                                                                                                             |

## Retention

| Key                     | Type    | Default              | What it does                                                                                                                                                                                                  |
| ----------------------- | ------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retention_bytes`       | integer | none                 | Cap on the node's log; the oldest sealed segments go first.                                                                                                                                                   |
| `retention_ms`          | integer | none                 | Drop sealed segments whose newest batch is older than this. A ceiling for every stream. Refused with `object_store` and a `tier` class.                                                                       |
| `retention_interval_ms` | integer | `10000`              | How often retention runs.                                                                                                                                                                                     |
| `copy_ratio`            | number  | `1`                  | Bound on what the node copies forward to keep streams' own retention: at most this many bytes per byte taken in. Past it, streams are cut (`leader0_retention_forced_total`). `0` or more; `1e300`: no bound. |
| `delete_within_ms`      | integer | `604800000` (7 days) | A deleted stream's bytes leave the disk within this long.                                                                                                                                                     |
| `dormant_after_ms`      | integer | `600000`             | A stream unused this long leaves RAM and rests on disk.                                                                                                                                                       |
| `hot_streams_bytes`     | integer | 256 MiB              | RAM budget for streams' metadata; past it, the least recently used leave early.                                                                                                                               |
| `summary_cache_bytes`   | integer | 64 MiB               | Page cache of `<data_dir>/streams.redb`.                                                                                                                                                                      |
| `streams`               | object  | `{}`                 | Per-stream and per-class settings, keyed by stream name or `prefix*` (below).                                                                                                                                 |

### `streams` entries

A key is a stream's exact name, or a class: a prefix ending in `*`. The exact name wins, then
the longest matching class. See [Retention and stream classes](/operate/retention).

| Key                   | Type    | Default         | What it does                                                                                                                                                            |
| --------------------- | ------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retention_bytes`     | integer | none            | Keep at most this many bytes of the stream.                                                                                                                             |
| `retention_ms`        | integer | none            | Drop the stream's batches older than this.                                                                                                                              |
| `compacted`           | bool    | `false`         | Keep the newest event of every key. Not allowed on a class. See [Compacted streams](/concepts/compacted).                                                               |
| `copies`              | integer | `target_copies` | Nodes that hold the stream, at least 1. Same on every node.                                                                                                             |
| `tier`                | bool    | `false`         | Keep the streams in the object store past `retention_ms`, and read them from there. Needs `retention_ms` and `object_store`; not with `retention_bytes` or `compacted`. |
| `remote_retention_ms` | integer | none (for good) | How long the object store keeps a `tier` stream's batches, by when each was accepted. Needs `tier`.                                                                     |
| `export`              | bool    | `false`         | Write the streams to the node's Parquet export (below). Needs `export` on the node.                                                                                     |

## Dedup

| Key                       | Type    | Default                 | What it does                                                                                                                           |
| ------------------------- | ------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `dedup_window_ms`         | integer | none (**off**)          | Drop an event whose dedup id this node saw within this window. 300000 (5 minutes) suits raw market data. See [Dedup](/concepts/dedup). |
| `dedup_max_entries`       | integer | `8000000`               | Most dedup ids per stream (about 28 bytes each); past it the stream's window shortens.                                                 |
| `dedup_max_total_entries` | integer | memory plan: 32,000,000 | Most dedup ids across all streams; past it every stream's window shortens.                                                             |

## Reading

| Key                         | Type    | Default  | What it does                                                                                                                           |
| --------------------------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `feed_wake_batch_ms`        | integer | `0`      | A feed of several streams waits this long after waking, so one pass reads everything that woke meanwhile. Fewer wakeups, more latency. |
| `gap_held_ms`               | integer | `300000` | A writer log stuck at a gap this long is counted in `leader0_logs_held_at_gap`.                                                        |
| `max_held_batches_per_feed` | integer | `65536`  | Batches a live feed holds behind gaps; past it the feed ends with an error and the client reopens it.                                  |

## Repair and recovery

| Key                    | Type    | Default | What it does                                                                              |
| ---------------------- | ------- | ------- | ----------------------------------------------------------------------------------------- |
| `repair_interval_ms`   | integer | `1000`  | How often a node runs a repair pass against its peers.                                    |
| `recovery_progress_ms` | integer | `5000`  | How often a starting node logs its recovery progress. `0`: only at the end of each phase. |

## Control plane

Cluster only: `leader0-node-single` refuses `control: true`.

| Key                    | Type          | Default        | What it does                                                                                                                                        |
| ---------------------- | ------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control`              | bool          | `false`        | Run the control plane (Raft) among the nodes. All nodes or none.                                                                                    |
| `replace_after_ms`     | integer       | none           | Replace a node unreachable this long. Needs `control`. At least 3 × (`repair_interval_ms` + `rpc_timeout_ms`). See [scaling](/operate/scaling).     |
| `control_heartbeat_ms` | integer       | `250`          | How often the control plane's leader tells the others it leads.                                                                                     |
| `control_election_ms`  | `[low, high]` | `[1000, 2000]` | Election timeout range, `low` below `high` and both above the heartbeat. `low` must be above how long an fsync of the control log takes under load. |

## Limits

| Key                          | Type    | Default   | What it does                                                                                                 |
| ---------------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------ |
| `max_writer_logs_per_stream` | integer | `1000000` | Most writer logs a client's appends may open in one stream on this node; past it new ones are refused.       |
| `compacted_stream_bytes_max` | integer | 64 MiB    | Most bytes of keys and newest values in one compacted stream; a put that would grow it past this is refused. |

## Object store

`object_store` is the off-site archive of every stream, and the cold tier of `tier` streams. See
[Tiered streams and the object store](/operate/retention#tiered-streams-and-the-object-store).
None by default: nothing is put.

| Key                    | Type    | Default  | What it does                                                                                                            |
| ---------------------- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `url`                  | string  | required | `s3://bucket/prefix`, or `file:///dir` for a mounted filesystem. The same on every node.                                |
| `options`              | object  | `{}`     | The store's options by name, over the `AWS_*` environment variables. Keep credentials in the environment.               |
| `timeout_ms`           | integer | `10000`  | How long one call to the store may take, its retries included.                                                          |
| `interval_ms`          | integer | `5000`   | How often a node puts what's new.                                                                                       |
| `upload_bytes_per_sec` | integer | none     | Caps the node's background uploads, after a burst of `upload_burst_bytes`. Lifted while the disk gate is closed.        |
| `upload_burst_bytes`   | integer | 16 MiB   | What the upload cap saves up while idle and puts at once.                                                               |
| `split_stream_bytes`   | integer | 2 MiB    | A stream that puts at least this much in one pass gets a pack of its own. `0`: never.                                   |
| `pack_live_percent`    | integer | `50`     | A pack whose live chunks are less than this percent of it is rewritten with them alone.                                 |
| `compact_grace_ms`     | integer | `60000`  | A pack that was rewritten is removed this long later, so a read under way still finds it.                               |
| `takeover_ms`          | integer | 30 s     | A node whose heartbeat in the store is older than this is taken for gone; the next node puts its streams. Cluster only. |

## Other keys

| Key      | What it's for                                                                                                                                                                     |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export` | A Delta Lake or Iceberg table of the streams whose class says `export: true`. See [Export to Parquet, Delta and Iceberg](/operate/retention#export-to-parquet-delta-and-iceberg). |

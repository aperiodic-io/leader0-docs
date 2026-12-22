---
title: Retention and stream classes
description: Cap each node's log, give streams and classes their own retention, delete and list streams, let idle streams leave RAM, tier to an object store and export to a Delta Lake or Iceberg table of Parquet files.
sidebar:
  order: 2
---

leader0 keeps data at two levels: a cap on each node's whole log, and optional retention per
stream or per class of streams (a Kafka topic's `retention.bytes` / `retention.ms`). This page
shows how to set both, how to delete and list streams, what happens to streams nobody is using,
how to keep history in an object store past what the nodes' disks hold, and how to export
streams as a Delta Lake or Iceberg table of Parquet files.

## The node's cap

Every node keeps all its streams in one log of segment files. Two keys cap it:

| Key                     | Default | What it does                                                              |
| ----------------------- | ------- | ------------------------------------------------------------------------- |
| `retention_bytes`       | none    | Keep at most this many bytes of log. The oldest sealed segments go first. |
| `retention_ms`          | none    | Drop sealed segments whose newest batch is older than this.               |
| `retention_interval_ms` | `10000` | How often the retention pass runs.                                        |

With neither set, the log grows until the disk's write gate stops new appends (see
[Monitoring](/operate/monitoring)). `init --retention-mb <n>` writes `retention_bytes`
into every config it creates.

```json
{
  "retention_bytes": 800000000000,
  "retention_ms": 2592000000
}
```

`retention_ms` on the node is a ceiling: nothing older than it is kept, whatever a stream's
own retention says.

## Per-stream retention

Without per-stream settings, a quiet stream loses its history at the same horizon as the
busiest one: the cap divided by total ingest. To keep a low-volume stream longer, give it its
own entry under `streams`:

```json
{
  "retention_bytes": 800000000000,
  "streams": {
    "nasdaq/trades.aapl": { "retention_ms": 2592000000 },
    "nasdaq/book.aapl": { "retention_bytes": 20000000000 },
    "refdata/instruments": { "compacted": true }
  }
}
```

| Key               | What it does                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `retention_bytes` | Keep at most this many bytes of the stream, oldest batches first.                                                 |
| `retention_ms`    | Drop the stream's batches older than this.                                                                        |
| `compacted`       | Keep the newest event of every key, through retention and restarts. See [Compacted streams](/concepts/compacted). |
| `copies`          | How many nodes hold the stream, instead of `target_copies`. Must be the same on every node.                       |

### How it works: the segment cleaner

Before the node's cap drops a segment, the node copies forward whatever streams with their
own retention still need from it, then drops the segment. The copies are the same batches
(same identity, bytes and append time), so cursors, repair and dedup don't notice.

That copying costs disk writes. Two rules of thumb:

- **Size the node's cap at twice what your streams retain, or more.** A stream that retains
  most of the cap makes the node rewrite its log over and over. The node warns at startup
  when streams with a byte cap of their own add up to more of `retention_bytes` than
  `copy_ratio` lets fit (half, by default).
- **`copy_ratio` bounds the copies** (default 1: over any stretch, the node copies at most as
  many bytes as it takes in). Past the bound the node cuts the stream retaining the most,
  oldest batches first, and counts it in `leader0_retention_forced_total{stream=...}`. With
  `copy_ratio` 1, streams fit while they retain no more than half the cap; at 0.5, a third.
  `1e300` removes the bound and keeps every stream's retention, whatever the copies cost.

Watch `leader0_retention_copied_bytes_total` and `leader0_retention_forced_total`. If the
latter rises, your streams want more than the cap allows.

## Stream classes

You can't name a stream per session or per symbol in a config file. A `streams` key ending in
`*` is a **class**: it applies to every stream whose name starts with what comes before the
`*`.

```json
{
  "streams": {
    "nasdaq/*": { "retention_ms": 604800000 },
    "nasdaq/book.*": { "retention_ms": 86400000 },
    "nasdaq/trades.aapl": { "retention_ms": 2592000000 },
    "*": { "retention_ms": 259200000 }
  }
}
```

How a stream finds its settings:

1. An entry with the stream's exact name wins.
2. Otherwise, the class with the longest matching prefix. `nasdaq/book.msft` gets one day,
   `nasdaq/trades.msft` a week, `cme/trades` three days.
3. Otherwise, the stream keeps whatever the node's cap leaves.

The prefix is plain text: `book.*` matches `book.aapl`. `*` alone matches every stream.
The node's own internal streams (names starting with `__`) are never in a class.

A class can't be `compacted`; the node refuses to start (`stream class "a.*" cannot be
compacted: name each compacted stream`). Name each compacted stream on its own.

Nothing walks a class's streams on a timer, since a class can have millions of mostly idle
ones. Each retention pass trims the streams in RAM, and every read trims its stream first, so
nothing past a stream's age limit is ever served, even for a stream that's been idle on disk.
`leader0_retention_forced_total` counts a class's cuts under the class's key, one series
however many streams it covers.

## Deleting a stream

Delete a stream with an SDK: the Rust SDK's `Client::delete(stream)`, Go's `Client.Delete`,
`delete` in Python and TypeScript, `l0_delete` in C and `delete_stream` in C++. It needs a token
that may write the stream. There's no CLI command for it.

A delete removes every writer log of the stream, on every node, for good. Under the hood it's
an epoch floor: every writer log of the stream with an epoch below the floor is gone, even on a
node that was down at the time. `delete` returns the floor (0 means there was nothing to
delete). A producer started after the delete writes a new stream with the same name; one
started before is refused.

A delete is sent to one node only, never retried, because a second delete could also remove a
writer that started in between. If that node doesn't answer, the outcome is unknown; call
`deleted_below(stream)` and check whether the floor rose.

The data stops being served at once. The bytes leave each node's disk within
`delete_within_ms` (default 7 days): once half of it has passed, the cleaner rewrites the
segments that still hold deleted bytes. With an [object store](#tiered-streams-and-the-object-store),
the store's copies go too, within the same bound. A delete of a tiered stream is refused while
the store can't be reached, so nothing the store holds comes back.

| Metric                                 | What it says                                                                                                                            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `leader0_deleted_oldest_seconds{copy}` | Age of the oldest delete whose bytes are still in a copy this node keeps: `copy="disk"`, or `"archive"` for the object store (0: none). |
| `leader0_delete_within_seconds`        | The configured bound. Alert before the first catches up with the second.                                                                |
| `leader0_stream_deletes_total`         | Deletes this node accepted that deleted something.                                                                                      |

### Delete limits

- A node that's been away longer than its peers keep the delete's record won't learn of it
  from repair, and keeps serving what it has. Replace such a node with an empty one.
- Reader groups' positions on the deleted stream stay until they expire.
- A batch acknowledged on one node only (`copies` 1), by a writer no other node has seen, on
  a node that's down during the delete, isn't covered.

## Listing streams

`leader0-node streams --cluster cluster.json --prefix nasdaq/` prints the names of the streams under a prefix that
hold something, one per line, in order. The SDKs list them too (Rust `Client::streams(prefix)`,
and `streams_page` to page through them). Any node answers for the whole cluster: it asks every peer
and merges their answers. With more nodes silent than a stream's copies allow for, it's an
error rather than a short list.

```sh
leader0-node streams --cluster cluster.json --prefix nasdaq/
```

```text
nasdaq/book.aapl
nasdaq/trades.aapl
```

A stream is listed while it holds a batch: not once deleted, and not once retention took every
batch. Listing loads no stream into RAM. It's names only (no sizes; `leader0-node stored` gives
streams and bytes per node), and not a snapshot. A scoped token lists only
under its own prefixes, and only if it may read.

## Dormant streams

A stream nobody has appended to, read or subscribed to for `dormant_after_ms` (default 10
minutes) leaves RAM once all its batches are in sealed segments. It becomes a summary in
`<data_dir>/streams.redb` and comes back on its next use, in about half a microsecond from
the page cache. RAM per stream drops from about 1.6 KB to about 37 bytes.

| Key                   | Default  | What it does                                                             |
| --------------------- | -------- | ------------------------------------------------------------------------ |
| `dormant_after_ms`    | `600000` | Idle time before a stream leaves RAM. Keep it above `dedup_window_ms`.   |
| `hot_streams_bytes`   | 256 MiB  | Budget for streams in RAM. Past it, the least recently used leave early. |
| `summary_cache_bytes` | 64 MiB   | Page cache of the summaries database.                                    |

Between retention passes the node checks the budget every 100 ms, so it holds while streams
are written or read faster than a pass comes round. A stream with a batch in the active segment
can't leave RAM, so a node over budget seals its active segment early and lets those streams
go. It stops sealing early once its log holds 1,000 segments; then, while it's over budget,
`leader0_streams_crowded` reads 1 and appends to streams that aren't in RAM get the answer the
SDK retries. Size `segment_size` so that `retention_bytes` is well under 1,000 segments.

Watch `leader0_streams_hot`, `leader0_streams_dormant` and `leader0_stream_loads_total`. A
market-data deployment whose streams are written every 100 ms never has a dormant stream;
this matters when you have many thousands of streams that write now and then. What else a
node's memory goes to, and how to bound it, is under
[memory](/operate/cluster#memory-bounds).

## Tiered streams and the object store

Give the nodes an object store, and every stream's batches go there as the nodes take them, a
pack of many streams per pass. That's the off-site archive that
[`leader0-node restore`](/operate/backups#the-off-site-archive) (Enterprise) rebuilds an empty cluster
from. Mark a class `tier: true`, and its streams also stay readable from the store after they
leave the nodes' disks.

```json
{
  "object_store": { "url": "s3://md-archive/leader0" },
  "streams": {
    "nasdaq/*": {
      "retention_ms": 86400000,
      "tier": true,
      "remote_retention_ms": 31536000000
    }
  }
}
```

Here the nodes keep a day of `nasdaq/*` on disk and the store keeps a year. A read from
further back than a node holds is served from the store, by any node, byte for byte.

| Key                                 | Default | What it does                                                                                                     |
| ----------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `object_store.url`                  | none    | `s3://bucket/prefix`, or `file:///dir` for a mounted filesystem. The same store on every node.                   |
| `object_store.options`              | `{}`    | The store's options (region, endpoint, ...). Credentials go in the environment (`AWS_*`) or a file.              |
| `object_store.interval_ms`          | `5000`  | How often a node puts what's new. With the upload time, how far behind the archive can be.                       |
| `object_store.timeout_ms`           | `10000` | How long one call to the store may take, retries included.                                                       |
| `object_store.upload_bytes_per_sec` | none    | Caps the node's background uploads, so a backlog doesn't take the disk and network from ingest.                  |
| `object_store.takeover_ms`          | 30 s    | One of each stream's nodes puts it. A node silent this long is taken for gone and the next one does. Enterprise. |
| `streams.*.tier`                    | `false` | Keep the class's streams in the store past `retention_ms`, and read them back from there.                        |
| `streams.*.remote_retention_ms`     | none    | How long the store keeps a tiered class's batches. None: for good. Needs `tier`.                                 |

The rules, which the node checks at startup:

- A `tier` class needs `retention_ms` and `object_store`, and can't have `retention_bytes` or
  be `compacted`.
- With a `tier` class, the node itself can't have a `retention_ms`: the age limit would drop
  segments the store doesn't hold yet. Its `retention_bytes` never cuts what the store doesn't
  hold yet: the log stays over its cap until the store catches up.
- A node trims a tiered stream only once the store holds it. If the store is away, the stream
  stays on disk, so size the disk for an outage.

`leader0_archive_lag_seconds{destination}` says how far behind the store is; alert when it
grows. Appends never wait for the store.

Tiered streams and the archive work on one node or a cluster. The archive's takeover, and
rebuilding from it, are in the [Enterprise edition](/editions): the open-source node refuses `takeover_ms`.

## Export to Parquet, Delta and Iceberg

A node can write chosen streams to an object store as Parquet files in a Delta Lake table (the
default) or an Apache Iceberg table, which DuckDB, Spark, Trino and DataFusion read with no
leader0 decoder. It's separate from the archive above: the archive is a copy leader0 restores
from, and the export is a table for analysis. Name the table's location in `export`, and mark the
classes to export:

```json
{
  "export": { "url": "s3://md-lake/leader0" },
  "streams": {
    "nasdaq/*": { "retention_ms": 86400000, "export": true }
  }
}
```

A Delta table is at `url`: `_delta_log/` and Parquet files under `topic=<stream>/dt=<YYYY-MM-DD>/`
(and `hr=<HH>/` with `hour`). For an Iceberg table, set `export.format` to `"iceberg"`: the layout,
what it guarantees and how to read it are on [Export as an Iceberg table](/operate/iceberg-export).
Each row, in either format, is one event: `stream`, `writer`, `epoch`, `seq`,
`event_time_us`, `accept_ms`, `key` (the dedup key) and `payload`, both as binary. The export
reads only what's durable on the node, skips an id it already exported within the dedup window,
removes a deleted stream's rows, and merges small files. With `remote_retention_ms` on the class,
a file goes once its newest row is that old.

| Key                            | Default    | What it does                                                                                           |
| ------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------ |
| `export.url`                   | none       | `s3://bucket/prefix`, or `file:///dir`: the table's root.                                              |
| `export.format`                | `"delta"`  | `"delta"` or `"iceberg"`. Fixed for a table: a node refuses a root that holds the other format.        |
| `export.options`               | `{}`       | The store's options. Credentials go in the environment (`AWS_*`).                                      |
| `export.interval_ms`           | `5000`     | How often a pass runs.                                                                                 |
| `export.timeout_ms`            | `10000`    | How long one call to the store may take, retries included.                                             |
| `export.target_file_bytes`     | 128 MiB    | A file is written once it holds this many bytes of events...                                           |
| `export.max_delay_ms`          | `300000`   | ... or once its oldest event has waited this long.                                                     |
| `export.hour`                  | `false`    | Partition by hour too. Fixed for a table: a node refuses a table made the other way.                   |
| `export.dedup_window_ms`       | the node's | The window within which a repeated id is skipped, by accept time. Neither set: nothing is skipped.     |
| `export.compact_files`         | `10`       | Merge a partition's small files once it has this many (0: never).                                      |
| `export.compact_grace_ms`      | `60000`    | A removed file leaves the store this long after, so a reader of the version before still finds it.     |
| `export.checkpoint_interval`   | `10`       | A Delta checkpoint every this many commits (0: none). Delta only.                                      |
| `export.key`, `export.columns` | none       | Partition by a value of each event, and promote values to typed columns. Fixed for a table. See below. |
| `export.max_open_partitions`   | `1024`     | Key partitions one commit may open; further values go to `_other`.                                     |
| `streams.*.export`             | `false`    | Export this class's streams. Needs `export`.                                                           |

`key` partitions a topic's files by a value taken from each event: `{ "name": "symbol", "from":
{ "json": "/s" } }` takes the JSON pointer `/s` of a JSON payload, `"from": "dedup_key"` takes the
dedup key, and `"hash": 16` uses one of 16 buckets instead of the value. `columns` are typed
(`string`, `long`, `double` or `map`) values after the envelope, taken the same way: `{ "name":
"price", "from": { "json": "/p" }, "type": "double" }`. A name is `a-z`, digits and `_`, not
starting with a digit, and not one of the envelope's or the partitions' (`topic`, `dt`, `hr`).

On a cluster (Enterprise), `export` needs an `object_store`: each stream's archiver exports it, and another
node takes over if that node dies, so each event is exported once. Unknown keys under `export`
are refused (unlike the node's own).

The node reads back its own table when it starts. For a Delta table it accepts one that Delta
Kernel or delta-rs wrote or compacted: checkpoint rows in any order, and a commit with `commitInfo` and no
trailing newline. It refuses, by name, what it can't apply:

- UUID checkpoints and multi-part checkpoints it would need to read the table;
- `delta.appendOnly` (the node removes files for deletes, retention and merges), table features,
  deletion vectors and other protocols than (1, 2);
- Delta actions and fields it doesn't know, and a key given twice in one commit line.

Paths of added files use Hadoop's URI encoding. Watch the table's
[metrics](/operate/monitoring#export): `leader0_export_failures_total` and
`leader0_export_lag_seconds`.

## Limits

- A delete and a retention trim are logical first. The bytes go when their segments are
  dropped or rewritten.
- No per-class quota: nothing limits what a class holds in total except the node's cap.
- Each node cuts by its own copy budget, so under pressure two copies of a stream can keep
  different amounts of history. Repair doesn't bring cut batches back.
- The deep version is in
  [ARCHITECTURE.md](https://github.com/aperiodic-io/leader0/blob/main/docs/ARCHITECTURE.md).

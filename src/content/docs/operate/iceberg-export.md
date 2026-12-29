---
title: Export as an Iceberg table
description: Write chosen streams to an object store as an Apache Iceberg v2 table, how a node finds the table again, what it guarantees and doesn't, and how to read it from DuckDB, Spark, Trino and DataFusion.
---

:::caution
Not in 0.9.0: the release exports Delta Lake only and refuses `export.format`.
:::

A node can write its [export](/operate/retention#export-to-parquet-and-delta) as an
[Apache Iceberg](https://iceberg.apache.org) v2 table instead of a Delta Lake table. The rows
are the same as Delta's and the same keys choose them; what changes is the metadata that engines
read.
Pick Iceberg when the engines or catalog tools you use want Iceberg. Delta stays the default:
it has the longer history.

## Turn it on

Add `format` to the node's `export` section, and mark the classes to export as for Delta:

```json
{
  "export": {
    "url": "s3://md-lake/leader0",
    "format": "iceberg"
  },
  "streams": {
    "nasdaq/*": { "retention_ms": 86400000, "export": true }
  }
}
```

| Key             | Default   | What it does                                                                                                                                                                     |
| --------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export.format` | `"delta"` | `"delta"` or `"iceberg"`. `"parquet"`, which an earlier design offered, and any other value are refused when the config loads, naming the two that work. Fixed for a table root. |

Every other `export` key, and `streams.*.export`, does what it does for Delta: how often a pass
runs, file sizes, the dedup window, `hour`, `key` and `columns`, `compact_files`,
`compact_grace_ms`, and `remote_retention_ms` on the class. Read them in
[Export to Parquet and Delta](/operate/retention#export-to-parquet-and-delta).
Three differences:

- `checkpoint_interval` has no effect: an Iceberg table has no log to checkpoint.
- `columns` take `string`, `long` and `double`. A `map` or `list` column makes the node refuse to start.
- `kind` must be left at its default. A named kind makes the node refuse to start.

A table's format is fixed. A node whose `export.url` already holds the other format's table
(Delta's `_delta_log/`, or Iceberg's `metadata/v<N>.metadata.json`) refuses to export, because a
second table beside the first would write every event again. To change format, point `url` at a
new prefix and export from the start; the old table stays where it is.

On a cluster, as for Delta, `export` needs an `object_store`, and the node that archives a stream
exports it. Another node takes over if that one dies, and each event is exported once.

## What is written

Under the table's `url`:

```text
metadata/v0.metadata.json            the empty table, written first
metadata/v1.metadata.json, ...       one version for each commit
metadata/snap-<snapshot>-0-<id>.avro a manifest list, one for each snapshot
metadata/<snapshot>-m<id>.avro       manifests
metadata/version-hint.text           the newest version's number, for readers
data/<id>-<epoch>-<accept_ms>-<rows>.parquet
```

Data files all sit directly under `data/`. Unlike Delta's, they are not in `topic=.../dt=.../`
directories: the partition of each file is in the manifest, and the partition columns are in the
file too. A reader prunes by partition through the metadata, not by listing directories.

The table is Iceberg format version 2, Parquet data files and Avro manifests. Its schema, with
the field ids the Parquet files carry:

| Field ids   | Columns                                                                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 to 8      | `stream` and `writer` (string), `epoch`, `seq`, `event_time_us` and `accept_ms` (long), `key` (the dedup key) and `payload` (both binary). Each row is one event, none null. |
| next        | The `export.columns`, in the order of the config, each optional: null where an event has no value.                                                                           |
| after those | The partition columns, all strings: `topic` (the stream's name), the `export.key`'s name if there is one, `dt`, and `hr` with `hour`.                                        |

The table is partitioned by those columns with the `identity` transform. `dt` is the UTC day of
the event's time (`YYYY-MM-DD`), or of the time the cluster accepted it if the event has none,
and `hr` is the hour, `00` to `23`. A key value that starts with `_` is stored with one more `_`
(`_x` is `__x`), so `WHERE symbol = '_x'` finds nothing; `_other` is the overflow partition of
`max_open_partitions`. An event with no key value is null in the key column.

The schema and the partitions are fixed for a table. A node started with a config that gives
another schema (other `columns`, another `key`, `hour` changed) refuses the table.

Each snapshot's summary carries the usual counts (`added-records`, `total-data-files`, ...) and
two entries of the node's own:

- `leader0.watermarks`: for each log (stream, writer and epoch), how far the export has written.
  Every snapshot repeats the whole map.
- `leader0.removed`: files that left the table and are not yet deleted from the store.

A snapshot's `operation` is `append` when a commit adds files only, `delete` when it removes
files only, `replace` for a compaction that dropped no row, and `overwrite` for any other commit
that both adds and removes files. The metadata keeps the newest 100 snapshots.

## How a node finds the current table

A node, and a node that takes the export over, **lists `metadata/`**. It collects every
`v<N>.metadata.json`, requires that they are numbered from 0 with no gap, and reads the newest.
From that version's current snapshot it reads `leader0.watermarks`, the manifest list, and the
manifests, and it checks what it read: a manifest is read at the length its list records, with
the file count it records, and the snapshot's `total-data-files` must equal the files found. A
file cut short is refused with an error, not read as a table with fewer files.

It does not follow `version-hint.text`. The hint is for readers: a node raises it after each
commit, and puts it at the newest version whenever it loads the table, so a crash between a
version and its hint is mended at the next start. On a store whose writes can be made
conditional, the hint is only ever raised. On one that cannot, two writers racing can lower it,
and a reader that follows it then sees an older, whole snapshot until the next commit. A lagging
hint costs a reader staleness. It cannot make the node lose or repeat a row.

## What it guarantees

- **Each event once.** A commit adds its files and moves the watermarks of the logs it read in
  one snapshot, in one new metadata version. The version is created only if it does not exist: a
  refused create means another writer committed first, and the node reloads and goes on only if
  every log it read still has the watermark it read, else it reads again from the table. A node
  killed at any point leaves files no snapshot names, never a lost or repeated row. A commit
  whose answer was lost is seen when the table is loaded again, with its watermark.
- **Dedup, deletes, retention and compaction**, as for Delta: an id seen within the dedup window
  is exported once; a deleted stream's files leave the table; with `remote_retention_ms` on the
  class, a file goes once its newest row is that old; small files of a partition are merged,
  smallest first. A compaction moves no watermark.
- **An engine's snapshot expiry loses nothing.** The node reads the current snapshot only, which
  holds every watermark.
- **Files are deleted late.** A data file leaves the store `compact_grace_ms` after a snapshot
  stopped naming it, and only a path under `data/`.

## Limits

- **Read it; don't write to it.** The node reads back its own table. A current snapshot without
  `leader0.watermarks`, such as one an engine committed, is refused, because read as every log
  at 0 it would export every event again. The metadata is rewritten from what the node models,
  so a tag, a branch or a statistics file an engine adds is not kept, and a snapshot older than
  the newest 100 goes even if a tag names it.
- **Keep every metadata version.** The node needs `v0` to the newest. Don't delete old
  `v<N>.metadata.json` files, and don't put an age-based lifecycle rule or `remove_orphan_files`
  on `metadata/` or `data/`: the current manifests and data files are old too.
- **Time travel is short.** A data file is deleted `compact_grace_ms` after it left the current
  snapshot, so a query as of an older kept snapshot can find its files gone.
- **Orphan files stay.** A file written before a crash and named by no snapshot is never
  deleted by the node, and nothing else should delete it (see the lifecycle rule above).
- **Metadata grows with logs times 100.** Each kept snapshot repeats the watermark of every log.
- **The store must create a file only if it is absent.** On one that cannot, a node refuses to
  commit, and says so.
- **Not supported:** `map` and `list` columns, `export.kind` other than the default, schema
  evolution, and time travel past the kept snapshots.

Watch the export's [metrics](/operate/monitoring#export) as for Delta.

## Read it

All four engines read the table by its location, `url`. The examples read `s3://md-lake/leader0`
with the `export` and class from above, and a `key` named `symbol` and a double column `price`.
Give each engine read access to the bucket, and only that.

An engine that reads the table by its location finds the newest version when a query starts,
through `version-hint.text` or the file you name (see
[How a node finds the current table](#how-a-node-finds-the-current-table)). One that reads it
through a catalog holds the metadata file the catalog names, and sees a later commit only when the
catalog is told.

### DuckDB

```sql
INSTALL iceberg;  LOAD iceberg;
INSTALL httpfs;   LOAD httpfs;  -- for s3://, with a secret for the bucket

SELECT symbol, count(*) AS trades, sum(price) AS notional
FROM iceberg_scan('s3://md-lake/leader0', allow_moved_paths = true)
WHERE topic = 'nasdaq/aapl.trades' AND dt = '2026-12-20'
GROUP BY symbol;
```

Pointed at a directory, `iceberg_scan` follows `version-hint.text`. To read one exact version,
name its file: `iceberg_scan('s3://md-lake/leader0/metadata/v12.metadata.json')`. Don't turn on
`unsafe_enable_version_guessing` (`version = '?'`) for these tables: it takes the last file name
in sorted order, and `v9` sorts after `v10`.

### Spark

With the Iceberg runtime for your Spark (`--packages org.apache.iceberg:iceberg-spark-runtime-<spark>_<scala>:<iceberg>`) and a Hadoop file system for the store (`s3a://`), read the
table as a path-based table:

```scala
val trades = spark.read.format("iceberg").load("s3a://md-lake/leader0")
trades.where("topic = 'nasdaq/aapl.trades' AND dt = '2026-12-20'")
  .groupBy("symbol").count().show()
```

### Trino

Trino reads tables through a catalog. With the Iceberg connector's `iceberg.catalog.type` set
(`hive_metastore`, `glue`, `jdbc`, `rest` or `nessie`) and
`iceberg.register-table-procedure.enabled=true`, register the table where it is:

```sql
CALL iceberg.system.register_table(
  schema_name => 'md',
  table_name => 'events',
  table_location => 's3://md-lake/leader0');

SELECT symbol, count(*) FROM iceberg.md.events
WHERE topic = 'nasdaq/aapl.trades' AND dt = '2026-12-20' GROUP BY symbol;
```

Name the file to register an exact state: add `metadata_file_name => 'v12.metadata.json'`.
Registering is a pointer in your catalog, not a copy: it keeps naming the metadata file it was
given, and the node never updates your catalog. To read what the node committed since,
`unregister_table` it (the data stays) and register it again.

### DataFusion

DataFusion reads Iceberg through the `iceberg-datafusion` crate. Its 0.11 release, which this
example uses, is the last from the Iceberg project: later releases come from
[apache/datafusion-iceberg](https://github.com/apache/datafusion-iceberg), so check its install
instructions for a newer DataFusion. A static table is a read of one metadata file:

```rust
use std::sync::Arc;

use datafusion::prelude::SessionContext;
use iceberg::io::FileIO;
use iceberg::table::StaticTable;
use iceberg::TableIdent;
use iceberg_datafusion::IcebergStaticTableProvider;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Name the newest file in metadata/ (`ls metadata | sort -V | tail -1` shows it).
    let table = StaticTable::from_metadata_file(
        "file:///data/lake/metadata/v12.metadata.json",
        TableIdent::from_strs(["leader0", "events"])?,
        FileIO::new_with_fs(),
    )
    .await?
    .into_table();

    let ctx = SessionContext::new();
    ctx.register_table(
        "events",
        Arc::new(IcebergStaticTableProvider::try_new_from_table(table).await?),
    )?;
    ctx.sql("SELECT symbol, count(*) AS trades FROM events GROUP BY symbol")
        .await?
        .show()
        .await?;
    Ok(())
}
```

`FileIO::new_with_fs()` reads the local file system. For an `s3://` location, give the `FileIO`
the crates' S3 storage and your credentials; their documentation has the settings.

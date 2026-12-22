---
title: Backups and restore
description: Back up a stopped node to one file, restore it into an empty node, export a cluster node, and check what's on disk with scrub.
sidebar:
  order: 7
---

One open-source node holds one copy of your data, so back it up. A cluster ([Enterprise edition](/editions))
keeps every acknowledged batch on 2 or more nodes, and backups are for what copies don't cover:
losing the whole cluster, a bad operator command, or moving data somewhere else. This page covers
the one-file backup, restoring it, and `scrub`.

## Back up a single node

`backup` writes a **stopped** node to one file: every stream's batches and every reader group's
position.

```sh
systemctl stop leader0
leader0-node backup --config /etc/leader0/node.json --to /backup/leader0-2026-12-13.backup
systemctl start leader0
```

```text
backed up node 0 to /backup/leader0-2026-12-13.backup: 1 logs, 4 batches in 1 chunks, 463 bytes
```

The node must be stopped: a running node holds a lock on its data directory, and `backup`
refuses (`another node holds this data directory`).

## Restore into an empty node

`restore` puts a backup file into an **empty** data directory. Point `--config` at a config
whose `data_dir` is empty or doesn't exist yet:

```sh
leader0-node restore --config /etc/leader0/node.json --from /backup/leader0-2026-12-13.backup
leader0-node serve --config /etc/leader0/node.json
```

```text
restored chunk 1 of 1
restored node 0 from /backup/leader0-2026-12-13.backup: 1 logs, 4 batches, 344 bytes; 0 batches below what the node trimmed or deleted of their log, not taken
```

- **Every chunk is checked before anything is written.** A damaged or truncated file is
  refused and the node is left as it was.
- **It won't overwrite.** A directory that already holds data is refused:
  `the node holds data, and a restore is into an empty node: empty the directory first`.
- **Interrupted is safe.** If a restore is killed midway, the node refuses to start
  (`a restore of this directory did not finish`) until you run the restore again with the same
  file, which goes on from where it stopped, or empty the directory. Another file is refused.
- Batches below where their writer log was trimmed or deleted are skipped, and counted in
  the last line of the output.

## Back up a cluster node

In the [Enterprise edition](/editions), `leader0-node backup` exports one stopped cluster node to the same file
format. The open-source node's `restore` takes it.

```sh
leader0-node backup --config node-0.json --to /backup/cluster-node-0.backup
```

| Flag                     | What it does                                                           |
| ------------------------ | ---------------------------------------------------------------------- |
| `--config <path>`        | The node's config, as `serve` takes it.                                |
| `--to <path>`            | The backup file.                                                       |
| `--member-from-hostname` | As for `serve`, for a StatefulSet's shared config.                     |
| `--partial`              | Export what this node holds even if it's not the whole cluster's data. |

By default it's refused unless this node holds **every** stream, and repair has filled every
log it holds:

```text
Error: refused: the list of nodes does not give this node every stream: give the nodes one with as many copies as nodes, and let it settle (or --partial)
```

In a 3-node cluster with `target_copies` 3 and each node in its own failure domain, every node
holds every stream, so any node will do once repair has caught up
(`leader0_under_replicated_batches` is 0 on its peers). In a bigger cluster, either use
[`place`](/operate/scaling) to give a list with as many copies as nodes and let it settle,
or back up each node with `--partial`.

Stop one node at a time: the other two keep serving and acknowledging writes while it's down.

:::note
The backup file restores into a single node. There's no command to load it back into a
cluster.
:::

## Scrub: check what's on disk

`scrub` rereads every batch a node holds from its disk and checks it. On a cluster, a batch
that doesn't read is restored from a peer that holds the bytes this node acknowledged (Enterprise).
One node reports the damage and can't restore it.

```sh
leader0-node scrub --cluster cluster.json --node 1
```

```json
{
  "op": "scrub",
  "checked": 3,
  "damaged": 0,
  "restored": 0,
  "errors": []
}
```

The single-node binary's `scrub` finds damage but can't fix it: there's no peer to restore
from. Restore from a backup instead.

Run it on a schedule, a node at a time, and alert on `damaged` above 0.

## A node that refuses to start

A node reads its files when it starts, and what it does with a damaged one depends on the file.
These were checked with one node of three damaged, and with two:

| Damaged                                                                       | The start                                                                                                                                                                                             |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The final group of the active segment, torn (a crash cut it)                  | Cuts it, logs `recovery truncated the end of the log`, counts it (`leader0_recovery_truncated_records`, `leader0_recovery_truncated_bytes`) and serves. Repair refills an acknowledged batch it held. |
| A record of the active segment, with a later group after it                   | Refuses, saying `corrupt`.                                                                                                                                                                            |
| The log, shorter than the streams database's last checkpoint covers           | Refuses, saying `the streams database covers the log up to lsn ...`: acknowledged records are lost.                                                                                                   |
| A sealed segment's records (changed, or the file cut short)                   | Serves: the start reads the index, not the segment. A read of a lost batch fails, never short; a [scrub](#scrub-check-whats-on-disk) takes each batch back from a peer.                               |
| A sealed segment's index                                                      | Rebuilds it from the segment.                                                                                                                                                                         |
| One of the two `MANIFEST` slots                                               | Reads the other. With both damaged it refuses, saying `both manifest slots are invalid`.                                                                                                              |
| An [owned stream's](/guides/rust#owned-streams) copy record in `streams.redb` | Refuses, naming the stream: `its copy's record is damaged or of an unknown version`.                                                                                                                  |

The last row is a refusal because the record holds the stream's fence. A node that started
without it would forget which owner the stream was promised to, and take a plain writer's batch on
the stream. A record in a format this build no longer reads (version 1 or 2) is refused the same
way; such a node used to start, and refuse the record by name when the stream was first used.

A refusal is yours to act on: **replace the node empty**. Empty its data directory, as in
[Replace a dead node](/operate/scaling#replace-a-dead-node), and repair fills it from its peers
without losing an acknowledged batch. With two of three copies refused, the third serves what it
holds, and an append that needs three copies is not acknowledged. On a single node there is no
peer to fill it: restore from a [backup](#restore-into-an-empty-node).

A start doesn't tell a clean stop from a crash: every start is a recovery, and there is no marker
that says how the last run ended.

## The off-site archive

Rebuilding from the archive is in the [Enterprise edition](/editions). The open-source node's `restore` takes a
backup file.

With an `object_store` in their configs, the nodes put every stream's batches in an object store
as they take them (`s3://`, or a mounted filesystem as `file:///dir`), one node per stream, within
seconds of the ack. See [the object store](/operate/retention#tiered-streams-and-the-object-store)
for the keys. When you lose more nodes' disks than your copies cover, `leader0-node restore`
rebuilds an empty cluster from that archive. For one lost disk, replace the node instead
([Add, remove and replace nodes](/operate/scaling)).

Before you start: stop every node of the lost cluster, give every new node an empty `data_dir`,
and give the new configs the same `streams` and the same `object_store`. Put the store's
credentials in the environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`), never on a
command line. The new cluster needn't have the old one's shape: each node keeps the streams its
own list places on it.

Then, on every node at the same time, before it starts:

```sh
leader0-node restore --config /etc/leader0/node.json
```

```text
restored node 0 in 0.4 s: 2 logs from 2 chunks, 6 batches and 522 bytes held, 0 logs begin past their first batch, 0 chunks below where their log begins, 0 objects not read, 0 refused for other bytes under their identity
```

Then start the nodes as usual. The restored cluster goes on archiving to the same store.

| Flag                     | What it does                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `--config <path>`        | The node's config. Run it on every node, each with its own.                        |
| `--member-from-hostname` | As for `serve`.                                                                    |
| `--from <url>`           | Restore from another store than the config's `object_store` (a copy of it, say).   |
| `--option name=value`    | That store's options; repeat for each.                                             |
| `--lossy`                | Go on past objects that are missing or don't read, and list each range it skipped. |

- **Into an empty node only.** A node that holds data is refused:
  `node 0's data directory is not empty: a restore is into an empty node`. After a run that
  failed part of the way, empty the directory and run it again.
- **Missing or damaged objects stop it**, naming the stream, writer and sequences. Empty the
  directory and rerun with `--lossy` to restore everything that reads; that writer log then
  starts above the hole.
- **What it doesn't bring back:** what was acknowledged in the last seconds before the loss
  (`leader0_archive_lag_seconds` as last scraped, plus up to `object_store.takeover_ms`, 30 s
  by default, and a pass if the node archiving a stream was lost first). A stream deleted in
  those seconds comes back. Reader groups' positions aren't archived either (each group starts
  again as a new one), nor are dedup ids (an event sent again under a new batch identity within
  the dedup window is stored twice).

Run a restore into a spare cluster once before you need it, and time it.

## Limits

- `backup` needs the node stopped.
- A backup is a point in time: anything appended after it is not in it.
- Neither a backup file nor a snapshot of a node's disk includes the object store's contents.
  A single node with an `object_store` says so after `backup`: chunks that only the store
  holds (a tiered stream's past what the node keeps on disk) aren't in the file. Back up the
  store with it.
- Cluster backups restore into a single node only.

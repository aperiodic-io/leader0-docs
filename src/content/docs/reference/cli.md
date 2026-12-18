---
title: CLI
description: Every subcommand of leader0-node and leader0-node-single, and the leader0-kafka invocation, with its flags, defaults and an example.
sidebar:
  order: 1
---

Both binaries are a node and its admin CLI in one. `leader0-node` runs a cluster;
`leader0-node-single` runs one node. A third, `leader0-kafka`, is [the Kafka listener](/operate/kafka-listener). Commands that talk to a running cluster take
`--cluster <cluster.json>` (the client file `init` writes); commands that work on a node's
data directory take `--config <node.json>`. `--help` on any subcommand prints the same.

Logs go to stderr; set the level with `RUST_LOG` (default `info`). The container image
(`ghcr.io/aperiodic-io/leader0`) has the binary at `/usr/local/bin/leader0-node`.

## leader0-node

| Command               | What it does                                                         |
| --------------------- | -------------------------------------------------------------------- |
| [`serve`](#serve)     | Run a node.                                                          |
| [`init`](#init)       | Write node configs and `cluster.json` for a local N-node cluster.    |
| [`status`](#status)   | Print one node's status as JSON.                                     |
| [`streams`](#streams) | List streams with a prefix that hold something.                      |
| [`stored`](#stored)   | Streams and bytes per node, for a prefix.                            |
| [`read`](#read)       | Read a stream from one node, in event-time order.                    |
| [`demo`](#demo)       | Append demo events.                                                  |
| [`owner`](#owner)     | Show each node's view of an owned stream's owner.                    |
| [`repair`](#repair)   | Run a repair pass on one node now.                                   |
| [`scrub`](#scrub)     | Reread a node's batches from disk; restore damaged ones from a peer. |
| [`place`](#place)     | Give every node a new list of the cluster's nodes.                   |
| [`backup`](#backup)   | Export a stopped node to one file.                                   |
| [`restore`](#restore) | Restore a node of an empty cluster from the off-site archive.        |

### serve

Run a node until SIGTERM, which drains it and exits 0 (within `drain_timeout_ms`; a second
SIGTERM exits at once), or a storage fault, which exits 70: restart it and it recovers.

| Flag                     | Default          |                                                                                                                                           |
| ------------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <path>`        | required         | The node's config file.                                                                                                                   |
| `--member-from-hostname` | off              | The config lists every node in `peers`; this node is the one whose `id` is the ordinal at the end of `$HOSTNAME` (`leader0-2` is node 2). |
| `--threads <n>`          |                  | Worker threads; implies `--runtime multi-thread`.                                                                                         |
| `--runtime <r>`          | `current-thread` | `current-thread` or `multi-thread`. Without `--threads`, multi-thread uses all cores. Not `current-thread` with `--threads`.              |

```sh
leader0-node serve --config cluster/node-0.json
```

### init

Write `node-0.json` ... `node-<N-1>.json` and `cluster.json` into a directory, with a fresh
random token, one failure domain per node (`domain-0`, `domain-1`, ...), `target_copies` at the
lesser of 3 and the node count, and ports from `--base-port` up. The directory is made
owner-only (`0700`), the files `0600`.

| Flag                    | Default  |                                                             |
| ----------------------- | -------- | ----------------------------------------------------------- |
| `--dir <path>`          | required | Where to write.                                             |
| `--nodes <n>`           | `3`      | Number of nodes.                                            |
| `--base-port <port>`    | `7000`   | First node's port; node `i` gets `base + i` on `127.0.0.1`. |
| `--segment-mb <mib>`    | `1024`   | Segment file size. Use `64` on a laptop.                    |
| `--retention-mb <mib>`  | unset    | Cap each node's log (`retention_bytes`).                    |
| `--rpc-timeout-ms <ms>` | `1000`   | `rpc_timeout_ms` in each config.                            |

```sh
leader0-node init --nodes 3 --dir ./cluster --segment-mb 64
```

```text
wrote 3 node configs and cluster.json to ./cluster
```

### status

Print a node's status: node id, domain, batches, events, bytes, WAL and fsync counters,
segments, bytes scanned by the last recovery, dedup state, streams in RAM and on disk, and its
writer logs' frontiers (the first 4,096, with `logs_total`).

| Flag               | Default  |                                      |
| ------------------ | -------- | ------------------------------------ |
| `--cluster <path>` | required |                                      |
| `--node <i>`       | `0`      | Index into `cluster.json`'s `nodes`. |

```sh
leader0-node status --cluster cluster/cluster.json --node 1
```

### streams

Print the names of the streams that start with a prefix and hold something, one per line, in
order. Any node answers for the whole cluster; with too many nodes silent it fails rather than
print a short list. See [Listing streams](/operate/retention#listing-streams).

| Flag               | Default  |               |
| ------------------ | -------- | ------------- |
| `--cluster <path>` | required |               |
| `--prefix <p>`     | `""`     | Every stream. |

```sh
leader0-node streams --cluster cluster/cluster.json --prefix nasdaq/
```

### stored

For streams with a prefix, print how many streams and bytes each node holds, one line per
node. Fails if a node doesn't answer.

| Flag               | Default  |     |
| ------------------ | -------- | --- |
| `--cluster <path>` | required |     |
| `--prefix <p>`     | `""`     |     |

```sh
leader0-node stored --cluster cluster/cluster.json
```

```text
node 0: 2 streams, 682 bytes
node 1: 1 streams, 252 bytes
node 2: 2 streams, 682 bytes
```

### read

Read a stream from one node, merged across writers in event-time order, as JSON (events plus
each writer log's frontier). For poking at data, not for consuming it; use an SDK for that.

| Flag               | Default  |                  |
| ------------------ | -------- | ---------------- |
| `--cluster <path>` | required |                  |
| `--stream <name>`  | `market` |                  |
| `--node <i>`       | `0`      |                  |
| `--limit <n>`      | `100`    | Events to print. |

```sh
leader0-node read --cluster cluster/cluster.json --stream nasdaq/trades.aapl --limit 10
```

### demo

Append demo events (descending event time, ascending sequence) and print each ack: which node
took it, how many copies, and a bitmask of the nodes that hold it.

| Flag               | Default                           |                               |
| ------------------ | --------------------------------- | ----------------------------- |
| `--cluster <path>` | required                          |                               |
| `--count <n>`      | `10`                              |                               |
| `--copies <k>`     | smaller of the node count and `2` | Copies each append waits for. |
| `--stream <name>`  | `market`                          |                               |
| `--writer <name>`  | `demo-writer`                     |                               |
| `--node <i>`       | `0`                               | Node to send to.              |

```sh
leader0-node demo --cluster cluster/cluster.json --count 5
```

```text
seq 0 -> node 0 copies 2 nodes 0b11
```

### owner

For an owned stream (one with a single fenced owner), print each node's view: the epoch it's
fenced at, the runs of the log it holds (each owner's epoch and first sequence), the events it
holds, and the epoch the stream is deleted below. A node that doesn't answer says why; the
command fails only if none does.

| Flag               | Default  |                                   |
| ------------------ | -------- | --------------------------------- |
| `<stream>`         | required | Positional.                       |
| `--cluster <path>` | required |                                   |
| `--json`           | off      | One JSON object instead of lines. |

```sh
leader0-node owner --cluster cluster/cluster.json positions/desk-1
```

```text
stream positions/desk-1
node 0: fence 0, 0 events, runs: none
node 1: fence 0, 0 events, runs: none
node 2: fence 0, 0 events, runs: none
```

`--json` prints `{"stream", "nodes": [{"node", "fence", "runs": [{"epoch", "first_seq"}],
"held", "deleted_below", "deleted"}]}`, with `{"node", "error"}` for a node that didn't answer.

### repair

Run an anti-entropy pass on one node now, instead of waiting for `repair_interval_ms`. Prints
what it fetched and any errors.

| Flag               | Default  |     |
| ------------------ | -------- | --- |
| `--cluster <path>` | required |     |
| `--node <i>`       | `0`      |     |

```sh
leader0-node repair --cluster cluster/cluster.json --node 2
```

### scrub

Reread every batch one node holds from its disk. A batch that doesn't read is restored from a
peer holding the bytes this node acknowledged. Prints `checked`, `damaged`, `restored` and
`errors`.

| Flag               | Default  |     |
| ------------------ | -------- | --- |
| `--cluster <path>` | required |     |
| `--node <i>`       | `0`      |     |

```sh
leader0-node scrub --cluster cluster/cluster.json --node 1
```

### place

Give every node a new list of the cluster's nodes. Streams move onto the nodes it adds and off
the nodes it leaves out. Refused while more than one node hasn't settled under the current
list. See [Add, remove and replace nodes](/operate/scaling).

| Flag               | Default  |                                                                                                                       |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `--cluster <path>` | required | Every node to tell, including those added and those left out.                                                         |
| `--nodes <path>`   | required | The new list: a JSON array of `{"id", "domain", "addr"}`, or `{"nodes": [...], "target_copies": N, "copies": {...}}`. |
| `--force`          | off      | Give the list even though nodes haven't settled. Says what it can lose.                                               |

```sh
leader0-node place --cluster cluster4.json --nodes nodes.json
```

```text
list 1 is with 4 of 4 nodes; the others take it from them
```

### backup

Export a **stopped** node to one file that `leader0-node-single restore` takes: every
stream's batches and every reader group's position. Refused unless the node's list gives it
every stream and repair has filled every log it holds. See
[Backups and restore](/operate/backups).

| Flag                     | Default  |                                                                       |
| ------------------------ | -------- | --------------------------------------------------------------------- |
| `--config <path>`        | required | The node's config, as `serve` takes it.                               |
| `--to <path>`            | required |                                                                       |
| `--member-from-hostname` | off      |                                                                       |
| `--partial`              | off      | Export what the node holds even if it isn't the whole cluster's data. |

```sh
leader0-node backup --config cluster/node-0.json --to node-0.backup
```

### restore

Restore a node of an empty cluster from the off-site archive (`object_store`), before the
node starts. Run it on every node with that node's own config. Fails on an object that's
missing or doesn't read (unless `--lossy`), and prints what it did and how long it took.

| Flag                     | Default                     |                                            |
| ------------------------ | --------------------------- | ------------------------------------------ |
| `--config <path>`        | required                    | The node's config.                         |
| `--member-from-hostname` | off                         |                                            |
| `--from <url>`           | the config's `object_store` | Another archive.                           |
| `--option <name=value>`  |                             | That store's options; repeat for each.     |
| `--lossy`                | off                         | Go on past what doesn't read, and list it. |

```sh
leader0-node restore --config cluster/node-0.json
```

## leader0-node-single

The same config and `cluster.json` files. Every command talks to the one node, so there's no
`--node`.

| Command   | What it does                                                      |
| --------- | ----------------------------------------------------------------- |
| `serve`   | Run the node.                                                     |
| `init`    | Write `node-0.json` and `cluster.json`.                           |
| `status`  | Print the node's status.                                          |
| `streams` | List streams with a prefix.                                       |
| `stored`  | Streams and bytes for a prefix.                                   |
| `read`    | Read a stream in event-time order.                                |
| `scrub`   | Reread every batch from disk (reports damage; can't restore it).  |
| `backup`  | Back up the stopped node to one file.                             |
| `restore` | Restore the node from a backup file into an empty data directory. |

`restore` reads the whole file before it writes anything. Killed partway, the node refuses to
start until `restore` is run again.

| Command   | Flags (defaults)                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve`   | `--config <path>` (required), `--threads <n>` (default: one thread)                                                                                           |
| `init`    | `--dir <path>` (required), `--nodes <n>` (`1`; more is refused), `--base-port <port>` (`7000`), `--segment-mb <mib>` (`1024`), `--retention-mb <mib>` (unset) |
| `status`  | `--cluster <path>`                                                                                                                                            |
| `streams` | `--cluster <path>`, `--prefix <p>` (`""`)                                                                                                                     |
| `stored`  | `--cluster <path>`, `--prefix <p>` (`""`)                                                                                                                     |
| `read`    | `--cluster <path>`, `--stream <name>` (`market`), `--limit <n>` (`100`)                                                                                       |
| `scrub`   | `--cluster <path>`                                                                                                                                            |
| `backup`  | `--config <path>`, `--to <path>` (both required)                                                                                                              |
| `restore` | `--config <path>`, `--from <backup file>` (both required)                                                                                                     |

```sh
leader0-node-single init --dir ./single --segment-mb 64
leader0-node-single serve --config ./single/node-0.json
leader0-node-single status --cluster ./single/cluster.json
leader0-node-single streams --cluster ./single/cluster.json --prefix nasdaq/
leader0-node-single stored --cluster ./single/cluster.json
leader0-node-single read --cluster ./single/cluster.json --stream nasdaq/trades.aapl
leader0-node-single scrub --cluster ./single/cluster.json
leader0-node-single backup --config ./single/node-0.json --to ./node.backup
leader0-node-single restore --config ./restored/node-0.json --from ./node.backup
```

A cluster's commands (`place`, `repair`) are refused by name, pointing at `leader0-node`; so is
`init --nodes` above 1. There's no `demo` or `owner` in this binary; `leader0-node demo` works against a single node (without
`--copies` it waits for one copy there).

## leader0-kafka

`leader0-kafka <config.json>` runs the experimental, off-by-default Kafka listener beside the nodes. It
takes one argument, its config file, and has no subcommands. See
[the Kafka listener](/operate/kafka-listener).

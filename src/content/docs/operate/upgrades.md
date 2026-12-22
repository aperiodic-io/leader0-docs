---
title: Upgrades and rollbacks
description: Upgrade a leader0 cluster one node at a time, what each build promises to read, when a rollback works, and why nodes go before clients.
sidebar:
  order: 6
---

To upgrade one open-source node, stop it, replace the binary and start it: it's down while it
restarts, and clients retry until it's back. The rest of this page is mostly about clusters, which
are in the [Enterprise edition](/editions).

You upgrade a cluster one node at a time while it keeps serving. Rolling back is the same
steps with the older binary, with a few exceptions this page lists. Images are
published per release (`:<version>`, `:<major.minor>` and `:latest`); "release" here means the
build you're moving from and the one you're moving to.

## Rolling upgrade

For each node in turn:

1. **Stop it** with SIGTERM. It drains: answers the requests it took, syncs its log and exits
   (see [Run a cluster](/operate/cluster#stopping-sigterm-drains)).
2. **Replace the binary.** `leader0-node --version` prints which release you've got.
3. **Start it.** It recovers from its log and starts serving.
4. **Wait until it has caught up** before you touch the next node:
   - `/health` answers `200`;
   - `leader0_peer_up` is 1 for every peer, on every node;
   - `leader0_under_replicated_batches` is back to 0 on the other nodes (repair has
     brought this node what it missed while it was down).
5. Next node.

Check before you start: every node up, `leader0_peer_up` 1 everywhere and
`leader0_under_replicated_batches` 0. Don't start an upgrade on a cluster that's repairing.

Nodes of the old and new build serve one cluster together in the meantime. With 3 copies and
acks at 2, one node down at a time never stops writes. Two down at once can: don't overlap
steps.

Every change to leader0 is tested this way: a node of the new build beside two of the
previous one, written to, read from, then rolled back.

### On Kubernetes

Pin the image to one version tag (`:0.9.0`), never `latest`. The StatefulSet replaces pods on its
own, but it doesn't know whether repair has caught up, so hold it with a partition and let one
pod go at a time, highest ordinal first:

```sh
kubectl patch statefulset leader0 -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":3}}}}'
kubectl set image statefulset/leader0 leader0=ghcr.io/aperiodic-io/leader0:<version>
kubectl patch statefulset leader0 -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":2}}}}'
# wait for step 4 above, then partition 1, wait, then 0
```

`leader0_build_info{version,commit}` then names the same release on every node.

## The release rule

1. **A build reads every format the build before it writes**: segments, indexes, the
   manifest, stream summaries, the wire protocol.
2. **A build refuses a format newer than it knows, loudly, and never misreads it.** A node
   rolled back too far doesn't start; it names the format it found and writes nothing.
3. **Nodes before clients.** Upgrade every node before any client uses something new: a
   config field, a request, a batch format. Older nodes refuse or ignore what they don't know.
4. **A renamed config section is read under its old name for one release**, with a warning
   telling you to rename it. The release after refuses the old name, by name. Two are refused
   now: `archive` (rename it `object_store`) and the old packs store (`packs`, or a class with
   `pack`: name the store `object_store` and mark the class `tier: true`).
5. **A new optional field is ignored by an older node.** Repair's inventory request carries an
   optional `placement` field (its own format, 1) with the asking node's current and unsettled
   node lists, so that a peer leaves out the logs of streams none of those lists places on the
   asker. An older peer ignores it and answers as before, and a peer that gets no field from an
   older asker doesn't filter, so a cluster of two builds repairs while you roll.

## Upgrade nodes before clients

New SDK features may need new node support. For example, when zstd batch compression
arrived, the order was nodes, then readers, then producers: a node that predated it refused a
zstd batch (`bad batch magic`), and an old reader errored on one.

The reverse holds for rollbacks: roll back **producers first**, and nodes only once retention
has removed every batch in the newer format. A node can't read back batches in a format it
doesn't know.

When a new SDK changes how dedup ids are sent, an event sent by the old SDK and resent by the
new one may not be recognized as the same. Drain a producer (every send acknowledged) and stop
it, or wait out the stream's dedup window, before you restart it on the new SDK.

## Rolling back

Same steps, older binary. It works as long as no format changed in between. When one did:

- **Stream summaries** (`<data_dir>/streams.redb`): a node writes them all in its own build's
  format, so an older build whose format differs refuses to start
  (`streams database: the checkpoint does not decode`, naming the format). The summaries are
  a cache of the log, so you can stop the node, remove `streams.redb`, and start the older
  build: it rebuilds them from the log. Deletes from before that point aren't scrubbed from
  its disk until you delete those streams again. A rebuild doesn't work once `streams.redb`
  holds owned streams' fences or a list from `place`, which no log can rebuild. Replace such
  a node with an empty one instead.
- **Segment, index or manifest formats** can't be rolled back by rebuilding. Such changes ship
  as a build that reads the new format first, then a later build that writes it, so you can
  always step back one. A few changes have been one-way (the segment format that added each
  record's accept time, the 64-bit batch identity): once a node has started on the newer
  build, the older one refuses its data, by name, and writes nothing.
- **Skipping too far forward**: a build reads the segment format it writes and the one before.
  A node whose log still holds segments two formats old refuses to start, naming the segment,
  and writes nothing. Upgrade through a build that reads both, and run it until retention has
  dropped the old segments.

## Not rolling changes

These need the whole cluster stopped (or a second listener), because nodes on either side of
the change won't talk to each other:

- **Turning TLS on.** Every address changes from `tcp://` to `tls://` at once.
- **Adopting `peer_token`.** A node that has it refuses peers that don't.
- **A new CA.** Read once, at startup.
- **A new version of the control plane's messages** (`control: true` clusters). Nodes of two
  such versions exchange no control-plane messages, so while neither version has a majority
  there's no control plane: no automatic node replacement in that window.

## Config defaults that changed

A config that names a field keeps what it says; only unset fields get new defaults. Ones to
check:

- **Dedup is off unless configured.** A config without `dedup_window_ms` (or with `null`, as
  `init` writes it) stores every event. Older builds took an omitted window as 5 minutes. Set
  it on every node before the upgrade if you rely on it.
- **A token's prefix matches at a boundary.** A prefix such as `nasdaq` reaches `nasdaq`
  and names that go on with `/` or `.`, no longer `nasdaq-bx/...`. The node warns at startup about
  each prefix that ends in neither `/` nor `.`; end them with `/` before you upgrade.
- **`fallocate_spares`.** Older `init` wrote `"fallocate_spares": false` into every config. On
  a node with write caching (`flush_delay_ms` > 0) that hurts tail latency on slower disks, and
  the node warns at startup. Remove the line unless you've measured that it helps on your NVMe
  disks.

## Changes after 0.9.0

0.9.0 is the first public release. These changes are on `main`, listed in the repository's
[CHANGELOG.md](https://github.com/aperiodic-io/leader0/blob/main/CHANGELOG.md) as unreleased, and
the first four can break what you run today:

- **Clustering left the public repository.** Replication, repair, placement, failover, the control
  plane and archive takeover are in the [Enterprise edition](/editions). The node in the public repository runs
  one node and refuses a cluster's config by name (`peers`, `target_copies` above 1, `control`,
  write caching). If you run a 0.9.0 cluster, don't replace its nodes with a later open-source
  build: [talk to us](https://aperiodic.io/contact) first.
- **`leader0-node-community` is now `leader0-node`**, the only node binary in the image and the
  tarballs. Change what builds or runs it by
  name: `cargo build --bin`, the release tarballs and a `LEADER0_NODE_BIN` variable. Its
  `--version` prints the new name.
- **The Community image `ghcr.io/aperiodic-io/leader0-community` is no longer published.** Its
  0.9.0 tags remain. Run one node from `ghcr.io/aperiodic-io/leader0` with a one-node config
  (`leader0-node init --nodes 1`); see [Run a cluster](/operate/cluster#the-container-image).
- **`leader0-node demo` is gone.** Write with an [SDK](/quickstart). `serve --runtime multi-thread`
  is now `serve --threads N`.
- **The Delta export reads more of what other tools write, and refuses by name what it can't
  apply.** A table that has UUID or multi-part checkpoints the node needs, `delta.appendOnly`,
  table features, deletion vectors, Delta actions or fields it doesn't know, or a key given
  twice in a line is refused when the node reads it. See
  [Export to Parquet, Delta and Iceberg](/operate/retention#export-to-parquet-delta-and-iceberg).
- **The export can be an Iceberg table.** `export.format` is `delta` (the default, so nothing
  changes for an existing table) or `iceberg`. A table's format is fixed: a node refuses a root
  that holds the other format's table, and `parquet`, or any other value, is refused when the
  config loads. See [Export as an Iceberg table](/operate/iceberg-export).
- **The Kafka listener takes larger requests.** A request may be up to 100 MiB (Kafka's
  `socket.request.max.bytes`), where 8 MiB closed the connection, and one from a client that
  hasn't signed in up to 512 KiB. A Produce over 8 MiB is stored now, and a Fetch with a
  partition `max_bytes` of 8 MiB or more reads a backlog where it answered `KAFKA_STORAGE_ERROR`.
  A connection's Produce requests are served together. See [Kafka listener](/operate/kafka-listener).
- **A producer refused by a newer epoch goes past it, in every SDK.** It asks the stream's nodes
  for the newest epoch of its writer and starts above it, so a producer of the same writer name
  whose clock ran ahead no longer shuts the others out until their clocks catch up. The C,
  Python and TypeScript producers now go on in a new epoch after a refusal, as Rust and Go did,
  where they used to fail every later batch until you opened another producer. An owner refused
  by a fence above its clock claims again, once, past it. See
  [Handling failed appends](/guides/append-failures).
- **Write-path dedup drops an event only against a batch the node has seen acknowledged.** A
  copy that arrives sooner is stored, and the `Consumer` skips it. This closes a case in which
  dropping a duplicate could lose an acknowledged event when the first copy's batch was lost.
  See [Dedup](/concepts/dedup#whats-best-effort).
- **A node refuses to start on a damaged copy record of an owned stream** in `streams.redb`,
  naming the stream, where it used to start without that stream's fence. Replace the node empty.
  See [A node that refuses to start](/operate/backups#a-node-that-refuses-to-start).

## Limits

- Not tested: an upgrade that skips a build, and a rollback with many streams resting on disk.
- `place` and `replace_after_ms` need every node on a build that knows them. Upgrade first,
  then use the feature.
- Nothing checks client and node versions against each other; follow the order above.

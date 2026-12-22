---
title: FAQ
description: Short answers to the questions engineers ask first about leader0.
---

## Why not just use Kafka?

If Kafka works for you, keep it. leader0 is for the cases where its design hurts on market data:
a hot symbol pinned to one partition leader, a pause while a new leader is elected mid-burst, and
duplicates from redundant feed handlers that every consumer has to clean up. See
[leader0 vs Kafka and Redpanda](/compare/kafka).

## How can it be durable without consensus?

Consensus is for agreeing on an order. leader0 doesn't need nodes to agree on one, because each
writer numbers its own events: `(stream, writer, epoch, seq)` is unique, and a retry is the same
bytes. One node acknowledges a batch once it has fsynced it. On a cluster ([Enterprise edition](/editions)), a node
writes the batch to its disk and to peers at the same time, and acknowledges once 2 of 3 nodes in
different failure domains have fsynced it. Repair copies whatever a node missed. The
cost is that there's no single order across writers. See
[How a cluster works without a leader](/concepts/leaderless).

## Is there Raft anywhere?

Only in the [Enterprise edition](/editions), off the data path, and off by default. With `control: true` a small Raft control plane
replaces a node that has been unreachable for `replace_after_ms`, with no operator. Appends and
reads never wait for it.

## How is it tested?

With model checking, deterministic simulation, Kani proofs and Jepsen-style fault injection on
real processes. See [Guarantees and limits](/reference/guarantees). Before you switch, run it
next to your current pipeline and compare the outputs.

## Does it speak the Kafka protocol?

Not by default. Clients use leader0's own protocol, through its SDKs. There's no HTTP API either.
An experimental Kafka listener, `leader0-kafka`, is a separate binary that runs only if you start
it, and isn't full Kafka compatibility. See [the Kafka listener](/operate/kafka-listener).

## Which languages?

Rust, Go, Python, C and C++, all open source. TypeScript for Node.js and Bun builds from the repository; an npm
package is planned. [Talk to us](https://aperiodic.io/contact) if you need another one.

## What's open source?

One node and everything it does is Apache-2.0: storage, streams, deduplication, the object store
tier, the export, the wire protocol and the SDKs. Clustering (replication, repair, placement, moves,
failover, the control plane) is in the Enterprise edition. See [Editions](/editions). Code released
under Apache-2.0 stays usable under Apache-2.0: that license can't be taken back.

## Can I send a pull request?

Yes. leader0 is developed in its public repository and takes pull requests. Sign off every
commit (`git commit -s`, the Developer Certificate of Origin) and write the test first; see
[CONTRIBUTING.md](https://github.com/aperiodic-io/leader0/blob/main/CONTRIBUTING.md). For a bug
or an idea, you can also [open an issue](https://github.com/aperiodic-io/leader0/issues).

## Why does a dead node still show a latency bump?

This is about clusters, which are in the [Enterprise edition](/editions). A client sends to one node at a time. When that node dies, the client waits for its request to
time out (1.5 s by default: `Client::connect_with_timeout` in Rust, `RPCTimeout` in Go) before it
sends the same bytes to the next node. Nothing is lost or duplicated, but those requests are late.
A lower timeout means faster failover, and more needless retries on a slow network.

## Where does old data go?

By default it stays on the node's disk until retention removes it (by bytes, by age, per stream or
per class of streams). See [Retention and stream classes](/operate/retention). With an object
store configured (S3 or a mounted filesystem), a class with `tier: true` stays readable from the
store past its age on the nodes, and every acknowledged batch is copied to an off-site archive the
Enterprise edition can restore an empty cluster from. See [Backups and restore](/operate/backups).

## Can I delete a stream?

Yes. `client.delete(stream)` in Rust deletes every writer log of the stream on every node, and a
node that was down during the delete can't bring it back. To see what's there,
`client.streams(prefix)` or `leader0-node streams --prefix` lists stream names through any node.
The Go, Python and TypeScript SDKs have both too.

## Is there a container image?

Yes: `ghcr.io/aperiodic-io/leader0`, built from `main`. [Run a cluster](/operate/cluster)
shows a systemd unit, and a Kubernetes StatefulSet for the Enterprise edition. The
[quickstart](/quickstart) runs one node from the image.

## What's with the name?

Zero leaders. Also zero partitions and zero rebalancing.

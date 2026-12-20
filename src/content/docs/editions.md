---
title: License
description: What's open source under Apache-2.0, and how to contribute.
---

leader0 is open source under Apache-2.0. You can run a replicated production cluster on it.

## Open source (Apache-2.0)

Everything in [github.com/aperiodic-io/leader0](https://github.com/aperiodic-io/leader0):

- **The clustered node**, `leader0-node`: replication with 2-of-3 fsync before ack, write caching,
  repair, placement, adding and removing nodes while the cluster runs, replacing a node that stays
  down, the Raft control plane for the node list, and scrubbing a node's disk against its peers.
- **A single-node build**, `leader0-node-single`, for development and small setups. It keeps one
  copy, so it refuses peers, more than one copy, the control plane and write caching. The
  container image runs one node too: `leader0-node init --nodes 1`.
- **Storage**: the segment log, group commit, indexes, recovery and retention.
- **Streams**: deduplication, compacted streams, owned streams, stream classes, delete, listing by
  prefix, consumer groups, cursors and live tails. Idle streams leave RAM for a summary on disk.
- **The object store**: tiered streams that stay readable past their age on the nodes, an
  off-site archive of every acknowledged batch, `leader0-node restore` of an empty cluster from
  it, and an export of chosen streams to a Delta Lake or Iceberg table of Parquet files.
- **TLS** between clients and nodes and between nodes, and static tokens scoped to stream prefixes.
- **The SDKs** (Rust, Go, Python, C and C++, and TypeScript from source), and the wire protocol they speak.
- **An experimental Kafka listener**, `leader0-kafka`: off unless you start it, and not full Kafka compatibility. See [the Kafka listener](/operate/kafka-listener).
- **Backup and restore** of a node to one file.

## Contributing

leader0 is developed in [its public repository](https://github.com/aperiodic-io/leader0), and
pull requests are welcome. Sign off every commit (`git commit -s`, the Developer Certificate of
Origin) and write the test first; [CONTRIBUTING.md](https://github.com/aperiodic-io/leader0/blob/main/CONTRIBUTING.md)
has the rules. For bugs, questions and ideas, [open an issue](https://github.com/aperiodic-io/leader0/issues).

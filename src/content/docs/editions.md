---
title: Editions and license
description: What the open-source edition of leader0 runs, what the Enterprise edition adds, and how to contribute.
---

leader0 comes in two editions. The **open-source edition** (Apache-2.0) runs on one node.
**Clustering is in the Enterprise edition**: replication across nodes, failover, repair, and
adding or removing nodes while they run. Both use the same SDKs, wire protocol and config files.

|                                                                         | Open source (Apache-2.0) | Enterprise         |
| ----------------------------------------------------------------------- | ------------------------ | ------------------ |
| Nodes                                                                   | One                      | Up to 32           |
| What an ack means by default                                            | Fsynced on the node      | Fsynced on 2 nodes |
| Streams, deduplication, consumer groups, cursors and live tails         | Yes                      | Yes                |
| Compacted streams, owned streams, retention and stream classes          | Yes                      | Yes                |
| Tiering to object storage, export to Delta Lake or Iceberg              | Yes                      | Yes                |
| TLS and tokens scoped to stream prefixes                                | Yes                      | Yes                |
| Backup of a node to one file                                            | Yes                      | Yes                |
| Replication, failover and repair                                        | No                       | Yes                |
| Placement, live scaling and replacing a dead node                       | No                       | Yes                |
| Rolling upgrades with no downtime                                       | No                       | Yes                |
| Write caching (`flush_delay_ms` above 0)                                | No                       | Yes                |
| Rebuilding from the off-site archive, and its takeover when a node dies | No                       | Yes                |
| Tenants, and append rates per token                                     | No                       | Yes                |

For the Enterprise edition, [talk to us](https://aperiodic.io/contact).

## Open source (Apache-2.0)

Everything in [github.com/aperiodic-io/leader0](https://github.com/aperiodic-io/leader0):

- **The node**, `leader0-node`: one node, one copy of every batch, fsynced before the ack.
- **Storage**: the segment log, group commit, indexes, recovery and retention.
- **Streams**: deduplication, compacted streams, owned streams, stream classes, delete, listing by
  prefix, consumer groups, cursors and live tails. Idle streams leave RAM for a summary on disk.
- **The object store**: tiered streams that stay readable past their age on the node, an off-site
  archive, and an export of chosen streams to a Delta Lake or Iceberg table of Parquet files.
- **TLS** between clients and the node, and static tokens scoped to stream prefixes.
- **The SDKs** (Rust, Go, Python, C and C++, and TypeScript from source), and the wire protocol they speak.
- **An experimental Kafka listener**, `leader0-kafka`: off unless you start it, and not full Kafka compatibility. See [the Kafka listener](/operate/kafka-listener).
- **Backup and restore** of the node to one file.

The open-source node refuses a cluster's settings by name, before it writes anything (in builds
after 0.9.0):

```text
Error: --nodes 3: this binary runs one node; clustering is the Enterprise edition's, see /editions/ in the docs
```

## Enterprise

The Enterprise node reads the same config files. Pages that need it carry an **Enterprise** badge
in the sidebar:

- [How a cluster works without a leader](/concepts/leaderless)
- [Run a cluster](/operate/cluster)
- [Add, remove and replace nodes](/operate/scaling)

Clustering was in the public repository, under Apache-2.0, up to release 0.9.0 and has since left
it. See
[Changes after 0.9.0](/operate/upgrades#changes-after-090) if you run a 0.9.0 cluster.

## Contributing

leader0 is developed in [its public repository](https://github.com/aperiodic-io/leader0), and
pull requests are welcome. Sign off every commit (`git commit -s`, the Developer Certificate of
Origin) and write the test first; [CONTRIBUTING.md](https://github.com/aperiodic-io/leader0/blob/main/CONTRIBUTING.md)
has the rules. For bugs, questions and ideas, [open an issue](https://github.com/aperiodic-io/leader0/issues).

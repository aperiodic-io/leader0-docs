---
title: Add, remove and replace nodes
description: Change a running cluster's node list with leader0-node place, watch streams hand off, and let the control plane replace a dead node.
sidebar:
  order: 3
  badge:
    text: Enterprise
    variant: default
---

:::note[Enterprise edition]
Clusters are in the [Enterprise edition](/editions). The open-source edition runs on one node and refuses `place`.
:::

You change which nodes are in a cluster by giving every node a new list with
`leader0-node place`. Streams then move by themselves: onto the nodes the list adds, off the
nodes it leaves out. Nothing is copied by hand and no node restarts.

## How streams are placed

Each stream lives on `target_copies` nodes (3 by default, or every node in a smaller cluster), or
on its class's `copies`. Which nodes is a hash of the stream's name and each node's id, one node
per failure domain. Every
node computes this itself, so there's no per-stream metadata to agree on.

- Adding a node gives it a share of the streams without moving any between the other nodes.
- Any node still answers for any stream. A node that doesn't hold a stream passes the request
  to one that does (`leader0_forwarded_total` counts these extra hops).
- With no more nodes than copies, each in its own domain, every node holds every stream.

## The list file

`place --nodes` takes a JSON file. Either the node list alone:

```json
[
  { "id": 0, "domain": "zone-a", "addr": "tcp://10.0.1.10:7000" },
  { "id": 1, "domain": "zone-b", "addr": "tcp://10.0.1.11:7000" },
  { "id": 2, "domain": "zone-c", "addr": "tcp://10.0.1.12:7000" },
  { "id": 3, "domain": "zone-a", "addr": "tcp://10.0.1.13:7000" }
]
```

or the list with how many nodes each stream is on:

```json
{
  "nodes": [ ... ],
  "target_copies": 3,
  "copies": { "scratch/*": 2 }
}
```

With the list alone, streams are placed as the current list says. If no list has been given
yet and the nodes' configs disagree on `target_copies` or `copies`, `place` stops and asks you
to use the second form.

Each list has a version, one above the newest any node has. A node stores the list in its
data directory and goes by it from then on, across restarts, instead of the `peers` in its
config. A node that `place` didn't reach picks the list up from a peer in its next repair
pass.

## Add a node

1. Write the new node's config. Its `peers` are the nodes the cluster goes by now, not the list
   you're about to give; give it a fresh `id` and its own `domain`. A new node whose config names
   only itself and other new nodes can't tell it's new. One that hears none of the nodes its
   config names logs `this node goes by its config's list of ... nodes and hears none of the
others`.
2. Start it: `leader0-node serve --config node-3.json`.
3. Write `nodes.json` with every node, the new one included.
4. Write a `cluster.json` whose `nodes` lists every node to tell: the old ones and the new one.
5. Run `place`:

```sh
leader0-node place --cluster cluster4.json --nodes nodes.json
```

```text
list 1 is with 4 of 4 nodes; the others take it from them
```

6. Hand the new `cluster.json` to your clients. Clients that ask where a stream is will learn
   the new node's address anyway, but their config should name it.

## Remove a node

1. Write `nodes.json` without the node.
2. Run `place` with a `cluster.json` that still lists the leaving node, so it hears the news.
3. The leaving node hands off every stream it holds and then holds none. It keeps passing
   requests on until you stop it.
4. When its `leader0_streams_leaving` is back at 0, stop it and take it out of your clients'
   `cluster.json`.

## What moves, and when

After each repair pass, a node that's no longer one of a stream's nodes **hands the stream
off**: it asks each of the stream's new nodes which batches they lack, sends them, and gives
the stream up only once every one of them holds all of it. Nothing is dropped while a copy is
missing. A node that gains streams also re-reads its peers' logs from the start, to pick up
batches no leaving node had. Before it records that it has settled, it follows every peer's log
once more, after every peer goes by the new list, so that a batch a peer accepted under the
old list isn't missed.

| Metric                           | What it says                                                    |
| -------------------------------- | --------------------------------------------------------------- |
| `leader0_placement_version`      | The list version this node goes by. Should match on every node. |
| `leader0_streams_leaving`        | Streams this node is handing off.                               |
| `leader0_streams_released_total` | Streams this node gave up after handing them off.               |
| `leader0_settle_waits_for{node}` | 1 for a peer still on an older list that this node waits for.   |

`leader0-node stored --cluster cluster.json` prints what each node holds, which is a quick way
to watch streams arrive.

**One change at a time.** `place` refuses a new list while more than one node hasn't settled
under the current one (followed every peer and handed off what it left). With two moves
overlapping, a takeover of an owned stream could number new events over acknowledged ones.
`--force` overrides this and says what it risks. Wait for the first move to finish instead.

## Replace a dead node

### In place: same id, empty disk

The simplest way to replace a node whose machine or disk is gone is a node with the **same id,
address and config, and an empty data directory**. It takes the control plane's state from the
others, and repair fetches every stream it holds from its peers.

```sh
# on the new machine: same host name, same config, empty /var/lib/leader0
systemctl enable --now leader0-node
# then, from your own machine, start a repair pass now rather than in a second
leader0-node repair --cluster cluster.json --node 1
```

On Kubernetes, delete the pod's volume claim and then the pod, so it comes back with an empty
volume:

```sh
kubectl delete pvc data-leader0-1 --wait=false
kubectl delete pod leader0-1
```

It's done when `/health` answers `ok` on the new node, `leader0-node stored` shows the same
streams for it as for the others, and `leader0_under_replicated_batches` is 0 on every node.
**Don't touch another node until then.** Until it has caught up, the cluster's third copy of
every batch isn't there yet, and with `control: true` the control plane rests on the other
two nodes.

With `control: true`, keep the id: the control plane's voters are the nodes in the configs,
and a node with a new id can't join them.

### Out of the list

Run `place` with a list that leaves the dead node out. The other nodes put its streams back
on `target_copies` nodes from their own copies. Add a replacement later as a new node with a
new `id`.

### Automatic replacement

With the control plane on, the cluster can do this itself:

```json
{
  "control": true,
  "replace_after_ms": 60000
}
```

Set both on **every** node. Then the control plane's leader probes every node each
`repair_interval_ms`. A node that missed the last three probes in a row, and hasn't answered
for `replace_after_ms`, is taken out of the list, and its streams go back onto
`target_copies` nodes.

The rules, each there to keep a replacement from making things worse:

- **One node at a time.** Exactly one node is gone, and every other node answered and has
  settled under the current list.
- **Never below the copy count.** The remaining nodes must span as many failure domains as a
  stream needs. A 3-node cluster is never cut to 2: a dead node there stays in the list until
  it's back or you act.
- **No flapping.** A replaced node that comes back is not put back. It hands off what it
  holds and stores nothing. Add it again with `place` when you trust it.
- **Only lists you gave.** The control plane only replaces nodes in a list from `place`
  (version 1 or above), never the lists in node configs. Run `place` once first.

`replace_after_ms` must be at least three times `repair_interval_ms` plus `rpc_timeout_ms`
(6 s with defaults), or the node refuses to start:

```text
Error: replace_after_ms 1000: at least 6000 (3 times repair_interval_ms and rpc_timeout_ms), or a node is replaced for missing fewer probes
```

The leader that replaced a node counts it in `leader0_nodes_replaced_total` and logs a
warning naming the node and the new list version.

:::caution
Don't run `place` while `replace_after_ms` is set. Your list and a replacement can be given
the same version, and the cluster ends up on only one of them. Remove `replace_after_ms`
(rolling restart), run `place`, then set it again.
:::

## Limits

- **No rebalancing by load or size.** Placement is a hash; streams move only when the list
  changes.
- **Hand-off is one batch per request.** Moving a large stream takes as long as that takes.
- **Every change looks at every stream** on every node, dormant ones included, and each change
  adds a full follow pass of the peers' logs, which lengthens a move at a million streams.
- **Owned streams wait.** A node new to an owned stream promises nothing to its owner until it has
  settled, so an owner's takeover can be refused while the stream moves.
- **Readers during a move:** a stream's new node answers before it holds all of the stream,
  like a node that restarted empty. A consumer is caught up only once no node has more.
- **A false positive costs margin.** A live node cut off from the leader longer than
  `replace_after_ms` is replaced like a dead one. Pick the grace with that in mind.
- **Voters don't change.** The control plane's voters are the configs' nodes. A dead voter is
  still a voter: of four voters, a second death leaves no leader, and nothing more is
  replaced.
- **Upgrade first.** Every node must run a version that knows the replace command before any
  node sets `replace_after_ms`.
- At most 32 nodes.

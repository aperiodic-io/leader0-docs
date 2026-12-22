---
title: Testing against a real node
description: Run your integration tests against real leader0 nodes, kill one mid-test, and check nothing is lost. Shell, Go and Rust setups.
sidebar:
  order: 8
---

There's no mock of leader0 to test against, and you don't need one: a node starts in
well under a second. This page shows three ways to get one into your tests, and a
test that kills a node halfway through.

:::note[Enterprise edition]
Tests that run several nodes, and the ones here that kill one and keep writing, need the clustered
node of the [Enterprise edition](/editions). The script below runs one open-source node by default.
:::

| Approach                                     | Needs                                  | Good for                             |
| -------------------------------------------- | -------------------------------------- | ------------------------------------ |
| `leader0-node init` + `serve` in a CI script | The `leader0-node` binary              | Any language, simplest               |
| Start nodes from your Go tests               | The binary, path in `LEADER0_NODE`     | Go tests that stop and start nodes   |
| Rust `testkit` feature                       | Docker on a Linux host, the node image | Rust tests that stop and start nodes |

All three start the nodes with `dedup_window_ms` set, because `init` leaves dedup off and you
probably want your tests to see what production sees.

## Get the binary

Each release has a Linux tarball with `leader0-node`, `leader0-<version>-x86_64-unknown-linux-gnu.tar.gz`
(and `aarch64`), on the [GitHub release](https://github.com/aperiodic-io/leader0/releases) with
its `SHA256SUMS`. Or build it once in CI and cache it:

```sh
git clone https://github.com/aperiodic-io/leader0
cd leader0
cargo build --release -p leader0-node --bin leader0-node
# -> target/release/leader0-node
```

## The simple way: a script around your tests

This script writes a node's config, turns dedup on, starts the node, waits until
it answers, runs whatever command you give it, then stops the node:

```sh
#!/usr/bin/env bash
set -euo pipefail
BIN=${LEADER0_NODE:-./target/release/leader0-node}

"$BIN" init --nodes 1 --dir node --base-port 17300 --segment-mb 64

# init leaves dedup off: turn it on
jq '.dedup_window_ms = 300000' node/node-0.json > node/tmp.json
mv node/tmp.json node/node-0.json

"$BIN" serve --config node/node-0.json > node/node-0.log 2>&1 &
trap "kill $!" EXIT

# wait until the node answers
until "$BIN" status --cluster node/cluster.json > /dev/null 2>&1; do sleep 0.2; done

export LEADER0_NODES=$(jq -r '.nodes | join(",")' node/cluster.json)
export LEADER0_TOKEN=$(jq -r .token node/cluster.json)
"$@"
```

```sh
./with-leader0.sh go test ./...
./with-leader0.sh cargo test
```

The node listens on port 17300 here (`--base-port`). `--segment-mb 64` keeps disk use
small: the default preallocates 1 GiB segments. Your tests read `LEADER0_NODES` (a comma-separated
list, one address here) and `LEADER0_TOKEN`; those two names are just this script's convention.

## Go: start nodes from your tests (Enterprise)

When a test needs to kill and restart nodes, start them from the test itself. This helper runs
`leader0-node init`, turns dedup on and starts each node, and skips the test when `LEADER0_NODE`
isn't set. Put it in a `_test.go` file:

```go
type testCluster struct {
	Token string   `json:"token"`
	Nodes []string `json:"nodes"`
	bin   string
	dir   string
	procs map[int]*exec.Cmd
}

// startCluster runs `leader0-node init` and starts every node.
// It skips the test when LEADER0_NODE is not set.
func startCluster(t *testing.T, basePort int) *testCluster {
	bin := os.Getenv("LEADER0_NODE")
	if bin == "" {
		t.Skip("set LEADER0_NODE to a leader0-node binary")
	}
	dir := t.TempDir()
	out, err := exec.Command(bin, "init", "--nodes", "3", "--dir", dir,
		"--base-port", fmt.Sprint(basePort), "--segment-mb", "8").CombinedOutput()
	if err != nil {
		t.Fatalf("init: %v: %s", err, out)
	}
	c := &testCluster{bin: bin, dir: dir, procs: map[int]*exec.Cmd{}}
	b, _ := os.ReadFile(filepath.Join(dir, "cluster.json"))
	if err := json.Unmarshal(b, c); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for i := range c.procs {
			c.kill(i)
		}
	})
	for i := range c.Nodes {
		c.turnOnDedup(t, i)
		c.start(t, i)
	}
	return c
}

// turnOnDedup sets dedup_window_ms in node i's config: init leaves dedup off.
func (c *testCluster) turnOnDedup(t *testing.T, i int) {
	path := filepath.Join(c.dir, fmt.Sprintf("node-%d.json", i))
	var cfg map[string]any
	b, _ := os.ReadFile(path)
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	cfg["dedup_window_ms"] = 300_000
	b, _ = json.Marshal(cfg)
	if err := os.WriteFile(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

// start runs node i and waits until it accepts connections.
func (c *testCluster) start(t *testing.T, i int) {
	cmd := exec.Command(c.bin, "serve", "--config", filepath.Join(c.dir, fmt.Sprintf("node-%d.json", i)))
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	c.procs[i] = cmd
	addr := strings.TrimPrefix(c.Nodes[i], "tcp://")
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if conn, err := net.Dial("tcp", addr); err == nil {
			conn.Close()
			return
		}
	}
	t.Fatalf("node %d did not start", i)
}

// kill stops node i with SIGKILL. Its data stays on disk for the next start.
func (c *testCluster) kill(i int) {
	if cmd := c.procs[i]; cmd != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		delete(c.procs, i)
	}
}
```

### A kill-a-node test

Write 100 trades, kill a node, write 100 more, and check all 200 come back:

```go
func TestTradesSurviveANodeKill(t *testing.T) {
	c := startCluster(t, 17100)
	ctx := context.Background()
	cl, err := leader0.Connect(c.Nodes, c.Token)
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()

	p := cl.Producer("test.trades", "collector-a")
	send := func(from, to int) {
		for i := from; i < to; i++ {
			p.Send(uint64(i), fmt.Appendf(nil, "trade-%d", i), []byte(`{}`))
		}
		if err := p.Sync(ctx); err != nil {
			t.Fatal(err)
		}
	}
	send(0, 100)
	c.kill(0)
	send(100, 200) // still acknowledged: two of three nodes are up

	r, err := cl.Consumer(ctx, "test.trades", "check", leader0.Beginning())
	if err != nil {
		t.Fatal(err)
	}
	got := 0
	for range 50 {
		events, err := r.Poll(ctx, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		if got += len(events); got == 200 {
			break
		}
	}
	if got != 200 {
		t.Fatalf("read %d trades, want 200", got)
	}
}
```

```sh
LEADER0_NODE=/path/to/leader0-node go test ./...
```

```text
=== RUN   TestTradesSurviveANodeKill
--- PASS: TestTradesSurviveANodeKill (0.20s)
```

Give each test its own base port if your tests run in parallel. Call `c.start(t, 0)` to bring the
node back; it repairs the batches it missed from its peers.

## Rust: the testkit feature

The Rust SDK can start nodes in Docker for you: one with `Options::nodes(1)`, or a cluster
(Enterprise). Turn on the `testkit` feature for tests:

```toml
[dev-dependencies]
leader0-client = { version = "0.9", features = ["testkit"] }
serde_json = "1"
tokio = { version = "1", features = ["full"] }
```

The same kill-a-node test:

```rust
use leader0_client::testkit::{Cluster, Options};
use leader0_client::{Client, Start};
use serde_json::json;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trades_survive_a_node_kill() {
    // Cluster::new blocks while docker starts the nodes: keep it off the async workers.
    let mut c = tokio::task::spawn_blocking(|| {
        Cluster::new(Options::nodes(3).set("dedup_window_ms", json!(300_000)))
    })
    .await
    .unwrap()
    .unwrap();
    let client = Client::connect(&c.nodes, &c.token).unwrap();

    let mut p = client.producer("test.trades", "collector-a");
    for i in 0..100u64 {
        p.send(i, format!("trade-{i}").as_bytes(), b"{}");
    }
    p.sync().await.unwrap();

    c.kill(0).unwrap(); // SIGKILL, data kept

    for i in 100..200u64 {
        p.send(i, format!("trade-{i}").as_bytes(), b"{}");
    }
    p.sync().await.unwrap(); // still acked: two of three nodes are up

    let mut r = client.consumer("test.trades", "check", Start::Beginning).await.unwrap();
    let mut got = 0;
    for _ in 0..50 {
        got += r.poll(1 << 20).await.unwrap().len();
        if got == 200 {
            break;
        }
    }
    assert_eq!(got, 200);

    tokio::task::spawn_blocking(move || c.start(0)).await.unwrap().unwrap();
}
```

What you can control:

| Call                     | Does                                                                           |
| ------------------------ | ------------------------------------------------------------------------------ |
| `Options::nodes(n)`      | A cluster of `n` nodes, all started                                            |
| `.up(&[0, 1])`           | Start only these nodes now; start the rest later with `c.start(i)`             |
| `.set(key, value)`       | Any node config field on every node (`dedup_window_ms`, `rpc_timeout_ms`, ...) |
| `.set_on(i, key, value)` | A config field on node `i` only                                                |
| `.stream(name, config)`  | A stream's config, such as `json!({"compacted": true})`                        |
| `c.start(i)`             | Start node `i` and return once it serves                                       |
| `c.stop(i)`              | SIGTERM, then SIGKILL after 10 s; data kept                                    |
| `c.kill(i)`              | SIGKILL now; data kept                                                         |
| `c.metric(i, series)`    | A Prometheus metric's value on node `i`                                        |
| `c.metrics(i)`           | Node `i`'s whole `/metrics` page                                               |
| `c.nodes`, `c.token`     | What to pass to `Client::connect`                                              |

The testkit's nodes have `dedup_window_ms` at 300000 unless you `.set` another value. The
containers are removed when the `Cluster` is dropped.

Requirements:

- `docker` on the `PATH`, and a **Linux** host: by default the nodes use the host's network, each
  on its own port.
- If your tests run inside a container on a docker network, set
  `LEADER0_TESTKIT_NETWORK=<network>`. The nodes join it and are reached by name.
- The nodes run the image named in `testkit::IMAGE`, `ghcr.io/aperiodic-io/leader0:0.9.0`: the
  release's image, the node build this client version was tested with. The tag is the
  client's version, so updating the client can pull a new image. Set `LEADER0_TESTKIT_IMAGE` to
  use another image, such as the Enterprise edition's for more than one node; it needs `sh` and `leader0-node` on its `PATH`.

:::note
If you can't pull the node image, use the script or the Go approach: they only need the binary.
:::

## What it does not do

- **Not a load test.** A cluster on one machine shares one disk and one set of cores. Use it to
  check behavior, not throughput. See the [benchmark repository](https://github.com/aperiodic-io/market-message-broker-benchmarks).
- **No network faults.** Killing a process isn't a partition or a slow disk. The testkit gives
  you each node's container name (`c.container(i)`) for `docker pause` and similar.
- **No Windows or macOS for the testkit**, because it uses the host's network. The script and
  Go approaches don't need Docker.

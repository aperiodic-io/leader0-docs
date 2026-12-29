---
title: One stream per agent session
description: Record each AI agent session in its own leader0 stream. Deduplicate retried steps, follow it from a browser, resume after a crash, and set retention and tokens per tenant.
---

Give every agent session its own stream and write each step to it as it happens. The stream is
the session's record: the UI follows it live, a restarted worker reads it to find where it was,
and you can replay it later.

The code on this page runs against the [quickstart](/quickstart)'s single node.

## Name the stream

`<tenant>/sessions/<session id>`, such as `acme/sessions/7f3a`. Retention, tokens and export all
select streams by prefix, so put the tenant first. A name is 1 to 255 bytes, and a stream exists
once something is written to it.

## Set up the node

Run this once. It turns on deduplication, gives two tenants their own tokens, sets how long
their sessions are kept and exports one tenant's to Parquet:

```sh
jq '.dedup_window_ms = 300000
  | .peer_token = "peer-secret"
  | .tokens = [{token: "acme-secret", prefixes: ["acme/"]},
               {token: "globex-secret", prefixes: ["globex/"]}]
  | .streams = {"acme/sessions/*": {retention_ms: 2592000000, export: true},
                "globex/sessions/*": {retention_ms: 604800000}}
  | .export = {url: "file:///data/cluster/lake", max_delay_ms: 5000}' \
  cluster/node-0.json > node.tmp && cat node.tmp > cluster/node-0.json && rm node.tmp
docker restart leader0
```

With the Linux binary, set `url` to `file://` and the full path of `cluster/lake`, then stop and
start the node. Use real secrets (`openssl rand -hex 32`). (`cat` rather than `mv` keeps the
config's owner-only mode.)

## What goes in an event

Each event has a time in microseconds, a dedup id and a payload of bytes. Write what you need to
rebuild the session: the model's messages, tool calls with their input, tool results, approvals.
Make the dedup id name the step (`1/call`, `1/result`), so a retry has the same id as the first
attempt. Save this as `record.py`:

```python
import json
import time

from leader0_client import sync

config = json.load(open("cluster/cluster.json"))
stream = "acme/sessions/7f3a"

steps = [
    ("1/call", {"type": "tool_call", "tool": "search", "input": {"q": "flights to Dublin"}}),
    ("1/result", {"type": "tool_result", "tool": "search", "output": "3 flights"}),
]

with sync.Client(config["nodes"], config["token"]) as client:
    producer = client.producer(stream, "agent")
    for step_id, step in steps + steps[1:]:  # the last step is sent twice, as a retry would
        producer.send(time.time_ns() // 1000, step_id.encode(), json.dumps(step).encode())
        producer.flush()
        producer.sync()

    reader = client.consumer(stream)
    while events := reader.poll():
        for event in events:
            print(event.key.decode(), event.payload.decode())
```

```text
1/call {"type": "tool_call", "tool": "search", "input": {"q": "flights to Dublin"}}
1/result {"type": "tool_result", "tool": "search", "output": "3 flights"}
```

Three sends, two events. Run it again and the output is the same. Ids are compared within one
stream, and only for the window you set (five minutes here): a retry that arrives later is stored
again. With no window, `1/result` is printed twice. See [Deduplication](/concepts/dedup).

Keep one producer open for a worker's whole run. Each new producer adds a writer log to the
stream, and the Python client refuses to read a stream with more than 4,096 of them. A batch
holds at most 8 MiB, so put large tool outputs in object storage and write a reference.

## Resume after a crash

A restarted worker reads its session to see what's recorded, then carries on:

```python
import json

from leader0_client import sync

config = json.load(open("cluster/cluster.json"))
with sync.Client(config["nodes"], config["token"]) as client:
    reader = client.consumer("acme/sessions/7f3a")
    done = []
    while events := reader.poll():
        done += [event.key.decode() for event in events]
    print("recorded so far:", done)
```

```text
recorded so far: ['1/call', '1/result']
```

leader0 records steps; it doesn't run them. A tool that ran just before the crash may have no
recorded result, so give side-effecting tools an idempotency key, such as the session and step id.

### Keep the old worker from writing

If a worker you took for dead may still be running, write the session as an **owned stream**.
`own` fences the previous owner:

```python
import json
import time

from leader0_client import OwnedEvent, OwnerRefused, sync

config = json.load(open("cluster/cluster.json"))
with sync.Client(config["nodes"], config["token"]) as client:
    old = client.own("acme/sessions/9c1e")  # the first worker
    old.append([OwnedEvent(time.time_ns() // 1000, b'{"step": 1}')])
    new = client.own("acme/sessions/9c1e")  # a second worker takes the session over
    try:
        old.append([OwnedEvent(time.time_ns() // 1000, b'{"step": 2, "from": "old"}')])
    except OwnerRefused as refused:
        print("old worker:", refused.reason)
    new.append([OwnedEvent(time.time_ns() // 1000, b'{"step": 2, "from": "new"}')])
    for event in new.read():
        print(event.seq, event.payload.decode())
```

```text
old worker: fenced
0 {"step": 1}
1 {"step": 2, "from": "new"}
```

Owned appends carry no dedup id. 0.9.0 doesn't stop a plain producer from writing to an owned
stream, so write a session one way or the other.

## Several readers

Each consumer group keeps its own position, so a UI, an evaluator and an archiver can each read
every step at their own pace. A group is a saved position, not a work queue: two processes in one
group both get every event. See [Reading](/concepts/reading).

## Follow a session in a browser

leader0 0.9 has no HTTP API, and a browser can't speak its protocol. Put your own backend in
between, where you also check who may see which session. This one uses only Python's standard
library and sends server-sent events. Save it as `sse.py`:

```python
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from leader0_client import Cursor, sync

config = json.load(open("cluster/cluster.json"))


class Steps(BaseHTTPRequestHandler):
    def do_GET(self):
        # Check here that this user may see this session.
        stream = "acme/sessions/" + self.path.removeprefix("/sessions/")
        saved = json.loads(self.headers.get("Last-Event-ID", "[]"))  # sent on reconnect
        cursor = Cursor(tuple(log) for log in saved)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        with sync.Client(config["nodes"], config["token"]) as client:
            with client.tail(stream, cursor) as tail:
                try:
                    while True:
                        for event in tail.next(timeout=15):
                            self.wfile.write(b"data: " + event.payload + b"\n\n")
                        self.wfile.write(f"id: {json.dumps(list(tail.cursor))}\n\n".encode())
                except BrokenPipeError:
                    pass  # the browser went away


ThreadingHTTPServer(("127.0.0.1", 8000), Steps).serve_forever()
```

```sh
python sse.py &
curl -N http://127.0.0.1:8000/sessions/7f3a
```

```text
data: {"type": "tool_call", "tool": "search", "input": {"q": "flights to Dublin"}}

id: [["agent", 1798581773140042212, 1]]

data: {"type": "tool_result", "tool": "search", "output": "3 flights"}

id: [["agent", 1798581773140042212, 2]]
```

In the page, `new EventSource("/sessions/7f3a")` receives each step. The `id` is the reader's
cursor, which the browser sends back when it reconnects, so it gets only what it hasn't seen.
The example holds one thread per viewer.

## Tokens per tenant

The tokens from the setup reach only their own prefix. The token in `cluster.json` still reaches
everything, so keep it to your own services.

```python
import time

from leader0_client import Refused, sync

with sync.Client(["tcp://127.0.0.1:7000"], "acme-secret") as client:
    for stream in ("acme/sessions/1", "globex/sessions/1"):
        producer = client.producer(stream, "agent")
        producer.send(time.time_ns() // 1000, b"1/call", b"{}")
        try:
            producer.flush()
            producer.sync()
            print(stream, "written")
        except Refused as refused:
            print(stream, "refused:", refused)
```

```text
acme/sessions/1 written
globex/sessions/1 refused: leader0: append refused (status 4)
```

A read outside the prefix fails with a `TransportError` that says `forbidden`. Changing tokens
takes a restart. See [TLS and tokens](/operate/security).

## Retention and deletion

A `streams` key ending in `*` covers every stream under that prefix. The setup keeps `acme`
sessions for 30 days and `globex` sessions for 7. To list a tenant's sessions, or delete one for
good when a user asks:

```python
import json

from leader0_client import sync

config = json.load(open("cluster/cluster.json"))
with sync.Client(config["nodes"], config["token"]) as client:
    print(client.streams("acme/sessions/"))
    client.delete("acme/sessions/1")
    print(client.streams("acme/sessions/"))
```

```text
['acme/sessions/1', 'acme/sessions/42', 'acme/sessions/7f3a', 'acme/sessions/9c1e']
['acme/sessions/42', 'acme/sessions/7f3a', 'acme/sessions/9c1e']
```

Session 42 is the quickstart's.

A delete takes a whole stream; you can't delete single events. See
[Retention and stream classes](/operate/retention).

## Export to Parquet

The setup writes `acme` sessions to a Delta Lake table of Parquet files, one row per event.
`max_delay_ms` is 5 seconds so you see files at once; the default is 5 minutes. After
`pip install duckdb`:

```python
import duckdb

duckdb.sql("INSTALL delta; LOAD delta")
duckdb.sql("SELECT stream, count(*) AS events FROM delta_scan('cluster/lake') GROUP BY stream ORDER BY stream").show()
```

```text
┌────────────────────┬────────┐
│       stream       │ events │
│      varchar       │ int64  │
├────────────────────┼────────┤
│ acme/sessions/42   │     20 │
│ acme/sessions/7f3a │      2 │
│ acme/sessions/9c1e │      2 │
└────────────────────┴────────┘
```

Read it as a Delta table: a plain Parquet glob also picks up files a delete has removed from the
table but not yet from disk. On a cluster, export also needs an object store. See
[Retention](/operate/retention#export-to-parquet-and-delta).

## What leader0 doesn't do

- **No HTTP or browser protocol** in 0.9. You write the backend, as above.
- **No adapters for agent frameworks.** You call the SDK where your agent takes a step. The SDKs
  are Python, Rust, Go, C and C++, plus TypeScript built from source.
- **It isn't a workflow engine.** It doesn't schedule, retry or re-run your agent.
- **It doesn't query inside events.** To search across sessions, export them.

[Is leader0 a good fit?](/fit) says when another tool is the better pick.

// A made-up notes folder for the mockups. Nothing here is Robert's: the
// projects (tidepool, a cache server, and harbor, a deploy tool), the
// conversations, and the numbers are invented.
window.NOTES = [
  {
    path: "inbox.org",
    changed: "12 min ago",
    text: `#+title: Inbox

* How does the replay tool pick its speed?
:PROPERTIES:
:ID:         replay-speed-h4j6k
:AMA_SOURCE: ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c
:AMA_RANGE:  114-188
:AMA_FROM:   reply at 14:12 · cache eviction
:END:
It said that 1.0 is real time, but the trace has gaps of several minutes. Does it sleep through them?

* DONE Check that the deploy check reads the new config
CLOSED: [2026-12-04 Fri 18:20]
:PROPERTIES:
:ID:         deploy-config-l8m2n
:AMA_SOURCE: ama:storm:deploy-check-m2q7w#9120.0.mx6f8a1b
:AMA_FROM:   reply at 17:55 · deploy check
:END:
It does, since version 0.9.

* Ideas for the latency report
- compare the median and the 99th percentile per region
- one chart per week, not per day
- leave out the week of the outage
`,
  },
  {
    path: "projects/tidepool.org",
    changed: "1 h ago",
    text: `#+title: Tidepool
#+filetags: :tidepool:

* Eviction
** Follow-ups from the eviction work
:PROPERTIES:
:ID:         followups-eviction-a1s2d
:AMA_SOURCE: ama:storm:cache-eviction-k3p9x#70233.0.mx7p4g5h
:AMA_RANGE:  42-332
:AMA_FROM:   reply at 15:02 · cache eviction
:END:
- [ ] The replication link has a queue without a limit
- [ ] No metric counts the evictions per second
- [X] The timer drifts under load

** Client timeouts
:PROPERTIES:
:ID:         client-timeouts-r5t1y
:END:
Our clients give up after 50 ms and try the next server. So a server that answers late does more harm than one that answers with an error.

* Tests
** TODO The replication test fails one run in thirty                 :flaky:
:PROPERTIES:
:ID:         flaky-replication-z9x8c
:AMA_SOURCE: ama:storm:flaky-hunt-t8r4n#15502.0.mx5d2k7m
:AMA_FROM:   reply at 11:40 · flaky test hunt
:END:
The follower reads before the leader has flushed its write. The test waits 20 ms, which is enough on a quiet machine only.

** NEXT Run the replay tests in CI                                    :ci:
They take four minutes, so they should run on the main branch only.

* Background
Tidepool is a cache server that keeps its data in memory and evicts the keys that were read least recently. It speaks a text protocol on port 7700.

- *key*: a name of up to 250 bytes
- *value*: up to 64 MB of bytes
- *limit*: the memory that the values may take, set with =maxmemory=
`,
  },
  {
    path: "projects/harbor.org",
    changed: "yesterday",
    text: `#+title: Harbor
#+filetags: :harbor:

* Deploys
** WAIT A deploy should stop when the health check fails twice
:PROPERTIES:
:ID:         deploy-stop-c3v5b
:AMA_SOURCE: ama:storm:deploy-check-m2q7w#22871.0.mx6h1d9e
:AMA_RANGE:  40-310
:AMA_FROM:   reply at 18:10 · deploy check
:END:
Today it goes on to the next host. The agent proposed a limit of two failures per deploy. I am waiting for the numbers of last month.

** Hosts
| Host    | Region | Role     |
|---------+--------+----------|
| pier-1  | fra    | leader   |
| pier-2  | fra    | follower |
| quay-1  | iad    | follower |

* Ideas
- a dry run that prints the plan and changes nothing
- a lock per host, so that two deploys cannot meet
`,
  },
  {
    path: "reports/eviction-report.org",
    changed: "2 h ago",
    text: `#+title: Eviction under memory pressure
#+filetags: :tidepool:report:

* Summary
:PROPERTIES:
:ID:         eviction-summary-q2w8e
:AMA_SOURCE: ama:storm:cache-eviction-k3p9x#48213.0.mx7k2p1a
:AMA_RANGE:  0-267
:AMA_FROM:   reply at 14:02 · cache eviction
:END:
Tidepool evicts too late when memory fills quickly. Under a burst of large values, the server passes its limit by up to *18 percent* before the first eviction runs. The cause is the schedule, not the policy: the policy picks good victims, but it runs only every 100 ms.

This report measures the overshoot, compares three fixes, and recommends one. The short version: evict on the write path when the limit is near, and keep the timer as a safety net.

* Background
** How eviction works today
The server keeps an approximate count of the bytes in use. A timer wakes every 100 ms and compares that count with =maxmemory=. If the count is higher, it samples 16 keys and evicts the one that was read least recently. It repeats until the count is under the limit or 5 ms have passed.

Two properties of this design matter here:

- The timer is the /only/ caller of the eviction loop.
- A write never waits for memory, so a client can add data faster than the loop frees it.

** What a burst looks like
A burst in our traces is a client that writes values of 1 to 4 MB for a few seconds. It is usually a batch job that warms the cache. The largest burst of last month wrote 2.1 GB in 9 seconds.

| Trace      | Duration | Written | Peak over the limit |
|------------+----------+---------+---------------------|
| batch-warm | 9 s      | 2.1 GB  | 18 %                |
| reindex    | 31 s     | 3.4 GB  | 11 %                |
| normal day | 24 h     | 41 GB   | 0.3 %               |

* Measurements
** Setup
All runs use one server with a limit of 4 GB on a machine with 16 GB, so that an overshoot never reaches the swap. Each run replays a trace three times, and the table gives the worst of the three.

#+begin_src sh
tidepool-server --maxmemory 4gb --eviction lru-sample &
tidepool-replay --trace traces/batch-warm.bin --speed 1.0 --repeat 3
#+end_src

** Results
The overshoot grows with the write rate and does not depend on the number of keys. At 230 MB per second the server passes the limit by 720 MB before the timer fires again.

- [X] Replay batch-warm at single, double, and fourfold speed
- [X] Replay reindex at single speed
- [ ] Replay with 64 clients in place of 8
- [ ] Measure how long a read takes during a burst

#+begin_quote
The policy is fine. The schedule is the problem.
#+end_quote

* Three fixes
** A shorter timer
A timer that runs every 10 ms cuts the overshoot to about 2 percent. It also costs 3 percent of a core on an idle server, since each run samples keys even when nothing changed.

** Eviction on the write path
A write that brings the count within 2 percent of the limit runs the eviction loop itself, before it stores its value. The overshoot then stays under 0.5 percent in every trace. The cost is latency: such a write takes up to 5 ms longer.

** Back pressure
The server could delay its answer to a write while memory is over the limit. That keeps the memory exact, but a slow client then holds its connection, and our clients give up after 50 ms. See [[id:client-timeouts-r5t1y][the note on client timeouts]].

* Recommendation
Evict on the write path, and keep the 100 ms timer as it is. The timer then only handles what expiry frees late. The change is small: one call in =handle_set= and one in =handle_append=.

** TODO Write the patch                                            :tidepool:
:PROPERTIES:
:ID:         write-the-patch-u7i3o
:AMA_SOURCE: ama:storm:cache-eviction-k3p9x#61877.0.mx7m9c4d
:AMA_FROM:   reply at 14:31 · cache eviction
:END:
- [ ] Call the eviction loop from =handle_set= when the count is near the limit
- [ ] The same in =handle_append=
- [ ] A test that replays batch-warm and fails over 1 percent

** Open questions
Should the margin of 2 percent be a setting? I would start with a constant. The agent's view is in [[ama:storm:cache-eviction-k3p9x#63012.0.mx7n1e8f][its reply at 14:35]].

* Appendix: the trace format
A trace is a file of records, one per command. Each record holds the time since the start in microseconds, the command, the key, and the length of the value. The values themselves are not in the file: the replay tool writes bytes of the right length.

- =SET= and =APPEND= carry a length.
- =GET= and =DEL= carry none.
- A record is 24 bytes plus the key.

The replay tool reads the whole file into memory first, so a trace of a day needs about 6 GB. A streaming reader would fix that, and nobody has needed it yet.
`,
  },
  {
    path: "reports/q4-latency.org",
    changed: "3 days ago",
    text: `#+title: Read latency in the fourth quarter
#+filetags: :tidepool:report:

* Summary
Reads got slower in two of three regions. The median is unchanged, and the slow tail grew.

| Region | Median | 99th percentile | Change |
|--------+--------+-----------------+--------|
| fra    | 0.4 ms | 3.1 ms          | +0.9   |
| iad    | 0.5 ms | 2.2 ms          | +0.1   |
| sin    | 0.6 ms | 6.8 ms          | +2.4   |

* Causes
** The larger values in sin
The batch jobs in sin write values of up to 4 MB since October, and a read behind such a write waits for it.

** The outage of week 46
One follower in fra served reads from a cold cache for two days.
`,
  },
  {
    path: "agents/tidepool/ama.org",
    changed: "40 min ago",
    text: `#+title: tidepool: the agents' notes
#+ama_project: github.com/acme/tidepool

* Run the replay tests one at a time: they share port 7700
:PROPERTIES:
:ID:         replay-port-d5f7g
:AMA_SOURCE: ama:storm:flaky-hunt-t8r4n
:AMA_FROM:   flaky test hunt
:END:
Two replays at once fail with "address in use", and the error names no port.

* The eviction loop must never run inside a transaction
:PROPERTIES:
:ID:         eviction-transaction-j2k4l
:AMA_SOURCE: ama:storm:cache-eviction-k3p9x
:AMA_FROM:   cache eviction
:END:
A transaction holds the keys that it read. An eviction of one of them makes the commit fail with a message about a missing key.

* The large traces are not in git: fetch them with make traces
:PROPERTIES:
:ID:         large-traces-p9o8i
:AMA_SOURCE: ama:storm:cache-eviction-k3p9x
:AMA_FROM:   cache eviction
:END:
They are 2 to 6 GB each. The small ones in traces/small/ are enough for the unit tests.
`,
  },
  {
    path: "agents/harbor/ama.org",
    changed: "yesterday",
    text: `#+title: harbor: the agents' notes
#+ama_project: github.com/acme/harbor

* A deploy to quay-1 needs the VPN: its health check times out without it
:PROPERTIES:
:ID:         quay-vpn-w3e5r
:AMA_SOURCE: ama:storm:deploy-check-m2q7w
:AMA_FROM:   deploy check
:END:
The error says "health check failed", not that the host is unreachable.

* The config's schema is checked only at start, not at reload
A reload with a wrong key keeps the old config and logs one line.
`,
  },
  {
    path: "journal.org",
    changed: "today",
    text: `#+title: Journal

* 2026-12-05 Saturday
Read the eviction report again. The write path fix looks right, and the patch is small.

* 2026-12-04 Friday
The deploy check found the missing config key. Asked for the numbers of last month.

* 2026-12-03 Wednesday
Started the hunt for the flaky replication test.
`,
  },
];

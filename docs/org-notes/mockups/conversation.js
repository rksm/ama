// A made-up conversation for the mockups, the one that the notes of data.js
// are tied to. A block's text is a small Markdown: paragraphs, lists of "- "
// lines, **bold**, and `code`.
window.CONVERSATION = {
  machine: "storm",
  id: "cache-eviction-k3p9x",
  name: "cache eviction",
  blocks: [
    {
      at: "47102.0.mx7j8n0z",
      who: "you",
      time: "13:58",
      text: "Tidepool passes its memory limit when a batch job warms the cache. Find out why, and measure by how much.",
    },
    {
      at: "48213.0.mx7k2p1a",
      who: "agent",
      time: "14:02",
      text: [
        "Tidepool evicts too late when memory fills quickly. Under a burst of large values, the server passes its limit by up to **18 percent** before the first eviction runs. The cause is the schedule, not the policy: the policy picks good victims, but it runs only every 100 ms.",
        "I replayed three traces against a server with a limit of 4 GB:",
        "- batch-warm: 2.1 GB in 9 s, 18 percent over the limit\n- reindex: 3.4 GB in 31 s, 11 percent over\n- a normal day: 41 GB in 24 h, 0.3 percent over",
        "The overshoot grows with the write rate and does not depend on the number of keys.",
      ].join("\n\n"),
    },
    {
      at: "51120.0.mx7l0a9y",
      who: "you",
      time: "14:10",
      text: "How did you replay them? I want to run that myself.",
    },
    {
      at: "52040.0.mx7l3b2c",
      who: "agent",
      time: "14:12",
      text: [
        "With the replay tool in `tools/replay`. It reads a trace and sends each command at the time that the trace gives it:",
        "- `--speed 1.0` is real time, and `--speed 2.0` sends the commands twice as fast\n- `--repeat 3` runs the trace three times",
        "The values are not in the trace. The tool writes bytes of the right length, so a trace of a day is small on disk and still needs about 6 GB of memory while it runs.",
      ].join("\n\n"),
    },
    {
      at: "60410.0.mx7m5t3s",
      who: "you",
      time: "14:28",
      text: "What are the options to fix it?",
    },
    {
      at: "61877.0.mx7m9c4d",
      who: "agent",
      time: "14:31",
      text: [
        "Three fixes would work:",
        "- A shorter timer. Every 10 ms cuts the overshoot to about 2 percent, and costs 3 percent of a core on an idle server.\n- Eviction on the write path. A write that brings the count within 2 percent of the limit runs the eviction loop itself. The overshoot stays under 0.5 percent, and such a write takes up to 5 ms longer.\n- Back pressure. The server delays its answer while memory is over the limit. That keeps the memory exact, but our clients give up after 50 ms.",
        "I recommend the second one, with the timer kept as it is. The change is small: one call in `handle_set` and one in `handle_append`.",
      ].join("\n\n"),
    },
    {
      at: "62650.0.mx7n0b6c",
      who: "you",
      time: "14:33",
      text: "Should the margin of 2 percent be a setting?",
    },
    {
      at: "63012.0.mx7n1e8f",
      who: "agent",
      time: "14:35",
      text: "I would start with a constant. A setting needs a name, a default, a check, and a line in the docs, and nobody has asked for another value yet. If a deployment needs one later, the constant becomes the default of the setting.",
    },
    {
      at: "69800.0.mx7p2f1g",
      who: "you",
      time: "14:58",
      text: "Anything else you found on the way?",
    },
    {
      at: "70233.0.mx7p4g5h",
      who: "agent",
      time: "15:02",
      text: [
        "Three things that are not part of the fix:",
        "- The replication link has a queue without a limit. A slow follower lets it grow until the leader runs out of memory.\n- No metric counts the evictions per second, so a dashboard cannot show an eviction storm.\n- The timer drifts under load: at 90 percent CPU it fires every 130 ms, not every 100 ms.",
        "I also wrote two notes for the next agent: the eviction loop must never run inside a transaction, and the large traces are not in git.",
      ].join("\n\n"),
    },
  ],
};

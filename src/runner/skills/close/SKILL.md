---
name: close
description: Close yourself, the agent that all-my-agents runs, at the end of this turn. Use when the user asks you to close, to close yourself, or to end your session, now or once your work is done.
---

# Close yourself

You run as an agent of all-my-agents (`ama`), in a runner of your own. A close ends your harness and your runner. The dashboard then lists you under Recently closed, and Robert can resume you there, with your conversation.

1. Do the rest of the user's request first, such as a commit or a report.
2. Close with your shell tool:

   ```sh
   ama agent close "$AMA_AGENT"
   ```

   Its answer holds `"atTurnEnd": true`: the runner closes once this turn ends, so your turn and your last reply stay whole.
3. End the turn with a short reply: what you did, and that you close now. Start no more tool calls. Your background tasks, such as a shell or a server, end with you.

Close only yourself, and only when the user or your task asks for it. To close a worker that you started, follow the skill `spawn`.

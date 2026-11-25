// Quote into prompt: the conversation page's > puts the text that Robert
// selected in a block, or else the whole selected block, into an agent's
// draft, with a link back to the block (BRIEF.org, "Agent conversation
// page"). The link is an agent link to the block (agent-links.ts), so a click
// on it in the sent prompt opens the source conversation at the block, also
// after the source agent closed. No DOM code here.

/** A quote: where it comes from, and its exact text. */
export interface Quote {
  /** The source agent's name, as the link's text. */
  source: string;
  /** The agent link to the block (blockLink in agent-links.ts). */
  link: string;
  /** What the block is, such as "reply at 12:34". */
  what: string;
  text: string;
}

/**
 * The quote as Markdown: a line that names the source agent and links the
 * block, and the text in a fence, which keeps it exact: its blank lines,
 * spaces, and indentation all stay. Only a line break before the closing
 * fence comes in, where the text ends without one. The fence is longer
 * than every run of backticks in the text. A blank line ends the quote, so
 * the cursor at its end starts Robert's own words.
 */
export function quoteText({ source, link, what, text }: Quote): string {
  let longest = 2;
  for (const run of text.matchAll(/`+/g))
    longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(longest + 1);
  const end = text.endsWith("\n") ? "" : "\n";
  const name = source.replace(/[[\]\\]/g, "\\$&");
  return `From [${name}](${link}), ${what}:\n\n${fence}\n${text}${end}${fence}\n\n`;
}

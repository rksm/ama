---
name: show
description: Show a picture, chart, diagram, table, mockup, or any HTML page with its own scripts and styles inside your conversation on the all-my-agents dashboard. Use when the user asks to see something visual, or when a picture or a small interactive page would make your answer clearer than text. Prefer it to other skills that show a visual in a chat, such as moshi-visuals, to writing an HTML file or a picture for the user to open, and to publishing one: do those only when the user asks for them.
argument-hint: "[file]"
---

# Show a page or a picture in the conversation

You run as an agent of all-my-agents (`ama`). Robert reads your conversation on the dashboard's conversation page. `ama show` puts an HTML page or a picture into that page, at the place of the command. He sees it between your tool calls and your reply. It works the same in Claude Code, Codex, and Pi, and on every machine of the dashboard.

## Show it

1. Write the page or the picture to a file, such as `/tmp/report/index.html` or `plot.png`.
2. Run it with your shell tool:

   ```sh
   ama show /tmp/report/index.html --title "Test times by suite"
   ```

   `--title` is optional. Without it, the page's `<title>` or the file's name is the title.
3. Check the output. Its last line is the marker that the conversation page shows, such as `ama-artifact: quiet-otter-k7m2x/3f2a9c1e5b7d4a60 Test times by suite`. Lines that start with `warning:` name files that did not go into the page. Fix them and run `ama show` again.
4. In your reply, refer to what you showed. Do not paste the page's HTML into the reply.

A run again with a changed file shows a new artifact below the new command. The earlier one stays where it was.

## What a page can do

- **Pictures:** `ama show plot.png` shows a PNG, JPEG, GIF, WebP, SVG, or AVIF file as it is.
- **Local files:** each local file that the page names goes into it: the `src` of an `<img>`, `<script>`, `<video>`, `<audio>`, or `<source>`, the `href` of a `<link>`, such as a stylesheet, and each CSS `url()`, also in a linked stylesheet. A path counts from the HTML file's folder, or is absolute, or starts with `~/`. The page then needs no file, so it shows on any machine and still shows after the files moved or went.
- **Scripts and styles:** inline `<script>` and `<style>`, and those from local files, run. A module script that imports other files does not work: bundle it into one file first.
- **Network:** the page may load scripts, styles, images, fonts, and media from `https` URLs, such as a CDN's, and `fetch` from them when the server allows it with CORS. Plain `http` URLs do not load, so neither do services on `localhost`, and `ama show` warns about each. Forms send nowhere. Each time Robert views the page, its remote files load again: for a page that must last, download them and name the files instead.
- **Isolation:** the page runs in a sandbox with an origin of its own. It cannot read the dashboard, its storage, or other pages, and its requests to the dashboard change nothing. `localStorage` and cookies do not work there. A link opens in a new tab.
- **Size:** the frame grows with the page, up to most of the window, and then scrolls inside. Let the content set the height. A height in `vh` follows the frame, so do not make the page as tall as `100vh` plus anything. The column is about 680 px wide: design for that width, and let wider content scroll. The block's Open link shows the page in a tab of its own.
- **Colors:** a picture shows on the dashboard's background. A page without its own colors shows on a white page. To follow the dashboard's light and dark theme, put `<meta name="color-scheme" content="light dark">` into its head and use `@media (prefers-color-scheme: dark)`.
- **Limit:** a page may take 16 MB with its files in it.

## Where it stays

`ama show` saves the page in your agent's folder on your machine. The conversation page shows it again whenever it shows the conversation, also after you closed, until Robert forgets the closed agent. Only an agent that ama runs can show a page: `ama show` needs `$AMA_AGENT`, which your runner sets.

In Codex's sandboxed modes, such as `workspace-write`, the sandbox may refuse the write into the agent's folder. Ask for the approval that Codex offers then.

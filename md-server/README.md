# md-server

Shows Markdown files from your computer in a web browser, as **rich text** or **plain text**. It is one small web server that keeps running; you add and remove files from the command line, and each file gets its own link. Open the link on the same computer, or from another device over a tunnel or VPN.

Needs Node.js 18+. No dependencies and nothing to install. It uses the libraries and styles of the [Markdown Viewer](../markdown-viewer/index.html) in this repo, so keep the two folders side by side.

## Use it

```sh
node serve.mjs open notes/plan.md
```

This starts the server in the background if it isn't running, and prints the link, for example `http://127.0.0.1:8098/d/plan`.

| Command | What it does |
|---|---|
| `open FILE...` | Show a file and print its link. Starts the server if needed. |
| `close NAME...` | Stop showing a document. `NAME` is the last part of its link. |
| `list` | List the documents being shown. |
| `start` | Start the server in the background. |
| `serve` | Run the server in this terminal (Ctrl+C stops it). |
| `stop` | Stop the server. |

| Option | Meaning |
|---|---|
| `--port N` | Port to listen on (default 8098, or the one last used). |
| `--host ADDR` | Address to listen on (default `127.0.0.1`, this computer only). |
| `--name NAME` | With `open`: the name to use in the link (default: the file name). |
| `--home DIR` | Where the list of documents and the log are kept (default `~/.md-server`, or `MD_SERVER_HOME`). |

## Pages

| Address | Shows |
|---|---|
| `/` | The documents that are open, newest first, with a filter box. |
| `/latest` | The document opened most recently. A good bookmark. |
| `/d/NAME` | One document. **Rich** and **Plain** switch the view; `?view=plain` or `?view=rich` picks one in the link. |
| `/d/NAME/raw` | The file itself, as plain text. |

On a document page:

- **Rich** shows the formatted document: tables, task lists, highlighted code, Mermaid diagrams and LaTeX math.
- **Plain** shows the Markdown exactly as written. Wrapping can be turned off in the **⋯** menu.
- **Copy** puts what you are looking at on the clipboard in one click: the formatted document in Rich (ready to paste into an email or a document), the Markdown text in Plain.
- The **⋯** menu has the theme and a contents list of the headings.
- The page reloads by itself a few seconds after the file changes, and keeps your place.
- Pictures stored next to the Markdown file (or in a folder below it) are shown.

## Reading from another device

The server listens on `127.0.0.1`, so only this computer can reach it. Two ways to read from a tablet or phone:

- **SSH tunnel (recommended):** forward the port from the device, for example `ssh -L 8098:127.0.0.1:8098 you@your-computer`, then open `http://127.0.0.1:8098/` on the device.
- **VPN or home network:** start the server with `--host` set to the computer's VPN or network address (or `0.0.0.0` for all of them). Anyone who can reach that address and port can read the open documents, so do this only on a network you trust.

## What it will and won't serve

- Only files you opened with `open`, plus pictures in the same folder as an opened file. Nothing else on the disk.
- Changing the list needs a token kept in `~/.md-server/state.json`, which only your user can read. A web page cannot open or close documents.
- Markdown is sanitized before it is shown, and pages run only this server's own scripts.
- When listening on `127.0.0.1` it answers only to `127.0.0.1` or `localhost` in the address bar.
- Files over 5 MB are refused.

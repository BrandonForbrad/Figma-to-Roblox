# Figma to Roblox - Local Proxy

A small, self-contained Node.js server that the Figma to Roblox plugin can
upload images through, instead of going via the public proxy at
`figma-to-roblox-proxy.onrender.com`.

Useful when:

- The public proxy is rate-limited, cold-starting, or crashing.
- You want uploads to go straight from your machine to Roblox.
- You're debugging an upload issue and want to see exactly what's being sent.

## Requirements

- Node.js **18 or newer** (needed for native `fetch` and `FormData`).
- A Roblox **Open Cloud API key** with the `asset:write` scope.
- The plugin's `User/Group Id` and `Uploader Type` fields filled in.

## Install & run

From this directory:

```powershell
npm install
npm start
```

You should see:

```
Figma to Roblox local proxy listening on http://localhost:10582
Enable "Use Localhost Proxy" in the plugin to route uploads here.
```

Then in the plugin's settings panel, tick **Use Localhost Proxy** and run an
export as normal.

Use `npm run dev` instead of `npm start` if you want auto-restart on file
changes (uses `node --watch`, no extra dependencies).

## What it does

For each request the plugin sends, the proxy:

1. Parses the batch from the request body.
2. Uploads each image to the Roblox Open Cloud Assets API
   (`POST /assets/v1/assets`) as a `Decal`, using your API key from the `k`
   header.
3. Polls the resulting operation until Roblox returns a final asset id (or
   25 s pass, in which case it returns `b:op-<id>` so the plugin can save the
   operation for later).
4. Writes one response line per image, in the same order as the input:
   - `b:<assetId>` &mdash; success
   - `s:<status code + brief>` &mdash; Roblox returned a non-2xx
   - `e:<message>` &mdash; network or proxy-side error for that one image

Each image is uploaded inside its own `try/catch`, so a single bad image
cannot fail the whole batch, and process-level `uncaughtException` /
`unhandledRejection` handlers keep the server alive even if something
unexpected throws.

## Configuration

| Env var | Default | Description                       |
| ------- | ------- | --------------------------------- |
| `PORT`  | `10582` | Port the HTTP server binds to.    |

The port must match what the plugin uses (`localhost:10582`), so don't change
this unless you're also editing the plugin.

## Troubleshooting

- **`401`/`403` in responses** &mdash; your API key is missing the
  `asset:write` scope, or doesn't include the chosen user/group as an
  allowed creator. Check the key's settings on the Roblox Creator Dashboard.
- **`s:429` in responses** &mdash; Roblox is rate-limiting your key. Wait a
  minute and retry. The plugin's chunked uploader already paces requests but
  Roblox's per-key limit is fairly tight on new accounts.
- **All responses are `e:fetch to Roblox failed`** &mdash; your machine
  can't reach `apis.roblox.com`. Check your network / firewall.
- **The proxy itself crashes** &mdash; please open an issue with the full
  stderr output; the `uncaughtException` handler is supposed to prevent this.

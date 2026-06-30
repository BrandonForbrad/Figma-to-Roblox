// Figma to Roblox - Local image upload proxy
//
// This is a drop-in replacement for the public proxy used by the Figma to
// Roblox plugin. It listens on the same port (10582) and speaks the same
// request/response format, so the plugin's existing "Use Localhost Proxy"
// checkbox just works once this server is running.
//
// Wire format (so you don't have to read the plugin to understand this):
//
//   POST /
//   Headers:
//     k: <Roblox Open Cloud API key>
//     Content-Type: application/json
//   Body:
//     [
//       <uploaderId: number>,        // user id or group id
//       <isGroup: 0 | 1>,            // 0 = user, 1 = group
//       [                            // images
//         ["name.png", [<byte>, <byte>, ...]],
//         ["name.jpg", [<byte>, <byte>, ...]],
//         ...
//       ]
//     ]
//
// Response (text/plain, one line per image, IN INPUT ORDER):
//   b:<assetId>               // success
//   b:op-<operationId>        // success but Roblox hasn't moderated yet; the
//                              // plugin will remember the op id for later
//   s:<status code + brief>   // Roblox returned a non-2xx
//   e:<message>               // proxy-level / network error for this image
//
// Process-level uncaught exceptions/rejections are caught and logged so a
// single bad image cannot kill the server.

const express = require("express");
const cors = require("cors");

const PORT = parseInt(process.env.PORT, 10) || 10582;
const ROBLOX_OPEN_CLOUD = "https://apis.roblox.com/assets/v1";

// How long to poll a single image's operation before bailing out and returning
// "b:op-<id>" so the plugin can save it for later. Roblox moderation can take
// a while; 25s is a reasonable per-image ceiling.
const POLL_INTERVAL_MS = 800;
const POLL_TIMEOUT_MS = 25_000;

// Max JSON body size we'll accept. Each PNG byte becomes 2-4 characters when
// serialised as a JSON number array, so 100 MB of JSON ~= 25-50 MB of image
// data, which is plenty for typical Figma exports.
const MAX_BODY = "100mb";

const app = express();
app.use(cors());
app.use(express.json({ limit: MAX_BODY }));

// Translate body-parser errors (malformed JSON, body too large, etc.) into a
// plain-text "e:" line so the plugin's response parser stays happy instead of
// getting Express's default HTML 400 page.
app.use((err, req, res, next) => {
    if (!err) return next();
    const status = err.status || err.statusCode || 500;
    console.error(`[parser-error ${status}] ${err.type || err.name}: ${err.message}`);
    res.type("text/plain").status(status).send(`e:${err.type || err.name || "request error"}: ${err.message}\n`);
});

function mimeFromName(name) {
    const ext = (String(name || "").split(".").pop() || "").toLowerCase();
    switch (ext) {
        case "png": return "image/png";
        case "jpg":
        case "jpeg": return "image/jpeg";
        case "bmp": return "image/bmp";
        case "gif": return "image/gif";
        case "tga": return "image/x-tga";
        default: return "application/octet-stream";
    }
}

function bytesToBuffer(bytes) {
    if (Buffer.isBuffer(bytes)) return bytes;
    // Allow base64 strings as a future-friendly alternative to JSON number
    // arrays (massively smaller request bodies). The plugin currently sends
    // number arrays, but supporting both costs nothing.
    if (typeof bytes === "string") return Buffer.from(bytes, "base64");
    if (Array.isArray(bytes)) return Buffer.from(bytes);
    if (bytes && typeof bytes.length === "number") return Buffer.from(bytes);
    throw new Error("unsupported image bytes payload (expected array, buffer, or base64 string)");
}

function truncate(str, n) {
    if (typeof str !== "string") str = String(str);
    str = str.replace(/\s+/g, " ").trim();
    return str.length > n ? str.slice(0, n - 1) + "\u2026" : str;
}

// Turn a Roblox HTTP error response into a single "s:" line for the plugin.
// Detects a few common cases (PERMISSION_DENIED user/group mismatch, missing
// scope, bad key, rate limit) and rewrites them into actionable hints so the
// plugin's toast tells the user *what to do*, not just what Roblox said.
function formatRobloxHttpError(status, statusText, rawBody, uploaderId, isGroup) {
    let parsed = null;
    try { parsed = JSON.parse(rawBody); } catch { /* not JSON */ }

    // Roblox returns errors in a few different shapes; flatten them.
    let code = (parsed && (parsed.code || parsed.error)) || "";
    let message = (parsed && parsed.message) || "";
    if (!message && parsed && Array.isArray(parsed.errors) && parsed.errors[0]) {
        message = parsed.errors[0].message || "";
        code = code || parsed.errors[0].code || "";
    }
    if (typeof code !== "string") code = String(code);

    const lower = (code + " " + message + " " + (statusText || "")).toLowerCase();
    const target = `${isGroup ? "group" : "user"} ${uploaderId}`;

    // "User X is unauthorized to create an Decal asset as User Y" - the
    // single most common foot-gun: the API key's owner doesn't match the
    // UploaderId. Pull X out of the message so the user knows which id to use.
    const mismatch = message.match(/User\s+(\d+)\s+is unauthorized to create.*?as\s+(?:User|Group)\s+(\d+)/i);
    if (mismatch) {
        const keyOwnerId = mismatch[1];
        const attemptedId = mismatch[2];
        return `s:${status} PERMISSION_DENIED - your Cloud API key belongs to user ${keyOwnerId} but UploaderId is set to ${attemptedId}. Change UploaderId to ${keyOwnerId} (or pick a group you have rights in and set Uploader Type to "group").`;
    }

    if (status === 401 || /invalid api key|unauthorized/i.test(lower)) {
        return `s:${status} - Cloud API key was rejected ("${truncate(message || statusText || "Unauthorized", 120)}"). Re-check the key and that it has the asset:write scope.`;
    }

    if (status === 403 && /permission|scope|insufficient/i.test(lower)) {
        return `s:${status} ${code || "PERMISSION_DENIED"} - the API key can't create assets for ${target}. ` +
            (isGroup
                ? "Make sure the key's owner has 'Manage assets' permission in that group and the key's asset:write scope includes the group."
                : "Set UploaderId to the user who created the API key.") +
            (message ? ` Roblox said: ${truncate(message, 120)}` : "");
    }

    if (status === 429) {
        return `s:${status} RATE_LIMITED - Roblox is throttling this key. Wait a minute and retry. ${truncate(message, 100)}`;
    }

    if (status === 400 && /file|image|content/i.test(lower)) {
        return `s:${status} ${code || "BAD_REQUEST"} - Roblox rejected the image (${truncate(message || statusText, 140)}).`;
    }

    // Fallback: same as before, just trimmed.
    return `s:${status} ${statusText || ""} ${truncate(rawBody, 160)}`.trim();
}

// The Open Cloud Assets API returns the *Decal* asset id when uploading an image
// (assetType:"Decal" is the only image-bearing type Open Cloud accepts). Putting
// that decal id directly into ImageLabel.Image works in Studio's text editor
// (it auto-resolves on paste) but it does NOT work when the XML is loaded -
// the user sees a broken image until they manually re-paste each id.
//
// To fix this we resolve the decal asset to its underlying image id via the
// legacy assetdelivery endpoint, which returns the decal's XML containing a
// <Content name="Texture"><url>...?id=<imageId></url></Content> line.
//
// Returns the image id as a string, or null if conversion fails (caller should
// fall back to the decal id so the user still gets *something* back).
async function decalIdToImageId(decalId, apiKey) {
    try {
        const res = await fetch(`https://assetdelivery.roblox.com/v1/asset?id=${encodeURIComponent(decalId)}`, {
            method: "GET",
            // Newly uploaded assets are private until moderation finishes; the
            // API key lets assetdelivery serve them anyway since the key owner
            // is also the asset owner.
            headers: apiKey ? { "x-api-key": apiKey } : {},
            redirect: "follow",
        });
        if (!res.ok) {
            console.warn(`  decal->image lookup failed for ${decalId}: ${res.status} ${res.statusText}`);
            return null;
        }
        const xml = await res.text();
        // Match the <url>...?id=<imageId></url> from the Texture Content.
        // Allow either http or https, with or without www, and any path before
            // "?id=" so we don't break if Roblox tweaks the URL shape.
        const match = xml.match(/asset[^"<>]*\?id=(\d+)/i);
        if (!match) {
            console.warn(`  decal->image lookup for ${decalId}: no <url> id found in response`);
            return null;
        }
        const imageId = match[1];
        // Sanity: if the resolved id equals the decal id, the lookup didn't
        // actually unwrap anything - probably an unrelated XML happened to
        // contain that number. Treat as failure.
        if (imageId === String(decalId)) {
            console.warn(`  decal->image lookup for ${decalId}: resolved to same id (no unwrap)`);
            return null;
        }
        return imageId;
    } catch (e) {
        console.warn(`  decal->image lookup for ${decalId} threw:`, e && e.message);
        return null;
    }
}

async function uploadOneImage(apiKey, uploaderId, isGroup, name, bytes) {
    let fileBuffer;
    try {
        fileBuffer = bytesToBuffer(bytes);
    } catch (e) {
        return `e:${truncate(e.message, 120)}`;
    }

    if (fileBuffer.length === 0) return "e:empty image payload";

    const mime = mimeFromName(name);
    const displayName = String(name || "FigmaImage").replace(/\.[^.]+$/, "") || "FigmaImage";

    const requestBody = {
        assetType: "Decal",
        displayName,
        description: "Uploaded via Figma to Roblox local proxy",
        creationContext: {
            creator: isGroup
                ? { groupId: String(uploaderId) }
                : { userId: String(uploaderId) }
        }
    };

    const form = new FormData();
    form.append("request", JSON.stringify(requestBody));
    form.append("fileContent", new Blob([fileBuffer], { type: mime }), name);

    // Step 1: create the asset.
    let createRes;
    try {
        createRes = await fetch(`${ROBLOX_OPEN_CLOUD}/assets`, {
            method: "POST",
            headers: { "x-api-key": apiKey },
            body: form,
        });
    } catch (e) {
        return `e:fetch to Roblox failed: ${truncate(e.message, 120)}`;
    }

    const createText = await createRes.text().catch(() => "");

    if (!createRes.ok) {
        return formatRobloxHttpError(createRes.status, createRes.statusText, createText, uploaderId, isGroup);
    }

    let createJson;
    try { createJson = JSON.parse(createText); }
    catch { return `e:invalid JSON from Roblox: ${truncate(createText, 160)}`; }

    // Sometimes Roblox returns the finished asset synchronously.
    if (createJson && createJson.done && createJson.response && createJson.response.assetId) {
        const decalId = createJson.response.assetId;
        const imageId = await decalIdToImageId(decalId, apiKey);
        return `b:${imageId || decalId}`;
    }

    const operationPath = (createJson && createJson.path) || "";
    const operationId = operationPath.replace(/^operations\//, "");
    if (!operationId) {
        return `e:no operation id in Roblox response: ${truncate(createText, 160)}`;
    }

    // Step 2: poll until done or timeout.
    const start = Date.now();
    while (Date.now() - start < POLL_TIMEOUT_MS) {
        await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));

        let pollRes;
        try {
            pollRes = await fetch(`${ROBLOX_OPEN_CLOUD}/operations/${operationId}`, {
                method: "GET",
                headers: { "x-api-key": apiKey },
            });
        } catch (e) {
            return `e:poll failed: ${truncate(e.message, 120)}`;
        }

        const pollText = await pollRes.text().catch(() => "");
        if (!pollRes.ok) {
            return formatRobloxHttpError(pollRes.status, pollRes.statusText, pollText, uploaderId, isGroup);
        }

        let pollJson;
        try { pollJson = JSON.parse(pollText); }
        catch { return `e:invalid poll JSON: ${truncate(pollText, 160)}`; }

        if (pollJson.done) {
            if (pollJson.response && pollJson.response.assetId) {
                const decalId = pollJson.response.assetId;
                const imageId = await decalIdToImageId(decalId, apiKey);
                return `b:${imageId || decalId}`;
            }
            if (pollJson.error) {
                const msg = pollJson.error.message || JSON.stringify(pollJson.error);
                return `e:${truncate(msg, 160)}`;
            }
            return `e:operation done but no assetId: ${truncate(pollText, 160)}`;
        }
    }

    // Timed out waiting for moderation. The plugin understands "b:op-<id>"
    // and will remember the operation for later.
    return `b:op-${operationId}`;
}

app.post("/", async (req, res) => {
    const apiKey = req.header("k");
    if (!apiKey) {
        res.type("text/plain").status(400).send("e:missing Cloud API key (header 'k')\n");
        return;
    }

    let uploaderId, isGroupFlag, images;
    try {
        [uploaderId, isGroupFlag, images] = req.body || [];
    } catch (e) {
        res.type("text/plain").status(400).send(`e:malformed body: ${truncate(e.message, 120)}\n`);
        return;
    }

    if (!Array.isArray(images)) {
        res.type("text/plain").status(400).send("e:body[2] must be an array of [name, bytes] pairs\n");
        return;
    }
    if (uploaderId === undefined || uploaderId === null || Number.isNaN(Number(uploaderId))) {
        res.type("text/plain").status(400).send("e:body[0] must be a numeric user/group id\n");
        return;
    }

    const isGroup = isGroupFlag === 1 || isGroupFlag === "1" || isGroupFlag === true;
    const numericUploaderId = Number(uploaderId);

    const stamp = new Date().toISOString();
    console.log(`[${stamp}] POST / -> ${images.length} image(s) as ${isGroup ? "group" : "user"} ${numericUploaderId}`);

    const results = new Array(images.length);

    for (let i = 0; i < images.length; i++) {
        let name = "", bytes = null;
        try {
            const entry = images[i];
            if (!Array.isArray(entry) || entry.length < 2) {
                results[i] = "e:entry must be [name, bytes]";
                console.log(`  [${i + 1}/${images.length}] -> ${results[i]}`);
                continue;
            }
            name = String(entry[0] || "image.png");
            bytes = entry[1];
        } catch (e) {
            results[i] = `e:bad entry: ${truncate(e.message, 120)}`;
            console.log(`  [${i + 1}/${images.length}] -> ${results[i]}`);
            continue;
        }

        const sizeNote = Array.isArray(bytes) ? `${bytes.length} bytes`
            : typeof bytes === "string" ? `${bytes.length} b64 chars`
            : "unknown size";
        console.log(`  [${i + 1}/${images.length}] uploading "${name}" (${sizeNote})...`);

        let result;
        try {
            result = await uploadOneImage(apiKey, numericUploaderId, isGroup, name, bytes);
        } catch (e) {
            // This shouldn't happen (uploadOneImage catches its own errors)
            // but if it does, isolate the failure to this one image.
            console.error(`  [${i + 1}/${images.length}] unexpected throw:`, e);
            result = `e:proxy threw: ${truncate(e && e.message || String(e), 120)}`;
        }
        console.log(`  [${i + 1}/${images.length}] -> ${result}`);
        results[i] = result;
    }

    res.type("text/plain").send(results.join("\n") + "\n");
});

app.get("/", (req, res) => {
    res.type("text/plain").send(
        "Figma to Roblox local proxy is running.\n" +
        "POST a batch to / with the Cloud API key in the 'k' header.\n"
    );
});

// Anything else - simple 404 so nothing crashes on probes.
app.use((req, res) => {
    res.type("text/plain").status(404).send("e:not found\n");
});

// Last-line-of-defence: keep the proxy alive even if something blows up
// outside of the per-image try/catch above. The old proxy dying mid-batch
// is exactly what we're trying to avoid here.
process.on("uncaughtException", (err) => {
    console.error("[uncaughtException - server staying alive]", err);
});
process.on("unhandledRejection", (reason) => {
    console.error("[unhandledRejection - server staying alive]", reason);
});

app.listen(PORT, () => {
    console.log(`Figma to Roblox local proxy listening on http://localhost:${PORT}`);
    console.log(`Enable "Use Localhost Proxy" in the plugin to route uploads here.`);
}).on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
        console.error(`\nPort ${PORT} is already in use - is another copy of the proxy already running?`);
    } else {
        console.error("Failed to start proxy:", err);
    }
    process.exit(1);
});

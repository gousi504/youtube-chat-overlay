// YouTube Chat Overlay - local server
// Fetches YouTube live chat and pushes it to the OBS overlay page via WebSocket.
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const { WebSocketServer } = require("ws");
const { LiveChat } = require("youtube-chat");
const { createLedger } = require("./viewers");

const PORT = Number(process.env.PORT) || 3456;
// Version of the code this process was started with. After update.bat replaces the files, the
// version on disk moves on while a still-running process keeps the old one: /api/version reports
// both so the settings page can say "restart me".
const PKG_PATH = path.join(__dirname, "package.json");
const readVersion = () => { try { return String(JSON.parse(fs.readFileSync(PKG_PATH, "utf8")).version || ""); } catch { return ""; } };
const VERSION = readVersion();
// where config.json / viewers.json live (the tool's own folder unless overridden for testing)
const DATA_DIR = process.env.YCO_DATA_DIR || __dirname;
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const ledger = createLedger(DATA_DIR);

const app = express();

// ---------- local-only guard ----------
// Only this PC's own pages (settings page / OBS browser source) may talk to the server.
// Blocks other devices on the network and other websites open in the browser.
const ALLOWED_HOSTS = new Set(["localhost:" + PORT, "127.0.0.1:" + PORT, "[::1]:" + PORT]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => "http://" + h));
function isLocalRequest(req) {
  const origin = req.headers.origin;
  const ip = (req.socket && req.socket.remoteAddress) || "";
  const loopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  return loopback && ALLOWED_HOSTS.has(req.headers.host) && (!origin || ALLOWED_ORIGINS.has(origin));
}
app.use((req, res, next) => (isLocalRequest(req) ? next() : res.status(403).send("forbidden")));
const jsonSmall = express.json({ limit: "1mb" });
const jsonLarge = express.json({ limit: "30mb" }); // only for restoring a viewer-ledger backup
app.use((req, res, next) => (req.path === "/api/viewers/import" ? jsonLarge : jsonSmall)(req, res, next));
app.use(express.static(path.join(__dirname, "public")));

// start.bat raises Node's header limit so that YouTube's large responses can be read. That flag
// is process-wide, so requests coming *in* to this server are pinned back to the normal 16KB.
const server = http.createServer({ maxHeaderSize: 16384 }, app);
const wss = new WebSocketServer({ server, verifyClient: (info) => isLocalRequest(info.req) });
// The management page connects with ?role=admin. Only those connections receive viewer-ledger
// data (nicknames, memos, visit counts). The pages shown in OBS never get it.
const isAdminSocket = (ws) => ws.isAdmin === true;

// ---------- config ----------
let config = loadConfig();

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}
function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

// ---------- broadcast ----------
function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.send(data);
  }
}
function broadcastAdmin(obj) {
  const data = JSON.stringify(obj);
  for (const ws of wss.clients) {
    if (ws.readyState === 1 && isAdminSocket(ws)) ws.send(data);
  }
}

// ---------- chat pipeline ----------
// Every comment (real or test) goes through here: update the ledger, remember it for the
// management page, then send it out. `first` (= first comment ever from this person) goes to
// everyone; the ledger details go to the management page only.
const RECENT_MAX = 300;
const recent = [];
function handleChat(m, opts) {
  const o = opts || {};
  let viewer = null;
  if (!o.skipLedger && m.author.channelId) {
    const r = ledger.record(m.author.channelId, m.author.name, m.author.icon, o.liveId || status.liveId, Date.now());
    viewer = r.viewer;
    m.first = r.first && !m.isOwner && !o.noFirst;
  }
  recent.push(m);
  if (recent.length > RECENT_MAX) recent.shift();
  const plain = JSON.stringify(m);
  const rich = JSON.stringify(Object.assign({}, m, { viewer }));
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.send(isAdminSocket(ws) ? rich : plain);
  }
}

// ---------- image relay ----------
// Emoji / badge / sticker pictures live on YouTube's image servers. Loading them straight from
// the page sometimes fails (the server answers "try later"), and the page then shows a broken
// picture until it is reloaded. So this server fetches them itself, retries when a fetch fails,
// keeps them in memory, and the pages load them from here (/img?u=...).
const IMG_HOSTS = /(^|\.)(ggpht\.com|googleusercontent\.com|ytimg\.com|youtube\.com|gstatic\.com)$/;
const IMG_MAX_BYTES = 2 * 1024 * 1024;
const IMG_MAX_ITEMS = 600;
const IMG_MAX_TOTAL = 48 * 1024 * 1024; // all remembered pictures together
const IMG_MAX_ISSUED = 5000;
const IMG_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"]);
const imgSizes = new Map(); // url -> bytes, for pictures that finished loading
let imgBytes = 0;
const IMG_TRIES = 4;
const imgCache = new Map(); // url -> Promise<{ type, body }>, oldest first

function relayable(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && !x.port && !x.username && !x.password && IMG_HOSTS.test(x.hostname);
  } catch {
    return false;
  }
}
async function fetchImage(u) {
  let lastErr;
  for (let i = 0; i < IMG_TRIES; i++) {
    if (i) await new Promise((r) => setTimeout(r, 300 * 2 ** i)); // 0.6s, 1.2s, 2.4s
    try {
      const r = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      // only plain picture types, and never echo an unknown type back to the browser
      const type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!IMG_TYPES.has(type)) throw new Error("not an image");
      if (Number(r.headers.get("content-length")) > IMG_MAX_BYTES) throw new Error("too large");
      // read in pieces and stop as soon as it is too big (the size header can be missing or wrong)
      const parts = [];
      let size = 0;
      for await (const chunk of r.body) {
        size += chunk.length;
        if (size > IMG_MAX_BYTES) throw new Error("too large");
        parts.push(chunk);
      }
      if (!size) throw new Error("empty");
      return { type, body: Buffer.concat(parts, size) };
    } catch (e) {
      lastErr = e;
    }
  }
  console.error("[img] failed:", lastErr && lastErr.message, u);
  throw lastErr;
}
function getImage(u) {
  let p = imgCache.get(u);
  if (p) {
    imgCache.delete(u); // move to the newest position
    imgCache.set(u, p);
    return p;
  }
  p = fetchImage(u);
  imgCache.set(u, p);
  p.then(
    (im) => {
      if (imgCache.get(u) !== p) return;
      imgSizes.set(u, im.body.length);
      imgBytes += im.body.length;
      // keep the total under the cap: drop the oldest pictures (never the one just added)
      for (const k of imgCache.keys()) {
        if (imgBytes <= IMG_MAX_TOTAL || k === u) break;
        dropImage(k);
      }
    },
    () => { if (imgCache.get(u) === p) imgCache.delete(u); } // a failure is not remembered
  );
  while (imgCache.size > IMG_MAX_ITEMS) dropImage(imgCache.keys().next().value);
  return p;
}
function dropImage(u) {
  imgCache.delete(u);
  imgBytes -= imgSizes.get(u) || 0;
  imgSizes.delete(u);
}
// Addresses this server itself handed to the pages. /img serves those, so another web site
// open in the browser cannot use this tool to fetch pictures of its own choosing.
const imgIssued = new Set();
function issue(u) {
  imgIssued.delete(u);
  imgIssued.add(u);
  while (imgIssued.size > IMG_MAX_ISSUED) imgIssued.delete(imgIssued.values().next().value);
}
// Returns the address the pages should load. Starts fetching right away, so the picture is
// usually ready by the time the page asks for it.
function relay(u) {
  if (!u || !relayable(u)) return u || null;
  issue(u);
  getImage(u).catch(() => {});
  return "/img?u=" + encodeURIComponent(u);
}
// YouTube hands out emoji at 24px, which looks blurry when the overlay font is large.
const sharpEmoji = (u) => String(u || "").replace(/=w\d+-h\d+(?=-|$)/, "=w72-h72");

app.get("/img", async (req, res) => {
  const u = typeof req.query.u === "string" ? req.query.u : "";
  if (!relayable(u)) return res.status(400).end();
  // Serve only what this server handed out, or what one of its own pages asks for (a page that
  // was already open when the tool restarted still holds addresses from before the restart).
  if (!imgIssued.has(u) && req.headers["sec-fetch-site"] !== "same-origin") return res.status(403).end();
  try {
    const im = await getImage(u);
    res.set({
      "Content-Type": im.type,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    });
    res.send(im.body);
  } catch {
    res.set("Cache-Control", "no-store").status(502).end();
  }
});

// ---------- youtube chat ----------
let liveChat = null;
// waiting: a channel address was given but no stream is on yet; the server keeps looking
let status = { connected: false, waiting: false, liveId: null, error: null, source: null };

function setStatus(patch) {
  status = { ...status, ...patch };
  broadcast({ type: "status", status });
}

function parseYoutubeInput(input) {
  const s = (input || "").trim();
  if (!s) return null;
  // https://www.youtube.com/watch?v=XXXX
  let m = s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (m) return { liveId: m[1] };
  // https://youtu.be/XXXX  or  https://www.youtube.com/live/XXXX
  m = s.match(/(?:youtu\.be\/|\/live\/)([A-Za-z0-9_-]{11})/);
  if (m) return { liveId: m[1] };
  // https://studio.youtube.com/video/XXXX/livestreaming (the streamer's own YouTube Studio page)
  m = s.match(/\/video\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
  if (m) return { liveId: m[1] };
  // https://www.youtube.com/channel/UCxxxx
  m = s.match(/\/channel\/(UC[A-Za-z0-9_-]{22})/);
  if (m) return { channelId: m[1] };
  // Channel addresses by name: @handle (may be Japanese, or %E3%81%82... when copied from the
  // address bar), and the older /c/name and /user/name. These are looked up to a channel id first.
  m = s.match(/(?:^|[/\s])(@[^/?#\s]+)/) || s.match(/youtube\.com\/((?:c|user)\/[^/?#\s]+)/);
  if (m) {
    let name = m[1];
    try { name = decodeURIComponent(name); } catch {}
    return { channelPath: name };
  }
  // raw ids
  if (/^UC[A-Za-z0-9_-]{22}$/.test(s)) return { channelId: s };
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return { liveId: s };
  return null;
}

function toPlainChat(item) {
  return {
    type: "chat",
    id: item.id,
    author: {
      name: item.author.name,
      icon: item.author.thumbnail ? item.author.thumbnail.url : null,
      channelId: item.author.channelId,
      badge: item.author.badge ? relay(item.author.badge.thumbnail.url) : null,
    },
    message: item.message.map((m) => {
      if ("text" in m) return { text: m.text };
      const alt = m.alt || m.emojiText || "";
      return m.url ? { emoji: relay(sharpEmoji(m.url)), alt } : { text: alt };
    }),
    superchat: item.superchat
      ? {
          amount: item.superchat.amount,
          color: item.superchat.color,
          sticker: item.superchat.sticker ? relay(item.superchat.sticker.url) : null,
        }
      : null,
    isMembership: !!item.isMembership,
    isOwner: !!item.isOwner,
    isModerator: !!item.isModerator,
    isVerified: !!item.isVerified,
    timestamp: item.timestamp ? new Date(item.timestamp).getTime() : Date.now(),
  };
}

// Looks up a channel's id from its name-style address (@handle, c/name, user/name).
async function resolveChannelId(channelPath) {
  const url = "https://www.youtube.com/" + channelPath.split("/").map(encodeURIComponent).join("/").replace(/^%40/, "@");
  const r = await fetch(url, { headers: { "Accept-Language": "ja" }, signal: AbortSignal.timeout(10000) });
  if (r.status === 404) throw new Error("channel not found");
  if (!r.ok) throw new Error("HTTP " + r.status);
  const m = (await r.text()).match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/);
  if (!m) throw new Error("channel not found");
  return m[1];
}

// The chat library reports problems in English. Say what to do instead.
const NO_LIVE = /Live Stream was not found|is finished live/;
function explainChatError(msg, byChannel) {
  if (/Live Stream was not found/.test(msg)) {
    return byChannel
      ? "このチャンネルで公開中の配信が見つからない（限定公開・メンバー限定の配信は、配信のURLを直接入れる）"
      : "配信が見つからない。URLを確認する";
  }
  if (/is finished live/.test(msg)) return "この配信はもう終わっている";
  if (/Continuation was not found/.test(msg)) return "この配信のコメント欄を読めない（メンバー限定・コメントがオフ・年齢制限などの配信は読めない）";
  if (/API Key was not found|Client Version was not found/.test(msg)) return "YouTube のページを読み取れなかった。少し待って接続し直す";
  // YouTube's response headers were bigger than this process accepts. start.bat raises the limit
  // (--max-http-header-size), so this shows up when the server was started some other way.
  if (/Header overflow|HEADERS?_OVERFLOW/i.test(msg)) return "YouTube からの返事が大きすぎて受け取れなかった。黒い窓を閉じて、start.bat から起動し直す";
  return msg;
}

// connectSeq changes whenever the user connects or disconnects, so that a slow lookup or a
// pending "look again" from an earlier attempt can tell it is no longer wanted.
let connectSeq = 0;
let waitTimer = null;
const WAIT_MS = 30000;

async function connectChat(input) {
  disconnectChat();
  const seq = connectSeq;
  let id = parseYoutubeInput(input);
  if (!id) {
    setStatus({ error: "URLの形式を認識できなかった。配信のURLか、チャンネルのURLを貼る", source: input });
    return false;
  }
  const byChannel = !id.liveId;
  if (id.channelPath) {
    try {
      id = { channelId: await resolveChannelId(id.channelPath) };
    } catch (e) {
      if (seq !== connectSeq) return false;
      console.error("[chat] channel lookup failed:", e && e.message);
      setStatus({
        error: /channel not found/.test(e && e.message)
          ? "チャンネルが見つからない。URLを確認するか、配信のURLを直接入れる"
          : "チャンネルを調べられなかった（インターネット接続を確認する）",
        source: input,
      });
      return false;
    }
    if (seq !== connectSeq) return false;
  }
  return startChat(id, input, byChannel, seq);
}

async function startChat(id, input, byChannel, seq) {
  const chat = new LiveChat(id, 1000);
  liveChat = chat;
  let lastError = "";
  chat.on("start", (liveId) => {
    setStatus({ connected: true, waiting: false, liveId, error: null, source: input });
    console.log("[chat] connected:", liveId);
  });
  chat.on("end", (reason) => {
    setStatus({ connected: false, error: reason || null });
    console.log("[chat] ended:", reason);
  });
  chat.on("error", (err) => {
    lastError = err && err.message ? err.message : String(err);
    console.error("[chat] error:", lastError);
    setStatus({ error: explainChatError(lastError, byChannel) });
  });
  chat.on("chat", (item) => {
    try {
      handleChat(toPlainChat(item));
    } catch (e) {
      console.error("[chat] parse error:", e);
    }
  });
  const ok = await chat.start();
  if (seq !== connectSeq) return false; // the user connected to something else / disconnected meanwhile
  if (ok) return true;
  chat.removeAllListeners();
  if (liveChat === chat) liveChat = null;
  // A channel address with no stream yet (connected before going live): keep looking.
  if (byChannel && NO_LIVE.test(lastError)) {
    setStatus({ connected: false, waiting: true, source: input });
    waitTimer = setTimeout(() => { if (seq === connectSeq) startChat(id, input, byChannel, seq); }, WAIT_MS);
    return false;
  }
  setStatus({ connected: false, waiting: false });
  return false;
}

function disconnectChat() {
  connectSeq++;
  clearTimeout(waitTimer);
  waitTimer = null;
  if (liveChat) {
    try {
      liveChat.stop("手動で切断");
    } catch {}
    liveChat.removeAllListeners();
    liveChat = null;
  }
  setStatus({ connected: false, waiting: false, liveId: null });
}

// ---------- API ----------
app.get("/api/config", (req, res) => res.json(config));

app.post("/api/config", (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) || !Object.keys(body).length) {
    return res.status(400).json({ ok: false });
  }
  config = body;
  saveConfig();
  broadcast({ type: "config", config });
  res.json({ ok: true });
});

app.get("/api/status", (req, res) => res.json(status));

app.get("/api/version", (req, res) => res.json({ running: VERSION, installed: readVersion() }));

app.post("/api/connect", async (req, res) => {
  const ok = await connectChat(req.body.url);
  res.json({ ok, status });
});

app.post("/api/disconnect", (req, res) => {
  disconnectChat();
  res.json({ ok: true });
});

// test comment (dummy)
app.post("/api/test", (req, res) => {
  const kind = req.body.kind || "normal";
  const names = ["ゆき", "たろう", "ハナ", "Kenji", "みかん", "コメット"];
  const texts = [
    "こんにちは！",
    "初見です、よろしく",
    "wwwwww",
    "うまい！！",
    "今日も配信ありがとう",
    "888888",
    "それな",
    "次何やるの？",
    "かわいい",
    "ナイスプレイ",
  ];
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const name = pick(names);
  const item = {
    type: "chat",
    id: "test-" + Date.now() + "-" + Math.random().toString(36).slice(2),
    author: {
      name,
      icon: `https://api.dicebear.com/9.x/thumbs/svg?seed=${names.indexOf(name) + 1}`,
      channelId: "test-" + name, // test people get their own ledger entries so the management page can be tried
      badge: null,
    },
    message: [{ text: pick(texts) }],
    superchat: null,
    isMembership: false,
    isOwner: false,
    isModerator: false,
    isVerified: false,
    timestamp: Date.now(),
  };
  if (kind === "long") {
    const longs = [
      "今日の配信めちゃくちゃ面白かったです！前回の続きがずっと気になってて、仕事終わってダッシュで帰ってきました。今日もよろしくお願いします！！！",
      "初見です。友達に勧められて来ました。この配信のこういう雰囲気すごく好きです。これからも応援させてください。長文失礼しました。",
      "wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww",
      "This is a long English comment to check how the overlay handles wrapping of very long words like supercalifragilisticexpialidocious and long sentences without line breaks.",
    ];
    item.message = [{ text: pick(longs) }];
  }
  if (kind === "member") item.isMembership = true;
  if (kind === "moderator") item.isModerator = true;
  if (kind === "owner") {
    item.isOwner = true;
    item.author.name = "配信者";
    item.author.channelId = "test-配信者";
  }
  // "first": shows the first-time-viewer effect without touching the ledger
  if (kind === "first") {
    item.author.name = "はじめてさん";
    item.author.channelId = "test-first";
    item.message = [{ text: "初見です、よろしく" }];
    item.first = true;
    handleChat(item, { skipLedger: true });
    return res.json({ ok: true });
  }
  if (kind === "superchat") {
    const tiers = [
      ["¥200", "#1e88e5"],
      ["¥500", "#00e5ff"],
      ["¥1,000", "#1de9b6"],
      ["¥2,000", "#ffca28"],
      ["¥5,000", "#f57c00"],
      ["¥10,000", "#e91e63"],
      ["¥50,000", "#e62117"],
    ];
    const t = pick(tiers);
    item.superchat = { amount: t[0], color: t[1], sticker: null };
    item.message = [{ text: "応援してます！" }];
  }
  handleChat(item, { liveId: "test", noFirst: true });
  res.json({ ok: true });
});

app.post("/api/clear", (req, res) => {
  broadcast({ type: "clear" });
  res.json({ ok: true });
});

// ---------- viewer ledger API (used by the management page only) ----------
app.get("/api/viewers", (req, res) => res.json({ viewers: ledger.list(), stats: ledger.stats() }));

app.get("/api/recent", (req, res) =>
  res.json({ items: recent.map((m) => Object.assign({}, m, { viewer: ledger.view(m.author.channelId) })) })
);

app.post("/api/viewers/update", (req, res) => {
  const b = req.body || {};
  const patch = {};
  if (typeof b.alias === "string") patch.alias = b.alias;
  if (typeof b.memo === "string") patch.memo = b.memo;
  const viewer = typeof b.id === "string" ? ledger.update(b.id, patch) : null;
  if (!viewer) return res.status(404).json({ ok: false });
  broadcastAdmin({ type: "viewer", viewer });
  res.json({ ok: true, viewer });
});

app.post("/api/viewers/delete", (req, res) => {
  const b = req.body || {};
  if (b.tests === true) ledger.removeTests();
  else if (typeof b.id !== "string" || !ledger.remove(b.id)) return res.status(404).json({ ok: false });
  broadcastAdmin({ type: "viewers-changed" });
  res.json({ ok: true });
});

app.get("/api/viewers/export", (req, res) => res.json(ledger.exportAll()));

app.post("/api/viewers/import", (req, res) => {
  try {
    const stats = ledger.importAll(req.body);
    broadcastAdmin({ type: "viewers-changed" });
    res.json({ ok: true, stats });
  } catch {
    res.status(400).json({ ok: false });
  }
});

// ---------- websocket ----------
wss.on("connection", (ws, req) => {
  ws.isAdmin = /[?&]role=admin(&|$)/.test(req.url || "");
  ws.send(JSON.stringify({ type: "config", config }));
  ws.send(JSON.stringify({ type: "status", status }));
});

function onListenError(err) {
  if (err && err.code === "EADDRINUSE") {
    console.error("");
    console.error("  起動できませんでした: このツールがすでに動いています。");
    console.error("  先に開いている黒い窓をすべて閉じてから、もう一度 start.bat を起動してください。");
    console.error("");
  } else {
    console.error(err);
  }
  process.exit(1);
}
// the WebSocket server re-emits the same error, so both need the handler
server.on("error", onListenError);
wss.on("error", onListenError);

server.listen(PORT, () => {
  console.log("");
  console.log("==========================================");
  console.log("  YouTube Chat Overlay" + (VERSION ? "  v" + VERSION : ""));
  console.log("  設定画面 : http://localhost:" + PORT + "/");
  console.log("  OBS用URL : http://localhost:" + PORT + "/overlay.html");
  console.log("  コメント管理 : http://localhost:" + PORT + "/viewers.html");
  console.log("==========================================");
  console.log("  配信中はこの黒い窓を閉じないでください");
  console.log("");
  if (config.autoConnect && config.lastUrl) {
    console.log("[chat] auto-connecting to", config.lastUrl);
    connectChat(config.lastUrl);
  }
});

// ---------- shutdown ----------
// Write the viewer ledger before the process ends (Ctrl+C, or closing the black window).
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  process.on(sig, () => { ledger.flush(); process.exit(0); });
}
process.on("exit", () => ledger.flush());

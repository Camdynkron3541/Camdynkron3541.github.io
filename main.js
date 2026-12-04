#!/usr/bin/env node
/**
 * Roblox public-server avatar sniper
 * Runs for a hard 120s window. Continues collecting matches after the first hit.
 * Writes results.json for the Actions artifact + prints structured progress.
 */
import axios from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";
import fs from "fs";
import chalk from "chalk";

const SEARCH_DURATION_MS = 120_000; // hard 2-minute window
const BATCH_SIZE = 100;
const MAX_CONCURRENT_BATCHES = 12;
const BASE_DELAY = 80;
const BACKOFF_FACTOR = 1.4;
const PAGE_TIMEOUT_MS = 6_000;
const THUMB_TIMEOUT_MS = 8_000;

const log = {
  info: (m) => console.log(chalk.blue(m)),
  success: (m) => console.log(chalk.green(m)),
  error: (m) => console.log(chalk.red(m)),
  warning: (m) => console.log(chalk.yellow(m)),
  highlight: (m) => console.log(chalk.cyan(m)),
  debug: (m) => console.log(chalk.magenta(m)),
  server: (m) => console.log(chalk.bold.bgGreen.white(m)),
  match: (m) => console.log(chalk.bold.bgYellow.black(m)),
};

let proxyList = [];
let proxyIdx = 0;
const foundServers = new Map(); // serverId -> details
let deadline = 0;
let pagesDone = 0;
let tokensChecked = 0;
let targetProfileURL = null;
let placeId = null;
let targetLabel = null;

function loadProxies(path = "proxy.txt") {
  try {
    const lines = fs
      .readFileSync(path, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    proxyList = lines.map((line) => {
      const [host, port, user, pass] = line.split(":");
      return {
        host,
        port,
        user,
        pass,
        url: `http://${user}:${pass}@${host}:${port}`,
      };
    });
    log.success(`Loaded ${proxyList.length} proxies`);
    return proxyList.length > 0;
  } catch (e) {
    log.warning(`No proxies (${e.message}) — direct connection`);
    return false;
  }
}

function nextProxy() {
  if (!proxyList.length) return null;
  const p = proxyList[proxyIdx % proxyList.length];
  proxyIdx++;
  return p.url;
}

function makeClient(proxyUrl) {
  if (!proxyUrl) {
    return axios.create({ timeout: THUMB_TIMEOUT_MS });
  }
  try {
    return axios.create({
      httpsAgent: new HttpsProxyAgent(proxyUrl),
      proxy: false,
      timeout: THUMB_TIMEOUT_MS,
    });
  } catch {
    return axios.create({ timeout: THUMB_TIMEOUT_MS });
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function timeLeft() {
  return Math.max(0, deadline - Date.now());
}

function timedOut() {
  return Date.now() >= deadline;
}

async function resolveTarget(target) {
  const client = makeClient(nextProxy());
  // numeric → treat as userId
  if (/^\d+$/.test(String(target).trim())) {
    const userId = String(target).trim();
    log.info(`Treating input as userId: ${userId}`);
    return { userId, username: userId };
  }

  const res = await client.post("https://users.roblox.com/v1/usernames/users", {
    usernames: [target],
    excludeBannedUsers: true,
  });
  if (!res.data?.data?.length) {
    throw new Error(`User "${target}" not found`);
  }
  const u = res.data.data[0];
  return { userId: String(u.id), username: u.name || target };
}

async function getHeadshotUrl(userId) {
  const client = makeClient(nextProxy());
  const res = await client.post("https://thumbnails.roblox.com/v1/batch", [
    {
      type: "AvatarHeadShot",
      targetId: Number(userId),
      format: "webp",
      size: "48x48",
    },
  ]);
  const url = res.data?.data?.[0]?.imageUrl;
  if (!url) throw new Error("Could not resolve target headshot URL");
  return url;
}

async function fetchServerPage(cursor) {
  const client = makeClient(nextProxy());
  const url =
    `https://games.roblox.com/v1/games/${placeId}/servers/Public` +
    `?sortOrder=Desc&excludeFullGames=false&limit=100&cursor=${encodeURIComponent(cursor || "")}`;
  const res = await client.get(url, { timeout: PAGE_TIMEOUT_MS });
  return res.data;
}

async function resolveBatch(tokens, requestIds) {
  if (!tokens.length) return {};
  const client = makeClient(nextProxy());
  const body = tokens.map((token, i) => ({
    type: "AvatarHeadShot",
    token,
    format: "webp",
    size: "48x48",
    requestId: requestIds[i],
  }));
  try {
    const res = await client.post("https://thumbnails.roblox.com/v1/batch", body);
    const map = {};
    for (const item of res.data?.data || []) {
      if (item?.imageUrl && item.requestId) {
        // requestId is the serverId we passed
        map[item.requestId] = map[item.requestId] || [];
        map[item.requestId].push(item.imageUrl);
      }
    }
    // also keep token → url for debugging if needed
    return map;
  } catch (e) {
    if (e.response?.status === 429) throw e;
    log.debug(`Batch error: ${e.message}`);
    return {};
  }
}

function recordMatch(server, imageUrl) {
  if (foundServers.has(server.id)) return false;
  const entry = {
    serverId: server.id,
    playing: server.playing ?? server.playerTokens?.length ?? 0,
    maxPlayers: server.maxPlayers ?? 0,
    ping: server.ping ?? null,
    fps: server.fps ?? null,
    foundAt: new Date().toISOString(),
    imageUrl,
  };
  foundServers.set(server.id, entry);
  log.match(`MATCH #${foundServers.size}  server=${server.id}`);
  log.server(`  players=${entry.playing}/${entry.maxPlayers}  ping=${entry.ping ?? "?"}ms`);
  log.highlight(
    `  PC:    https://www.roblox.com/games/${placeId}?gameInstanceId=${server.id}`
  );
  log.highlight(
    `  Mobile: roblox://experiences/start?placeId=${placeId}&gameInstanceId=${server.id}`
  );
  log.info(
    `  JS:    Roblox.GameLauncher.joinGameInstance(${placeId}, "${server.id}")`
  );
  return true;
}

async function processPage(servers) {
  // prioritize fuller, lower-ping servers
  servers.sort((a, b) => {
    const pc = (b.playerTokens?.length || 0) - (a.playerTokens?.length || 0);
    if (pc !== 0) return pc;
    return (a.ping || 999) - (b.ping || 999);
  });

  const tokens = [];
  const requestIds = [];
  const serverById = new Map();

  for (const s of servers) {
    serverById.set(s.id, s);
    for (const t of s.playerTokens || []) {
      tokens.push(t);
      requestIds.push(s.id);
    }
  }

  if (!tokens.length) return;

  const batches = [];
  for (let i = 0; i < tokens.length; i += BATCH_SIZE) {
    batches.push({
      tokens: tokens.slice(i, i + BATCH_SIZE),
      requestIds: requestIds.slice(i, i + BATCH_SIZE),
    });
  }

  for (let i = 0; i < batches.length && !timedOut(); i += MAX_CONCURRENT_BATCHES) {
    if (timedOut()) break;
    const group = batches.slice(i, i + MAX_CONCURRENT_BATCHES);
    const results = await Promise.all(
      group.map(async (b) => {
        try {
          return await resolveBatch(b.tokens, b.requestIds);
        } catch (e) {
          if (e.response?.status === 429) {
            const wait = Math.min(4000, BASE_DELAY * Math.pow(BACKOFF_FACTOR, 3));
            log.warning(`429 on thumbnails — backing off ${wait}ms`);
            await delay(wait);
            try {
              return await resolveBatch(b.tokens, b.requestIds);
            } catch {
              return {};
            }
          }
          return {};
        }
      })
    );

    for (const serverMap of results) {
      for (const [sid, urls] of Object.entries(serverMap)) {
        tokensChecked += urls.length;
        if (urls.some((u) => u === targetProfileURL)) {
          const server = serverById.get(sid);
          if (server) recordMatch(server, targetProfileURL);
        }
      }
    }
  }
}

async function searchLoop() {
  let cursor = "";
  let page = 0;

  while (!timedOut()) {
    page++;
    try {
      log.info(
        `Page ${page} | left ${Math.round(timeLeft() / 1000)}s | matches ${foundServers.size} | tokens ${tokensChecked}`
      );
      const data = await fetchServerPage(cursor);
      const servers = data?.data || [];
      pagesDone++;

      if (!servers.length) {
        log.warning("Empty page — restarting from beginning of list");
        cursor = "";
        await delay(400);
        continue;
      }

      await processPage(servers);

      if (data.nextPageCursor) {
        cursor = data.nextPageCursor;
      } else {
        log.info("Reached end of server list — restarting from top");
        cursor = "";
        await delay(300);
      }

      // small breathing room between pages
      await delay(60);
    } catch (e) {
      if (timedOut()) break;
      const status = e.response?.status;
      if (status === 429) {
        const wait = Math.min(6000, BASE_DELAY * Math.pow(BACKOFF_FACTOR, 4));
        log.warning(`429 on servers page — wait ${wait}ms`);
        await delay(wait);
        continue;
      }
      log.error(`Page error: ${e.message}`);
      await delay(500);
    }
  }
}

function writeResults(extra = {}) {
  const results = {
    target: targetLabel,
    placeId: String(placeId),
    targetProfileURL,
    startedAt: new Date(deadline - SEARCH_DURATION_MS).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: SEARCH_DURATION_MS,
    pagesScanned: pagesDone,
    tokensChecked,
    matchCount: foundServers.size,
    matches: Array.from(foundServers.values()),
    ...extra,
  };
  fs.writeFileSync("results.json", JSON.stringify(results, null, 2));
  log.success(`Wrote results.json (${foundServers.size} matches)`);
  return results;
}

async function main() {
  const targetArg = process.argv[2];
  const placeArg = process.argv[3];

  if (!targetArg || !placeArg) {
    console.error("Usage: node main.js <username|userId> <placeId>");
    process.exit(2);
  }

  placeId = String(placeArg).trim();
  loadProxies();

  deadline = Date.now() + SEARCH_DURATION_MS;
  log.highlight(`Search window: ${SEARCH_DURATION_MS / 1000}s  |  placeId=${placeId}`);

  try {
    const { userId, username } = await resolveTarget(targetArg);
    targetLabel = `${username} (${userId})`;
    targetProfileURL = await getHeadshotUrl(userId);
    log.success(`Target headshot resolved: ${targetProfileURL}`);
  } catch (e) {
    log.error(`Setup failed: ${e.message}`);
    writeResults({ error: e.message });
    process.exit(1);
  }

  log.info("Starting continuous scan (will not stop early on match)…");
  await searchLoop();

  const final = writeResults();
  log.highlight("──────── final summary ────────");
  log.success(`Matches: ${final.matchCount}`);
  log.info(`Pages: ${final.pagesScanned}  |  Tokens checked: ${final.tokensChecked}`);
  if (final.matchCount) {
    for (const m of final.matches) {
      log.server(`${m.serverId}  ${m.playing}/${m.maxPlayers}  ping=${m.ping ?? "?"}`);
    }
  } else {
    log.warning("No matches in the 2-minute window");
  }
}

main().catch((e) => {
  log.error(`Fatal: ${e.message}`);
  try {
    writeResults({ error: e.message });
  } catch {}
  process.exit(1);
});

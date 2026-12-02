"use strict";

// This provider reads only the user's own existing TorBox library.
// It does not search for, add, or download third-party content.
const API_BASE = "https://api.torbox.app/v1/api";
const CACHE_TTL_MS = 2 * 60 * 1000;
const VIDEO_EXTENSIONS = /\\.(?:mkv|mp4|m4v|webm|avi|mov)$/i;
const STOP_WORDS = new Set(["a", "an", "and", "at", "by", "for", "in", "of", "on", "or", "the", "to", "with"]);
let cachedLibrary = null;
let cachedAt = 0;
let libraryPromise = null;

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titleTokens(value) {
  return Array.from(new Set(normalizeText(value).split(" ").filter((word) => word.length > 1 && !STOP_WORDS.has(word))));
}

function titleMatches(candidate, mediaInfo) {
  const candidateText = normalizeText(candidate);
  const expected = Array.from(new Set([
    ...titleTokens(mediaInfo && mediaInfo.title),
    ...titleTokens(mediaInfo && mediaInfo.originalTitle)
  ]));
  if (!candidateText || expected.length === 0) return false;

  const matched = expected.filter((word) => candidateText.split(" ").includes(word));
  const required = expected.length === 1 ? 1 : Math.max(2, Math.ceil(expected.length * 0.7));
  if (matched.length < required) return false;

  const year = String(mediaInfo && mediaInfo.year || "");
  if (year && /\\b(?:19|20|21)\\d{2}\\b/.test(candidateText) && !candidateText.includes(year)) return false;
  return true;
}

function episodeMatches(candidate, season, episode) {
  const text = normalizeText(candidate);
  const patterns = [
    new RegExp("s0?" + season + "e0?" + episode + "(?:\\D|$)"),
    new RegExp("season 0?" + season + " episode 0?" + episode + "(?:\\D|$)"),
    new RegExp("0?" + season + "x0?" + episode + "(?:\\D|$)")
  ];
  return patterns.some((pattern) => pattern.test(text));
}

function extractFiles(torrents) {
  const result = [];
  for (const torrent of torrents) {
    if (!torrent || !["completed", "cached", "uploading"].includes(String(torrent.download_state || torrent.status || "").toLowerCase())) {
      continue;
    }
    const torrentId = Number(torrent.id || torrent.torrent_id);
    if (!Number.isSafeInteger(torrentId) || torrentId <= 0 || !Array.isArray(torrent.files)) continue;
    for (const file of torrent.files) {
      if (!file) continue;
      const fileId = Number(file.id || file.file_id);
      const filename = String(file.name || file.short_name || file.filename || "");
      if (!Number.isSafeInteger(fileId) || fileId <= 0 || !VIDEO_EXTENSIONS.test(filename)) continue;
      result.push({
        torrentId,
        fileId,
        filename,
        size: Number(file.size || file.filesize || 0),
        torrentName: String(torrent.name || torrent.title || "")
      });
    }
  }
  return result;
}

async function fetchLibrary() {
  const apiKey = String(process.env.TORBOX_API_KEY || "").trim();
  if (!apiKey) return [];

  if (cachedLibrary && Date.now() - cachedAt < CACHE_TTL_MS) return cachedLibrary;
  if (libraryPromise) return libraryPromise;

  libraryPromise = (async () => {
    const url = new URL(API_BASE + "/torrents/mylist");
    url.searchParams.set("limit", "1000");
    url.searchParams.set("files", "false");
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: "Bearer " + apiKey,
        "User-Agent": "Doom-addon/3.0"
      },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error("TorBox library request failed with HTTP " + response.status);
    const payload = await response.json();
    if (payload && payload.success === false) {
      throw new Error("TorBox rejected the library request");
    }
    const torrents = Array.isArray(payload && payload.data)
      ? payload.data
      : payload && payload.data && Array.isArray(payload.data.torrents)
        ? payload.data.torrents
        : [];
    const files = extractFiles(torrents);
    cachedLibrary = files;
    cachedAt = Date.now();
    return files;
  })().finally(() => {
    libraryPromise = null;
  });

  return libraryPromise;
}

async function getStreams(tmdbId, mediaType = "movie", season = null, episode = null, imdbId = "", requestContext = {}) {
  if (!process.env.TORBOX_API_KEY) return [];
  const mediaInfo = requestContext && requestContext.mediaInfo;
  if (!mediaInfo || !mediaInfo.title) return [];

  try {
    const library = await fetchLibrary();
    const candidates = library.filter((file) => {
      const evidence = file.filename + " " + file.torrentName;
      if (!titleMatches(evidence, mediaInfo)) return false;
      if (mediaType === "tv" || mediaType === "series") {
        return Number.isInteger(Number(season)) && Number.isInteger(Number(episode))
          && episodeMatches(file.filename, Number(season), Number(episode));
      }
      return true;
    });

    return candidates.slice(0, 20).map((file) => ({
      name: "TorBox | " + file.filename,
      title: file.filename + (file.size > 0 ? "\\n" + (file.size / (1024 ** 3)).toFixed(2) + " GB" : ""),
      description: "Your TorBox library",
      url: "https://torbox.invalid/stream/" + file.torrentId + "/" + file.fileId,
      _torboxDownload: { torrentId: file.torrentId, fileId: file.fileId },
      behaviorHints: {
        filename: file.filename,
        videoSize: file.size || undefined,
        bingeGroup: "doom-torbox-" + file.torrentId
      }
    }));
  } catch (error) {
    console.error("[TorBox] " + (error.message || error));
    return [];
  }
}

module.exports = { getStreams };

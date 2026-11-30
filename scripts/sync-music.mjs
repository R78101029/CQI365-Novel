#!/usr/bin/env node
/**
 * sync-music.mjs
 * Zero-dependency YouTube Playlist 同步工具（直接解析公開 Playlist 頁面，無需 API Key）。
 * 以 videoId 為鍵做非破壞性合併：同步新曲目、曲序與時長，保留既有的手寫曲名、導讀與 novelSlug。
 *
 * 用法：
 *   node scripts/sync-music.mjs [--dry] [--section=<id>] [--overwrite-titles]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MUSIC_JSON_PATH = path.join(ROOT, 'site', 'src', 'data', 'music.json');

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
};

/** 從各式 YouTube URL 擷取 11 碼影片 ID */
export function parseYouTubeId(url) {
  if (!url || typeof url !== 'string') return null;
  const patterns = [
    /youtube\.com\/shorts\/([A-Za-z0-9_-]{6,})/,
    /youtube\.com\/watch\?(?:[^#]*&)?v=([A-Za-z0-9_-]{6,})/,
    /youtu\.be\/([A-Za-z0-9_-]{6,})/,
    /youtube(?:-nocookie)?\.com\/embed\/([A-Za-z0-9_-]{6,})/,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m) return m[1];
  }
  return null;
}

/**
 * 使用括號平衡掃描器從 HTML 中安全擷取 ytInitialData JSON（避開字串內的括號與跳脫字元）
 */
function extractYtInitialData(html) {
  const markers = ['var ytInitialData = ', 'window["ytInitialData"] = ', "window['ytInitialData'] = "];
  let startIdx = -1;
  for (const marker of markers) {
    const idx = html.indexOf(marker);
    if (idx !== -1) {
      startIdx = html.indexOf('{', idx + marker.length);
      if (startIdx !== -1) break;
    }
  }
  if (startIdx === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const rawJson = html.slice(startIdx, i + 1);
        return JSON.parse(rawJson);
      }
    }
  }
  return null;
}

/** 從 lockupViewModel 提取影片資訊（YouTube 2026+ 新版播放清單格式） */
function parseLockupViewModel(l) {
  const tapCmd = l.rendererContext?.commandContext?.onTap?.innertubeCommand;
  const videoId =
    l.contentId ||
    tapCmd?.watchEndpoint?.videoId ||
    tapCmd?.reelWatchEndpoint?.videoId ||
    '';
  const title = l.metadata?.lockupMetadataViewModel?.title?.content || '';
  let duration = '';
  const overlays = l.contentImage?.thumbnailViewModel?.overlays || [];
  for (const ov of overlays) {
    const badges = ov.thumbnailBottomOverlayViewModel?.badges || [];
    for (const b of badges) {
      const text = b.thumbnailBadgeViewModel?.text;
      if (text && /^\d+:\d+(?::\d+)?$/.test(text.trim())) {
        duration = text.trim();
        break;
      }
    }
    if (duration) break;
  }
  return { videoId, title, duration };
}

/** 依文件順序遞迴遍歷 ytInitialData，收集 playlistVideoRenderer / lockupViewModel 與偵測續頁 */
function collectPlaylistVideos(data) {
  const videos = [];
  let hasContinuation = false;

  function pushVideo(videoId, title, duration) {
    const cleanTitle = (title || '').trim();
    if (
      videoId &&
      cleanTitle &&
      cleanTitle !== '[Deleted video]' &&
      cleanTitle !== '[Private video]'
    ) {
      videos.push({
        videoId,
        title: cleanTitle,
        duration: (duration || '').trim(),
      });
    }
  }

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.continuationItemRenderer) {
      hasContinuation = true;
    }
    if (node.playlistVideoRenderer) {
      const v = node.playlistVideoRenderer;
      const title =
        v.title?.runs?.map((r) => r.text).join('') ||
        v.title?.simpleText ||
        '';
      pushVideo(v.videoId, title, v.lengthText?.simpleText || '');
      return;
    }
    if (node.lockupViewModel) {
      const parsed = parseLockupViewModel(node.lockupViewModel);
      pushVideo(parsed.videoId, parsed.title, parsed.duration);
      return;
    }
    for (const key of Object.keys(node)) {
      walk(node[key]);
    }
  }

  walk(data);
  return { videos, hasContinuation };
}

/** 簡易 XML 實體解碼 */
function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

/** 備援方案：解析 YouTube Playlist RSS feed */
async function fetchPlaylistViaRss(playlistId) {
  const url = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`;
  const res = await fetch(url, { headers: FETCH_HEADERS });
  if (!res.ok) return [];
  const xml = await res.text();
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)];
  const videos = [];
  for (const [, block] of entries) {
    const idMatch = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
    if (idMatch && titleMatch) {
      videos.push({
        videoId: idMatch[1].trim(),
        title: decodeXmlEntities(titleMatch[1].trim()),
        duration: '',
      });
    }
  }
  return videos;
}

/** 從 YouTube 取得播放清單項目（HTML 為主、RSS 為備援） */
async function fetchPlaylistItems(playlistId, sectionId) {
  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  let videos = [];

  try {
    const res = await fetch(url, { headers: FETCH_HEADERS });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const html = await res.text();
    const initialData = extractYtInitialData(html);
    if (initialData) {
      const parsed = collectPlaylistVideos(initialData);
      videos = parsed.videos;
      if (parsed.hasContinuation) {
        console.warn(
          `[WARN] 區段 "${sectionId}" (${playlistId}) 偵測到 continuationItemRenderer（超過 100 首），HTML 解析僅取得前段曲目。`
        );
      }
    }
  } catch (err) {
    console.warn(`[WARN] 區段 "${sectionId}" HTML 抓取失敗 (${err.message})，改試 RSS 備援...`);
  }

  if (videos.length === 0) {
    try {
      videos = await fetchPlaylistViaRss(playlistId);
      if (videos.length > 0) {
        console.warn(`[INFO] 區段 "${sectionId}" 改由 RSS 備援取得 ${videos.length} 首（RSS 不含曲長）。`);
      }
    } catch (err) {
      console.warn(`[WARN] 區段 "${sectionId}" RSS 備援亦失敗 (${err.message})。`);
    }
  }

  return videos;
}

/** 解析 CLI 參數 */
function parseArgs(argv) {
  const opts = {
    dry: false,
    section: null,
    overwriteTitles: false,
  };
  for (const arg of argv) {
    if (arg === '--dry') opts.dry = true;
    else if (arg === '--overwrite-titles') opts.overwriteTitles = true;
    else if (arg.startsWith('--section=')) opts.section = arg.slice('--section='.length).trim();
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const raw = await fs.readFile(MUSIC_JSON_PATH, 'utf8');
  const data = JSON.parse(raw);

  if (!Array.isArray(data.sections)) {
    throw new Error('music.json 格式錯誤：缺少 sections 陣列');
  }

  const today = new Date().toISOString().slice(0, 10);
  let anyChanged = false;
  let hasError = false;

  for (const section of data.sections) {
    if (opts.section && section.id !== opts.section) continue;
    if (!section.playlistId) continue;

    const fetched = await fetchPlaylistItems(section.playlistId, section.id);
    if (fetched.length === 0) {
      console.error(
        `[ERROR] 區段 "${section.id}" (${section.playlistId}) 取得 0 首曲目，已略過更新以免清空既有資料。`
      );
      hasError = true;
      continue;
    }

    const existingTracks = Array.isArray(section.tracks) ? section.tracks : [];
    const existingByVid = new Map();
    for (const track of existingTracks) {
      const vid = parseYouTubeId(track.url);
      if (vid && !existingByVid.has(vid)) {
        existingByVid.set(vid, track);
      }
    }

    const seenVids = new Set();
    const nextTracks = [];
    const addedSamples = [];
    let addedCount = 0;
    let keptCount = 0;

    for (const item of fetched) {
      // 同一清單若不小心有重複影片 ID，保留首次出現順序
      if (seenVids.has(item.videoId)) continue;
      seenVids.add(item.videoId);

      const prev = existingByVid.get(item.videoId);
      if (prev) {
        keptCount++;
        const merged = {
          ...prev,
          title: opts.overwriteTitles ? item.title : prev.title,
          kind: 'youtube',
          url: `https://www.youtube.com/watch?v=${item.videoId}`,
        };
        if (item.duration) {
          merged.duration = item.duration;
        }
        nextTracks.push(merged);
      } else {
        addedCount++;
        if (addedSamples.length < 5) {
          addedSamples.push(`${item.title} (${item.duration || 'N/A'})`);
        }
        const created = {
          id: `yt-${item.videoId}`,
          title: item.title,
          artist: 'Hugo Lin 林雨果',
          kind: 'youtube',
          url: `https://www.youtube.com/watch?v=${item.videoId}`,
        };
        if (item.duration) {
          created.duration = item.duration;
        }
        if (Array.isArray(section.novelSlugs) && section.novelSlugs.length === 1) {
          created.novelSlug = section.novelSlugs[0];
        }
        nextTracks.push(created);
      }
    }

    const removedCount = [...existingByVid.keys()].filter((vid) => !seenVids.has(vid)).length;

    console.log(
      `[${section.id}] playlist=${section.playlistId} | fetched=${nextTracks.length} | +${addedCount} ~${keptCount} -${removedCount}`
    );
    if (addedSamples.length > 0) {
      for (const sample of addedSamples) {
        console.log(`  + ${sample}`);
      }
      if (addedCount > addedSamples.length) {
        console.log(`  ... 另有 ${addedCount - addedSamples.length} 首新增`);
      }
    }

    if (!opts.dry) {
      section.tracks = nextTracks;
      section.syncedAt = today;
      anyChanged = true;
    }
  }

  if (opts.dry) {
    console.log('\n(--dry 模式：未寫入 site/src/data/music.json)');
  } else if (anyChanged) {
    await fs.writeFile(MUSIC_JSON_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
    console.log(`\n已更新 ${path.relative(ROOT, MUSIC_JSON_PATH)}`);
  } else {
    console.log('\n沒有需要寫入的變更。');
  }

  if (hasError) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});

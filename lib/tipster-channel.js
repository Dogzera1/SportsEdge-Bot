'use strict';
/**
 * tipster-channel.js — reads the AZULAO public Telegram channel through its web preview (t.me/s), which needs no
 * login. Messages come out in the shape of a Telegram Desktop export, so lib/tipster-sim treats both alike.
 */
const CHANNEL = 'azulaotips';
const HTTP_TIMEOUT_MS = 15000;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#33': '!', nbsp: ' ' };

const plainText = (html) => html.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')
  .replace(/&(#?\w+);/g, (whole, name) => ENTITIES[name] ?? whole).trim();

function parsePage(html) {
  return html.split(/(?=<div class="tgme_widget_message_wrap)/).slice(1).map((block) => {
    const id = Number(block.match(/data-post="[^"/]+\/(\d+)"/)?.[1]);
    const at = Date.parse(block.match(/<time datetime="([^"]+)" class="time/)?.[1]);
    // A reply also quotes the original in a text block of its own (js-message_reply_text).
    const text = block.match(/<div class="tgme_widget_message_text js-message_text[^>]*>([\s\S]*?)<\/div>/)?.[1];
    const photos = [...block.matchAll(/tgme_widget_message_photo_wrap[^>]*background-image:url\('([^']+)'\)/g)]
      .map((m) => m[1]);
    const reply = Number(block.match(/tgme_widget_message_reply[^>]*href="[^"]*\/(\d+)"/)?.[1]);
    return { id, date_unixtime: String(at / 1000), date: new Date(at).toLocaleString('sv-SE').replace(' ', 'T'),
      text: plainText(text || ''), ...(photos.length && { photo: photos[0], photos: photos.length }),
      ...(reply && { reply_to_message_id: reply }) };
  }).filter((m) => m.id && Number.isFinite(Number(m.date_unixtime)));
}

async function fetchPage({ before = null, fetchImpl = fetch } = {}) {
  const url = `https://t.me/s/${CHANNEL}${before ? `?before=${before}` : ''}`;
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`t.me HTTP ${r.status}`);
  const messages = parsePage(await r.text());
  // An empty first page means the layout or the channel changed, not that there is nothing new.
  if (!messages.length && !before) throw new Error('t.me sem mensagens (pagina mudou?)');
  return messages;
}

/** Messages from the newest back to the first one that satisfies done(message), oldest first. */
async function fetchBack(done, { fetchImpl = fetch } = {}) {
  const byId = new Map();
  let before = null;
  for (;;) {
    const page = await fetchPage({ before, fetchImpl });
    for (const m of page) byId.set(m.id, m);
    if (!page.length || page.some(done)) break;
    before = Math.min(...page.map((m) => m.id));
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

module.exports = { CHANNEL, parsePage, fetchPage, fetchBack };

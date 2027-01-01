// Read-only Reddit bot: OAuth against the official Data API, then paced listing and comment reads.
import { state } from './store.mjs';
import { fetchJson, logWarn, UserError } from './util.mjs';

const TOKEN_URL = () => process.env.REDDIT_TOKEN_URL || 'https://www.reddit.com/api/v1/access_token';
const API = () => process.env.REDDIT_API_BASE || 'https://oauth.reddit.com';
const GAP_MS = () => (process.env.REDDIT_PACING === 'off' ? 0 : 1100);
const COMMENT_THREADS = () => Math.min(20, Math.max(0, Number(process.env.REDDIT_COMMENT_THREADS) || 20));

let token = { value: '', exp: 0, owner: '' };
let nextAt = 0;
let chain = Promise.resolve();

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export function redditBotConfig(conf = state.settings?.reddit) {
  const clientId = String(conf?.clientId || process.env.REDDIT_CLIENT_ID || '').trim();
  const clientSecret = String(conf?.clientSecret || process.env.REDDIT_CLIENT_SECRET || '').trim();
  const username = String(conf?.username || process.env.REDDIT_USERNAME || '').trim();
  const password = String(conf?.password || process.env.REDDIT_PASSWORD || '').trim();
  const userAgent = String(conf?.userAgent || process.env.REDDIT_USER_AGENT || 'nodejs:leafarr:0.6.8 (self-hosted book request manager)').trim();
  const enabled = conf?.enabled !== false && !!clientId && !!clientSecret;
  return { enabled, clientId, clientSecret, username, password, userAgent };
}

export const redditBotEnabled = (conf) => redditBotConfig(conf).enabled;

function ownerOf(conf) {
  return `${conf.clientId}:${conf.username}`;
}

async function pace() {
  const wait = nextAt - Date.now();
  if (wait > 0) await sleep(wait);
  nextAt = Date.now() + GAP_MS();
}

function enqueue(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function requestToken(conf) {
  const body = new URLSearchParams();
  if (conf.username && conf.password) {
    body.set('grant_type', 'password');
    body.set('username', conf.username);
    body.set('password', conf.password);
  } else {
    body.set('grant_type', 'client_credentials');
  }
  const basic = Buffer.from(`${conf.clientId}:${conf.clientSecret}`).toString('base64');
  let data;
  try {
    data = await fetchJson(TOKEN_URL(), {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': conf.userAgent,
      },
      body,
    }, 20000);
  } catch (e) {
    if (e.status === 401 || e.status === 403) throw new UserError('reddit_bad_key');
    throw new UserError('reddit_unreachable');
  }
  if (!data?.access_token) throw new UserError('reddit_bad_key');
  token = {
    value: data.access_token,
    exp: Date.now() + Math.max(30, Number(data.expires_in) || 3600) * 1000 - 60e3,
    owner: ownerOf(conf),
  };
  return token.value;
}

async function accessToken(conf = redditBotConfig()) {
  if (!conf.enabled) throw new UserError('reddit_not_configured');
  if (token.value && token.owner === ownerOf(conf) && Date.now() < token.exp) return token.value;
  return requestToken(conf);
}

export async function redditGet(path, conf = redditBotConfig()) {
  return enqueue(async () => {
    await pace();
    const bearer = await accessToken(conf);
    const url = `${API()}${path}${path.includes('?') ? '&' : '?'}raw_json=1`;
    try {
      return await fetchJson(url, {
        headers: { authorization: `Bearer ${bearer}`, 'user-agent': conf.userAgent },
      }, 20000);
    } catch (e) {
      if (e.status === 401) {
        token = { value: '', exp: 0, owner: '' };
        const retry = await accessToken(conf);
        return fetchJson(url, {
          headers: { authorization: `Bearer ${retry}`, 'user-agent': conf.userAgent },
        }, 20000);
      }
      if (e.status === 429) throw new UserError('reddit_rate_limited');
      throw new UserError('reddit_error', { status: e.status || 0 });
    }
  });
}

export async function testRedditBot(conf = redditBotConfig()) {
  const listing = await redditGet('/r/Fantasy/hot?limit=1', conf);
  const title = listing?.data?.children?.[0]?.data?.title || '';
  let username = '';
  if (conf.username) {
    const me = await redditGet('/api/v1/me', conf).catch(() => null);
    username = me?.name || conf.username;
  }
  return { ok: true, username, sample: title };
}

function walkComments(nodes, out) {
  for (const node of nodes || []) {
    if (node?.kind !== 't1') continue;
    const body = node.data?.body || '';
    if (body && body !== '[deleted]' && body !== '[removed]') out.push(body);
    const replies = node.data?.replies?.data?.children;
    if (replies) walkComments(replies, out);
  }
}

const interesting = (post) => /recommend|review|worth|suggest|best|similar|\bread\b|book|novel|series|what are you reading/i.test(`${post.title || ''} ${post.link_flair_text || ''}`);

export async function readSubredditDocs(subreddit, conf = redditBotConfig()) {
  if (!conf.enabled) throw new UserError('reddit_not_configured');
  const docs = [];
  const posts = [];
  for (const sort of ['hot', 'new']) {
    const listing = await redditGet(`/r/${encodeURIComponent(subreddit)}/${sort}?limit=50`, conf);
    for (const child of listing?.data?.children || []) {
      const post = child?.data || {};
      if (!post.id || posts.some((p) => p.id === post.id)) continue;
      posts.push(post);
      docs.push({ id: post.id, title: post.title || '', text: post.selftext || '', subreddit });
    }
  }
  const chosen = [
    ...posts.filter(interesting),
    ...posts.filter((post) => !interesting(post)),
  ].slice(0, COMMENT_THREADS());
  for (const post of chosen) {
    try {
      const thread = await redditGet(`/comments/${encodeURIComponent(post.id)}?limit=80&depth=3&sort=top`, conf);
      const comments = [];
      walkComments(thread?.[1]?.data?.children, comments);
      for (const text of comments) docs.push({ id: post.id, title: '', text, subreddit });
    } catch (e) {
      logWarn(`Reddit comments for ${post.id} failed:`, e.code || e.message);
    }
  }
  return docs;
}

export function resetRedditBot() {
  token = { value: '', exp: 0, owner: '' };
  nextAt = 0;
}

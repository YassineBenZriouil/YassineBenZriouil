#!/usr/bin/env node
// Generates the GitHub stats panels for the profile README in the YBZ Design System:
// black and white only, flat, depth from surface luminance, system fonts.
//
//   GITHUB_TOKEN=... node scripts/stats.mjs [username]
//
// Writes assets/stats-dark.svg and assets/stats-light.svg. Zero dependencies (Node 20+).

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const USERNAME = process.argv[2] || process.env.GITHUB_USERNAME || 'YassineBenZriouil';
const TOKEN = process.env.GITHUB_TOKEN;

if (!TOKEN) {
  console.error('stats: GITHUB_TOKEN is not set. Export a token that can read the user\'s contributions, e.g.');
  console.error('  GITHUB_TOKEN=$(gh auth token) node scripts/stats.mjs');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Data

async function gql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      authorization: `bearer ${TOKEN}`,
      'content-type': 'application/json',
      'user-agent': 'profile-stats-generator',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(`GitHub GraphQL: ${json.errors.map((e) => e.message).join('; ')}`);
  return json.data;
}

async function fetchStats(login) {
  const base = await gql(
    `query($login: String!) {
      user(login: $login) {
        name
        createdAt
        followers { totalCount }
        repositories(ownerAffiliations: OWNER, privacy: PUBLIC) { totalCount }
        pullRequests { totalCount }
        contributionsCollection {
          contributionYears
          contributionCalendar { totalContributions }
        }
      }
    }`,
    { login },
  );
  const user = base.user;
  if (!user) throw new Error(`stats: user "${login}" not found`);

  // Contribution counts are per year at most, so ask for each year the account has been active.
  let commits = 0;
  const days = new Map(); // date -> contribution count, for the longest streak
  for (const year of user.contributionsCollection.contributionYears) {
    const from = new Date(Date.UTC(year, 0, 1)).toISOString();
    const to = new Date(Math.min(Date.UTC(year + 1, 0, 1) - 1, Date.now())).toISOString();
    const y = await gql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            totalCommitContributions
            restrictedContributionsCount
            contributionCalendar { weeks { contributionDays { date contributionCount } } }
          }
        }
      }`,
      { login, from, to },
    );
    const c = y.user.contributionsCollection;
    commits += c.totalCommitContributions;
    for (const week of c.contributionCalendar.weeks) {
      for (const d of week.contributionDays) days.set(d.date, d.contributionCount);
    }
  }

  // Longest run of consecutive days with at least one contribution.
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const date of [...days.keys()].sort()) {
    if (days.get(date) > 0) {
      const t = Date.parse(date);
      run = prev !== null && t - prev === 86400000 ? run + 1 : 1;
      prev = t;
      longest = Math.max(longest, run);
    } else {
      run = 0;
      prev = null;
    }
  }

  // Owned, non-fork repositories: stars (public only) and language bytes (all the token can see).
  let stars = 0;
  const bytes = new Map();
  let cursor = null;
  do {
    const page = await gql(
      `query($login: String!, $cursor: String) {
        user(login: $login) {
          repositories(ownerAffiliations: OWNER, isFork: false, first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              isPrivate
              stargazerCount
              languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
                edges { size node { name } }
              }
            }
          }
        }
      }`,
      { login, cursor },
    );
    const repos = page.user.repositories;
    for (const repo of repos.nodes) {
      if (!repo.isPrivate) stars += repo.stargazerCount;
      for (const { size, node } of repo.languages.edges) {
        bytes.set(node.name, (bytes.get(node.name) || 0) + size);
      }
    }
    cursor = repos.pageInfo.hasNextPage ? repos.pageInfo.endCursor : null;
  } while (cursor);

  const total = [...bytes.values()].reduce((a, b) => a + b, 0);
  const ranked = [...bytes.entries()].sort((a, b) => b[1] - a[1]);
  const TOP = 6;
  const languages = ranked.slice(0, TOP).map(([name, size]) => ({ name, share: size / total }));
  const rest = ranked.slice(TOP).reduce((a, [, size]) => a + size, 0);
  if (rest > 0) languages.push({ name: 'Other', share: rest / total, other: true });

  // Started in 2020, before this account existed; count from then, not from createdAt.
  const START_YEAR = 2020;
  const years = new Date().getUTCFullYear() - START_YEAR;

  return {
    login,
    name: user.name || login,
    since: START_YEAR,
    metrics: [
      { label: 'Commits', value: commits },
      { label: 'Pull requests', value: user.pullRequests.totalCount },
      { label: 'Contributions, 12 months', value: user.contributionsCollection.contributionCalendar.totalContributions },
      { label: 'Longest streak, days', value: longest },
      { label: 'Public repos', value: user.repositories.totalCount },
      { label: 'Stars earned', value: stars },
      { label: 'Followers', value: user.followers.totalCount },
      { label: 'Years on GitHub', value: years },
    ],
    languages,
  };
}

// ---------------------------------------------------------------------------
// Formatting

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function compact(n, decimals = 0) {
  if (decimals) return n.toFixed(decimals);
  const units = [
    [1e9, 'b'],
    [1e6, 'm'],
    [1e3, 'k'],
  ];
  for (const [size, suffix] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')}${suffix}`;
    }
  }
  return String(Math.round(n));
}

const pct = (share) => {
  const p = share * 100;
  return p < 1 ? '<1%' : `${p.toFixed(p < 10 ? 1 : 0).replace(/\.0$/, '')}%`;
};

// ---------------------------------------------------------------------------
// Themes: values from YBZ Design System tokens (colors.dark / colors.light).

const THEMES = {
  dark: {
    page: '#000000',
    card: '#111111',
    border: '#1e1e1e',
    track: '#0a0a0a',
    hero: '#ffffff',
    heroInk: '#000000',
    heroLabel: '#4a4a4a',
    primary: '#ffffff',
    secondary: '#c7c7c7',
    muted: '#8a8a8a',
    // Language ramp, strongest first; "Other" is hatched.
    ramp: ['#ffffff', '#c7c7c7', '#999999', '#6e6e6e', '#4a4a4a', '#2a2a2a'],
    hatch: '#4a4a4a',
  },
  light: {
    page: '#ffffff',
    card: '#f5f5f7',
    border: '#e5e5e5',
    track: '#ffffff',
    hero: '#1d1d1f',
    heroInk: '#ffffff',
    heroLabel: '#aeaeb2',
    primary: '#1d1d1f',
    secondary: '#555555',
    muted: '#6e6e73',
    ramp: ['#1d1d1f', '#48484a', '#6e6e73', '#8e8e93', '#aeaeb2', '#d1d1d6'],
    hatch: '#8e8e93',
  },
};

const SANS = "ui-sans-serif, system-ui, -apple-system, 'SF Pro Display', 'Segoe UI', sans-serif";
const MONO = "ui-monospace, 'SF Mono', Menlo, monospace";

// ---------------------------------------------------------------------------
// Rendering

const W = 1200;
const PAD = 40;
const GAP = 16;
const COLS = 4;
const TILE_W = (W - PAD * 2 - GAP * (COLS - 1)) / COLS; // 268
const TILE_H = 128;
const HEADER_H = 96;
const LANG_H = 172;

function render(stats, mode) {
  const t = THEMES[mode];
  const rows = Math.ceil(stats.metrics.length / COLS);
  const gridY = PAD + HEADER_H;
  const langY = gridY + rows * TILE_H + (rows - 1) * GAP + GAP;
  const H = langY + LANG_H + PAD;

  const out = [];
  const summary = stats.metrics.map((m) => `${m.label}: ${compact(m.value, m.decimals)}`).join(', ');
  const langSummary = stats.languages.map((l) => `${l.name} ${pct(l.share)}`).join(', ');

  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" role="img" aria-labelledby="title desc">`,
    `<title id="title">GitHub stats for ${esc(stats.name)}</title>`,
    `<desc id="desc">${esc(summary)}. Top languages by bytes of code: ${esc(langSummary)}.</desc>`,
    `<defs>`,
    `<pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="${t.card}"/><rect width="2" height="6" fill="${t.hatch}"/></pattern>`,
    `<clipPath id="bar"><rect x="${PAD + 24}" y="${langY + 72}" width="${W - PAD * 2 - 48}" height="12" rx="6"/></clipPath>`,
    `</defs>`,
    `<style>`,
    `text{font-family:${SANS};-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}`,
    `.label{font-size:11px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;fill:${t.muted}}`,
    `.headline{font-size:32px;font-weight:700;letter-spacing:-.04em;fill:${t.primary}}`,
    `.caption{font-size:13px;font-weight:400;fill:${t.muted}}`,
    `.value{font-size:48px;font-weight:700;letter-spacing:-.04em;font-variant-numeric:tabular-nums;fill:${t.primary}}`,
    `.hero .value{fill:${t.heroInk}}.hero .label{fill:${t.heroLabel}}`,
    `.lang{font-size:14px;font-weight:500;letter-spacing:-.01em;fill:${t.primary}}`,
    `.share{font-family:${MONO};font-size:12px;font-variant-numeric:tabular-nums;fill:${t.secondary}}`,
    `</style>`,
    mode === 'light'
      ? `<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="15.5" fill="${t.page}" stroke="${t.border}"/>`
      : `<rect width="${W}" height="${H}" rx="16" fill="${t.page}"/>`,
  );

  // Header
  out.push(
    `<text class="label" x="${PAD}" y="${PAD + 12}">GitHub · @${esc(stats.login)}</text>`,
    `<text class="headline" x="${PAD - 2}" y="${PAD + 56}">Building in public since ${esc(stats.since)}.</text>`,
    `<text class="label" x="${W - PAD}" y="${PAD + 12}" text-anchor="end">All years, public and private</text>`,
  );

  // Metric tiles. The first one is the inverse tile, like the banner's terminal.
  stats.metrics.forEach((m, i) => {
    const x = PAD + (i % COLS) * (TILE_W + GAP);
    const y = gridY + Math.floor(i / COLS) * (TILE_H + GAP);
    const hero = i === 0;
    out.push(
      `<g${hero ? ' class="hero"' : ''}>`,
      hero
        ? `<rect x="${x}" y="${y}" width="${TILE_W}" height="${TILE_H}" rx="16" fill="${t.hero}"/>`
        : `<rect x="${x + 0.5}" y="${y + 0.5}" width="${TILE_W - 1}" height="${TILE_H - 1}" rx="15.5" fill="${t.card}" stroke="${t.border}"/>`,
      `<text class="label" x="${x + 24}" y="${y + 36}">${esc(m.label)}</text>`,
      `<text class="value" x="${x + 22}" y="${y + TILE_H - 26}">${esc(compact(m.value, m.decimals))}</text>`,
      `</g>`,
    );
  });

  // Languages card
  const cx = PAD;
  const cw = W - PAD * 2;
  out.push(
    `<rect x="${cx + 0.5}" y="${langY + 0.5}" width="${cw - 1}" height="${LANG_H - 1}" rx="15.5" fill="${t.card}" stroke="${t.border}"/>`,
    `<text class="label" x="${cx + 24}" y="${langY + 40}">Languages</text>`,
    `<text class="label" x="${cx + cw - 24}" y="${langY + 40}" text-anchor="end">By bytes, own repositories</text>`,
  );

  const barX = cx + 24;
  const barW = cw - 48;
  const fills = stats.languages.map((l, i) => (l.other ? 'url(#hatch)' : t.ramp[i] ?? t.ramp[t.ramp.length - 1]));
  out.push(`<g clip-path="url(#bar)">`, `<rect x="${barX}" y="${langY + 72}" width="${barW}" height="12" fill="${t.track}"/>`);
  let bx = barX;
  stats.languages.forEach((l, i) => {
    const w = l.share * barW;
    const last = i === stats.languages.length - 1;
    // A 2px card-coloured gap between segments keeps neighbouring greys apart.
    const segW = Math.max(last ? w : w - 2, 1);
    out.push(`<rect x="${bx.toFixed(2)}" y="${langY + 72}" width="${segW.toFixed(2)}" height="12" fill="${fills[i]}"/>`);
    bx += w;
  });
  out.push(`</g>`);

  // Legend: one column per language, in the same order as the bar.
  const colW = barW / stats.languages.length;
  stats.languages.forEach((l, i) => {
    const x = barX + i * colW;
    const y = langY + 124;
    const swatch = l.other
      ? `<rect x="${x + 0.5}" y="${y - 10.5}" width="11" height="11" rx="3" fill="url(#hatch)" stroke="${t.hatch}"/>`
      : `<rect x="${x}" y="${y - 11}" width="12" height="12" rx="3" fill="${fills[i]}"${mode === 'dark' && i >= 4 ? ` stroke="${t.muted}" stroke-width="1"` : ''}${mode === 'light' && i >= 5 ? ` stroke="${t.muted}" stroke-width="1"` : ''}/>`;
    out.push(
      swatch,
      `<text class="lang" x="${x + 22}" y="${y}">${esc(l.name)}</text>`,
      `<text class="share" x="${x + 22}" y="${y + 24}">${esc(pct(l.share))}</text>`,
    );
  });

  out.push(`</svg>`, '');
  return out.join('\n');
}

// ---------------------------------------------------------------------------

const stats = await fetchStats(USERNAME);
await mkdir(join(ROOT, 'assets'), { recursive: true });
for (const mode of ['dark', 'light']) {
  const file = join(ROOT, 'assets', `stats-${mode}.svg`);
  await writeFile(file, render(stats, mode));
  console.log(`stats: wrote ${file}`);
}
console.log(
  `stats: ${stats.metrics.map((m) => `${m.label.toLowerCase()} ${compact(m.value, m.decimals)}`).join(', ')}`,
);
console.log(`stats: ${stats.languages.map((l) => `${l.name} ${pct(l.share)}`).join(', ')}`);

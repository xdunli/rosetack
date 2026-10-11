#!/usr/bin/env node
// Release body from conventional commit subjects. feat(export): add the native target
// emitters -> "- Add the native target emitters in export (`abc1234`)" Grouped under h2 …
import { execFileSync } from 'node:child_process';

const REPO = process.env.GITHUB_REPOSITORY || 'xdunli/rosetack';
const BASE = `https://github.com/${REPO}`;

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).replace(/\r\n/g, '\n');
const tag = process.argv[2] || process.env.GITHUB_REF_NAME;
if (!tag) {
  console.error('usage: node tools/release-notes.mjs <tag> [previous-tag] [--author]');
  process.exit(1);
}
const withAuthor = process.argv.includes('--author');

let prev = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '';
if (!prev) {
  const tags = git(['tag', '--sort=-v:refname']).split('\n').map((s) => s.trim()).filter(Boolean);
  const i = tags.indexOf(tag);
  if (i >= 0 && tags[i + 1]) prev = tags[i + 1];
}

// The first release compares against the root commit, not a tag - and its
// changelog link is the root commit's own history, not a compare range.
const root = git(['log', '--reverse', '--format=%H', tag]).split('\n').map((s) => s.trim()).filter(Boolean)[0];
const base = prev || root;

const raw = git(['log', '--no-merges', '--format=%H%x1f%an%x1f%s%x1f%b%x1e', `${base}..${tag}`]);

const SECTIONS = [
  ['feat', 'Features'],
  ['fix', 'Bug Fixes'],
  ['perf', 'Performance'],
  ['refactor', 'Changes'],
  ['docs', 'Documentation'],
  ['revert', 'Reverts'],
  ['security', 'Security'],
  ['build', 'Build'],
  ['ci', 'CI'],
  ['test', 'Tests'],
  ['style', 'Styling'],
];

const buckets = new Map();

// Only capitalize plain words: never touch `__rosetackAuth`, `post.reads`, `src/cli`.
const sentence = (s) => {
  const first = s.split(/\s+/)[0] || '';
  return /^[a-z]/.test(s) && !/[._/]/.test(first) ? s[0].toUpperCase() + s.slice(1) : s;
};

for (const record of raw.split('\x1e')) {
  const trimmed = record.trim();
  if (!trimmed) continue;
  const [sha, author, subject, body = ''] = trimmed.split('\x1f');
  if (!subject) continue;

  const m = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/.exec(subject);
  const type = m ? m[1] : '';
  const scope = m && m[3] !== undefined ? m[2] || '' : '';
  let subjectText = m ? m[3] || m[2] : subject;
  if (type === 'chore' && scope === 'release' && /^bump version\b/.test(subjectText)) continue;

  // Issue / PR references: "(#123)" or a trailing " #123".
  const refs = [];
  subjectText = subjectText
    .replace(/\(\s*(?:#(\d+)(?:\s*,?\s*|\s+|$))+\)/g, (whole) => {
      for (const r of whole.matchAll(/#(\d+)/g)) refs.push(r[1]);
      return '';
    })
    .replace(/\s+#(\d+)\b/g, (_w, n) => {
      refs.push(n);
      return '';
    })
    .trim();
  // The body usually carries "Closes #12"; only when the subject had none.
  if (!refs.length) {
    const closes = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/i.exec(body);
    if (closes) refs.push(closes[1]);
  }
  if (!subjectText) continue;

  // A subject may contain literal `<details>` / `<summary>` (e.g. "support
  // bind:open for <details>"). GitHub renders raw HTML in a release body, so an
  // unescaped tag collapsed everything after it into a fold. Wrap the subject in
  // inline code when it has angle brackets, so the tag stays literal text.
  let text = sentence(subjectText);
  if (/[<>]/.test(text)) text = '`' + text.replace(/`/g, '\\`') + '`';
  const tail = (withAuthor ? ` by @${author}` : '')
    + (refs.length ? ' ' + refs.map((n) => `([#${n}](${BASE}/issues/${n}))`).join(' ') : '')
    + ` ([\`${sha.slice(0, 7)}\`](${BASE}/commit/${sha}))`;
  const bullet = scope ? `- ${text} in ${scope}${tail}` : `- ${text}${tail}`;

  // Everything that is not one of the named types (chore, build-less metadata,
  // an unprefixed subject) folds into the ONE "Changes" bucket: two h2s both
  // titled "Changes" made every release read as two changelogs.
  const section = SECTIONS.find(([t]) => t === type) || [type, 'Changes'];
  if (!buckets.has(section[1])) buckets.set(section[1], []);
  buckets.get(section[1]).push(bullet);
}

const lines = [];
for (const [, title] of SECTIONS) {
  const items = buckets.get(title);
  if (!items || !items.length) continue;
  // Oldest first: a release reads as the story of the range.
  lines.push(`## ${title}`, '', ...items.reverse(), '');
}
lines.push(
  prev
    ? `**Full Changelog**: ${BASE}/compare/${prev}...${tag}`
    : `**Full Changelog**: ${BASE}/commits/${root}`,
);
process.stdout.write(`${lines.join('\n')}\n`);

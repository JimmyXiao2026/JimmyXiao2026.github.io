// 把 GitHub 公开仓库抓成静态快照，供首页读取。
// 用法：node scripts/update-repos.mjs
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const USER = 'JimmyXiao2026';
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'repos.json');
const KEEP = ['id', 'name', 'full_name', 'html_url', 'description', 'language',
  'stargazers_count', 'forks_count', 'updated_at', 'pushed_at', 'topics', 'fork', 'archived'];

const headers = { 'User-Agent': 'repo-snapshot', Accept: 'application/vnd.github+json' };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

const res = await fetch(
  `https://api.github.com/users/${USER}/repos?sort=updated&per_page=100&type=owner`,
  { headers }
);
if (!res.ok) {
  console.error(`GitHub API ${res.status}`);
  process.exit(1);
}

const list = (await res.json())
  .filter((r) => !r.fork && r.name !== 'JimmyXiao2026.github.io' && r.name !== USER)
  .map((r) => Object.fromEntries(KEEP.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])));

await writeFile(OUT, JSON.stringify(list, null, 2) + '\n', 'utf8');
console.log(`写入 ${list.length} 个仓库 -> assets/repos.json`);
#!/usr/bin/env node
/**
 * Checks that relative links and images in Markdown files resolve.
 *
 * - Scans every .md file outside node_modules, .git and build output.
 * - Follows relative paths, ignoring http(s):, mailto:, tel:, data: and site-absolute URLs.
 * - For links to another Markdown file, also checks that the #anchor exists.
 * - Skips fenced code blocks and inline code so documentation examples are not treated as links.
 *
 * Usage: node scripts/check-docs-links.mjs [root]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(process.argv[2] ?? process.cwd());
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  'playwright-report',
  'test-results',
  '.turbo',
  '.expo',
]);
const SKIP_PROTOCOL = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i;

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) walk(join(dir, entry.name), files);
      continue;
    }
    if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

/** Removes fenced blocks and inline code spans while preserving line numbers. */
function stripCode(markdown) {
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  return lines
    .map((line) => {
      const fence = /^\s*(?:```|~~~)/.test(line);
      if (fence) {
        inFence = !inFence;
        return '';
      }
      if (inFence) return '';
      return line.replace(/(`+)([^`]*?)\1/g, (match) => ' '.repeat(match.length));
    })
    .join('\n');
}

/** GitHub-style heading slugs, with dedupe suffixes for repeated headings. */
function headingSlugs(markdown) {
  const counts = new Map();
  const slugs = new Set();
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const slug = heading[1]
      .replace(/<[^>]+>/g, '')
      .replace(/[`*_~]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    const seen = counts.get(slug) ?? 0;
    counts.set(slug, seen + 1);
    slugs.add(seen === 0 ? slug : `${slug}-${seen}`);
  }
  return slugs;
}

const files = walk(ROOT);
const slugCache = new Map();

function slugsFor(file) {
  if (!slugCache.has(file)) slugCache.set(file, headingSlugs(readFileSync(file, 'utf8')));
  return slugCache.get(file);
}

const problems = [];
const LINK_PATTERN = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|<(?:img|a)\b[^>]*\b(?:src|href)="([^"]+)"/gi;

for (const file of files) {
  const source = stripCode(readFileSync(file, 'utf8'));
  source.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(LINK_PATTERN)) {
      const rawTarget = (match[1] ?? match[2] ?? '').trim();
      if (!rawTarget || SKIP_PROTOCOL.test(rawTarget) || rawTarget.startsWith('{{')) continue;
      // Angle-bracket targets may contain spaces: <docs/My File.md>
      const target = rawTarget.replace(/^<|>$/g, '');
      const [pathPart, anchor = ''] = target.split('#');
      if (!pathPart && anchor) continue;

      let decodedPath;
      try {
        decodedPath = decodeURIComponent(pathPart.split('?')[0]);
      } catch {
        problems.push({ file, line: index + 1, target, reason: 'invalid URL encoding' });
        continue;
      }
      if (!decodedPath) continue;

      const absolute = resolve(dirname(file), decodedPath);
      if (absolute !== ROOT && !absolute.startsWith(ROOT + sep)) {
        problems.push({ file, line: index + 1, target, reason: 'path escapes the repository' });
        continue;
      }

      let stats;
      try {
        stats = statSync(absolute);
      } catch {
        problems.push({
          file,
          line: index + 1,
          target,
          reason: `missing ${relative(ROOT, absolute) || '.'}`,
        });
        continue;
      }

      if (anchor && stats.isFile() && extname(absolute).toLowerCase() === '.md') {
        let decodedAnchor;
        try {
          decodedAnchor = decodeURIComponent(anchor);
        } catch {
          decodedAnchor = anchor;
        }
        if (!slugsFor(absolute).has(decodedAnchor.toLowerCase())) {
          problems.push({ file, line: index + 1, target, reason: `missing anchor #${decodedAnchor}` });
        }
      }
    }
  });
}

if (problems.length > 0) {
  console.error(`Docs link check failed with ${problems.length} problem(s):\n`);
  for (const problem of problems) {
    console.error(`  ${relative(ROOT, problem.file)}:${problem.line}  ${problem.target}  (${problem.reason})`);
  }
  process.exit(1);
}

console.log(`Docs link check passed: ${files.length} Markdown files, all relative links resolve.`);

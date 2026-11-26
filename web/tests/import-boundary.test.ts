import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';

// Agents never hold send, publish or pay credentials. Provider code (and the
// executor that calls it) lives under lib/server/executor/; nothing reachable
// from lib/server/agents/ may import it, directly or through other modules.

const ROOT = process.cwd();
const AGENTS = join(ROOT, 'lib', 'server', 'agents');
const EXECUTOR = join(ROOT, 'lib', 'server', 'executor');
const CONNECTORS = join(ROOT, 'lib', 'server', 'analytics', 'connectors');
const EXTENSIONS = ['.ts', '.tsx', '/index.ts'];

function files(directory: string): string[] {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

function resolveImport(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@/') ? join(ROOT, specifier.slice(2)) : specifier.startsWith('.') ? resolve(dirname(from), specifier) : null;
  if (!base) return null;
  const bare = base.replace(/\.(ts|tsx|js)$/, '');
  for (const candidate of [base, ...EXTENSIONS.map(extension => bare + extension)]) if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  return null;
}

/** Static and dynamic imports, and re-exports. */
function importsOf(path: string): string[] {
  const source = readFileSync(path, 'utf8');
  const specifiers = [...source.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g)].map(match => match[1] ?? match[2] ?? match[3]);
  return specifiers.map(specifier => resolveImport(path, specifier)).filter((item): item is string => Boolean(item));
}

function reachable(start: string[]): Map<string, string> {
  const parent = new Map<string, string>(start.map(file => [file, '']));
  const queue = [...start];
  while (queue.length) {
    const file = queue.shift()!;
    for (const next of importsOf(file)) if (!parent.has(next)) { parent.set(next, file); queue.push(next); }
  }
  return parent;
}

test('nothing reachable from agents/ imports the executor, its providers or the metric connectors', () => {
  const graph = reachable(files(AGENTS));
  const leaks = [...graph.keys()].filter(file => file.startsWith(EXECUTOR) || file.startsWith(CONNECTORS));
  const chain = (file: string) => { const steps = [file]; while (graph.get(steps[0])) steps.unshift(graph.get(steps[0])!); return steps.map(step => relative(ROOT, step)).join(' → '); };
  assert.deepEqual(leaks.map(chain), []);
  assert.ok(graph.size > 20, 'the import graph was actually walked');
});

test('the boundary check catches a direct import', () => {
  // A synthetic file that imports a provider must be flagged by the same resolver.
  const fake = join(AGENTS, '__probe__.ts');
  const resolved = resolveImport(fake, '../executor/providers/fake');
  assert.ok(resolved?.startsWith(EXECUTOR));
  assert.equal(resolveImport(fake, '@/lib/server/executor/providers/email')?.startsWith(EXECUTOR), true);
});

test('provider credentials are read only under executor/providers', () => {
  const offenders = files(join(ROOT, 'lib')).filter(file => !file.startsWith(join(EXECUTOR, 'providers')) && !file.startsWith(CONNECTORS))
    .filter(file => /process\.env\.(RESEND|POSTMARK|SMTP|GMAIL|GOOGLE_OAUTH|MS_GRAPH|LUMA|LINKEDIN|X_API|STRIPE|HUBSPOT)_/i.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders.map(file => relative(ROOT, file)), []);
});

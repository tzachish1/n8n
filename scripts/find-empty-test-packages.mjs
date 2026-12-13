#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function* walk(dir, depth = 0) {
	if (depth > 12) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const p = join(dir, e.name);
		if (e.isDirectory()) {
			if (
				e.name === 'node_modules' ||
				e.name === 'dist' ||
				e.name === '.turbo' ||
				e.name === 'coverage' ||
				e.name === '.git' ||
				e.name === '.pnpm-store'
			)
				continue;
			yield* walk(p, depth + 1);
		} else if (e.isFile()) {
			yield p;
		}
	}
}

function hasTestFiles(pkgDir) {
	for (const file of walk(pkgDir)) {
		if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) return file;
	}
	return null;
}

function findPackageJsons() {
	const out = [];
	const packagesRoot = join(repoRoot, 'packages');
	try {
		if (!statSync(packagesRoot).isDirectory()) {
			throw new Error(`Expected directory at ${packagesRoot}`);
		}
	} catch (error) {
		throw new Error(
			`Required packages directory not found at ${packagesRoot}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const roots = [packagesRoot, join(repoRoot, 'cypress')];
	for (const r of roots) {
		try {
			statSync(r);
		} catch {
			continue;
		}
		for (const file of walk(r)) {
			if (
				basename(file) === 'package.json' &&
				!file.split(sep).includes('template')
			) {
				out.push(file);
			}
		}
	}
	return out;
}

const empty = [];
const populated = [];
for (const pj of findPackageJsons()) {
	let json;
	try {
		json = JSON.parse(readFileSync(pj, 'utf8'));
	} catch {
		continue;
	}
	const t = json?.scripts?.test;
	if (typeof t !== 'string') continue;
	if (!/(^|[\s&;])jest($|[\s&;-])/.test(t)) continue;
	if (/--passWithNoTests/.test(t)) continue;
	const dir = dirname(pj);
	const sample = hasTestFiles(dir);
	if (!sample) {
		empty.push({ name: json.name, dir: relative(repoRoot, dir), test: t });
	} else {
		populated.push({ name: json.name, sample: relative(repoRoot, sample) });
	}
}

console.log('## Packages with "test: jest" (no --passWithNoTests) and ZERO test files:');
for (const p of empty) console.log(`  ${p.name}  (test=${JSON.stringify(p.test)})  :: ${p.dir}`);
console.log(`\nTotal empty: ${empty.length}`);
console.log(`Total with tests: ${populated.length}`);

import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

export type Reply = { stdout?: string; stderr?: string; exit?: number };
// Replies by command: "status --json", "status", "query", "sync", "index",
// "init" and "init --base". Each call takes the first reply; the last repeats.
export type Replies = Record<string, Reply[]>;

const ENGINE = "b".repeat(64);
const REPO = "github.com/example/project";

// Each form below is what sjawhar/codegraph 20b92f5a (PR #9) printed in a run
// of its built CLI on a synthetic checkout, with the paths replaced; the
// listed ones are the s1 status fix's (2457fb580). The rows are the refusal
// contract's: a status fault, an unreadable source list, a source list without
// bucket provenance, and a listed checkout with no base.
const SOURCES_FAILED =
	"codegraph-bases sources failed: fixture bucket unavailable\n";
const INIT_INTRO = "┌  Initializing CodeGraph\n";
const NO_PROVENANCE =
	'base-missing: Cannot verify source list bucket provenance. Run "codegraph-bases prepare" for this checkout.';
const NO_BASE = 'base-missing: Run "codegraph-bases prepare" for this checkout';

const REPLAY = `
const fs = require('node:fs');
const [action, ...args] = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([process.argv[1], action, ...args]) + '\\n');
const key = action + (args.includes('--json') ? ' --json' : args.includes('--base') ? ' --base' : '');
const file = process.env.FIXTURE_REPLIES;
const replies = JSON.parse(fs.readFileSync(file, 'utf8'));
const queue = replies[key] ?? [];
if (queue.length === 0) {
  console.error('fixture has no reply for ' + key);
  process.exit(97);
}
const reply = queue.length > 1 ? queue.shift() : queue[0];
fs.writeFileSync(file, JSON.stringify(replies));
process.stdout.write(reply.stdout ?? '');
process.stderr.write(reply.stderr ?? '');
process.exit(reply.exit ?? 0);
`;

type Workspace = { cli: string; dir: string; root: string; store: string };

// Replaces the fixture CLI behind ws.cli with one that prints the given replies.
export function contract_cli(ws: Workspace, replies: Replies) {
	const file = join(ws.dir, "replies.json");
	writeFileSync(file, JSON.stringify(replies));
	writeFileSync(ws.cli, `#!${process.execPath}\n${REPLAY}`);
	vi.stubEnv("FIXTURE_REPLIES", file);
}

export function contract_forms(ws: Workspace) {
	const root = realpathSync(ws.root);
	const config = join(ws.store, "shared.json");
	const report = (fields: object) =>
		JSON.stringify({
			initialized: false,
			version: "1.6.7",
			projectPath: root,
			indexPath: join(root, ".codegraph"),
			lastIndexed: null,
			...fields,
		});
	const shared = (state: string) => ({
		mode: "shared",
		repo: REPO,
		store: join(ws.store, ENGINE),
		engine: ENGINE,
		generation: null,
		differences: null,
		publicationRevision: null,
		state,
	});
	const unreadable = `Expected repositories array in ${config}`;
	// In the status fix's cases A and F, status names the shared config's own
	// store field, which can be any path: here one outside the config's
	// directory.
	const config_store = join(ws.dir, "consumer", "a".repeat(64));
	const listed_no_base = (stderr: string) => ({
		status: {
			stdout: report({ ...shared("base-missing"), store: config_store }),
			stderr,
		},
		plain_status: { stdout: `⚠ ${NO_BASE}\n`, stderr },
		query: { stderr: `${stderr}✗ Search failed: ${NO_BASE}\n`, exit: 1 },
	});
	return {
		config,
		shared_status: (state: string): Reply => ({
			stdout: report({ ...shared(state), initialized: state === "ready" }),
		}),
		// A shared read that throws: one JSON object, the label or "unknown".
		fault_status: (state: string, detail: string): Reply => ({
			stdout: report(shared(state)),
			stderr: `✗ Failed to get status: ${detail}\n`,
			exit: 1,
		}),
		// No JSON: status cannot tell whether the checkout is shared.
		unreadable_status: {
			stderr: `✗ Failed to get status: ${unreadable}\n`,
			exit: 1,
		},
		unreadable_query: { stderr: `✗ Search failed: ${unreadable}\n`, exit: 1 },
		unreadable_init: {
			stdout: INIT_INTRO,
			stderr: `✗ Failed: ${unreadable}\n`,
			exit: 1,
		},
		// status reports a checkout without verified provenance as unlisted.
		no_provenance_status: { stdout: report({}), stderr: SOURCES_FAILED },
		no_provenance_sync: {
			stderr: `${SOURCES_FAILED}✗ Failed to sync: ${NO_PROVENANCE}\n`,
			exit: 1,
		},
		no_provenance_init: {
			stdout: INIT_INTRO,
			stderr: `${SOURCES_FAILED}✗ Failed: ${NO_PROVENANCE}\n`,
			exit: 1,
		},
		no_provenance_index: {
			stderr: `${SOURCES_FAILED}✗ Failed to index: ${NO_PROVENANCE}\n`,
			exit: 1,
		},
		no_base_sync: { stderr: `✗ Failed to sync: ${NO_BASE}\n`, exit: 1 },
		no_base_init: {
			stdout: INIT_INTRO,
			stderr: `✗ Failed: ${NO_BASE}\n`,
			exit: 1,
		},
		no_base_plain_status: { stdout: `⚠ ${NO_BASE}\n` },
		// The s1 status fix (fork commit 2457fb580, not yet on #9's head
		// 20b92f5a) reports a checkout without bucket provenance as listed with no
		// base, in status and in reads. The forms above stay: the adapter reads
		// both.
		listed_no_provenance_status: {
			stdout: report(shared("base-missing")),
			stderr: SOURCES_FAILED,
		},
		listed_no_provenance_plain_status: {
			stdout: `⚠ ${NO_PROVENANCE}\n`,
			stderr: SOURCES_FAILED,
		},
		listed_no_provenance_query: {
			stderr: `${SOURCES_FAILED}✗ Search failed: ${NO_PROVENANCE}\n`,
			exit: 1,
		},
		config_store,
		// The status fix's cases A and F: a listed checkout with no base and the
		// shorter text, with nothing on stderr (A) or the source list's failure
		// there (F).
		listed_no_base: {
			A: listed_no_base(""),
			F: listed_no_base(SOURCES_FAILED),
		},
	};
}

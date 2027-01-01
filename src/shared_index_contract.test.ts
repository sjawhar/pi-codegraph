import { dirname } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	contract_cli,
	contract_forms,
	type Replies,
} from "../test/contract_cli_fixture";
import { ANSWER, GENERATION, setup } from "../test/shared_index_fixture";

afterEach(() => {
	vi.unstubAllEnvs();
});

const GUIDANCE = /^base-missing: no usable shared base/;

// The rows of the CodeGraph refusal contract (sjawhar/codegraph #9 at 20b92f5a,
// and the s1 status fix marked below) that the adapter reads. Each fixture
// reply is the fork CLI's own form.
describe.skipIf(process.platform === "win32")(
	"CodeGraph refusal contract",
	() => {
		test.each([
			{
				fault: "a labelled fault",
				state: "incompatible",
				detail: "incompatible: Invalid newest generation pointer",
				action: "search",
			},
			{
				fault: "an unlabelled fault",
				state: "unknown",
				detail: "Unsafe shared index path: /store/example/newest",
				action: "init",
			},
			{
				fault: "a withdrawn base",
				state: "base-withdrawn",
				detail: "base-withdrawn: Base 24ede697 has been withdrawn",
				action: "sync",
			},
		])("given status --json that reports $fault as state $state with exit 1 and a $action action: should return the status error and start no prepare, init or action", async ({
			state,
			detail,
			action,
		}) => {
			const ws = setup();
			const forms = contract_forms(ws);
			// The fork fails the action the same way, if the adapter runs it.
			const failed = { stderr: `✗ Failed: ${detail}\n`, exit: 1 };
			contract_cli(ws, {
				"status --json": [forms.fault_status(state, detail)],
				query: [failed],
				init: [failed],
				sync: [failed],
			});
			const result = await ws.run({ action });
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					exit: 1,
					text: expect.stringContaining(`✗ Failed to get status: ${detail}`),
				},
				calls: [["status", ws.root, "--json"]],
			});
		});

		test.each([
			{
				action: "search",
				args: (root: string) => ["query", "symbol", "--path", root],
			},
			{ action: "init", args: (root: string) => ["init", root] },
		])("given an unreadable source list and a $action action: should return the CLI error that names the list and prepare no base", async ({
			action,
			args,
		}) => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [forms.unreadable_status],
				query: [forms.unreadable_query],
				init: [forms.unreadable_init],
			});
			const result = await ws.run({ action });
			expect({ result, calls: ws.calls() }).toEqual({
				result: {
					exit: 1,
					text: expect.stringContaining(
						`Expected repositories array in ${forms.config}`,
					),
				},
				calls: [["status", ws.root, "--json"], args(ws.root)],
			});
		});

		test.each([
			{ action: "sync", reply: "no_provenance_sync" },
			{ action: "init", reply: "no_provenance_init" },
			{ action: "index", reply: "no_provenance_index" },
		] as const)("given a source list without bucket provenance, status that reports the checkout unlisted and a $action refusal on stderr: should give base-missing guidance after one recheck and start no build", async ({
			action,
			reply,
		}) => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [forms.no_provenance_status],
				[action]: [forms[reply]],
			});
			const result = await ws.run({ action });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls(),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					["status", ws.root, "--json"],
					[action, ws.root],
					["status", ws.root, "--json"],
				],
			});
		});

		// The s1 status fix (fork commit 2457fb580, not yet on #9's head
		// 20b92f5a) reports the same checkout listed with no base, and prints the
		// source list's failure on stderr beside the JSON.
		test.each([
			"search",
			"init",
			"sync",
			"index",
			"status",
		])("given status --json that reports a checkout without bucket provenance as listed and base-missing beside a stderr line, the %s action and a prepare that finds no base: should prepare on the shared config's directory and give base-missing guidance with no init or build", async (action) => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [forms.listed_no_provenance_status],
			});
			ws.prepare_result(3, "", "fixture store has no base");
			const result = await ws.run({ action });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls(),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
				],
			});
		});

		test.each([
			{
				action: "search",
				refused: (root: string) => ["query", "symbol", "--path", root],
			},
			{ action: "status", refused: (root: string) => ["status", root] },
		])("given cached readiness, a $action refused for a checkout without bucket provenance and a recheck that reports it listed and base-missing beside a stderr line: should prepare once on the shared config's directory and give base-missing guidance with no init", async ({
			action,
			refused,
		}) => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [
					forms.shared_status("ready"),
					forms.listed_no_provenance_status,
				],
				query: [{ stdout: ANSWER }, forms.listed_no_provenance_query],
				status: [forms.listed_no_provenance_plain_status],
			});
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			const warmed = ws.calls().length;
			ws.prepare_result(3, "", "fixture store has no base");
			const result = await ws.run({ action });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls().slice(warmed),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					refused(ws.root),
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
				],
			});
		});

		// The status fix's cases A and F: status names the shared config's own
		// store field, a path outside the config's directory, and the text is
		// shorter. prepare still names the config's directory.
		test.each(
			(["A", "F"] as const).flatMap((form) =>
				["search", "init", "sync", "index", "status"].map((action) => ({
					form,
					action,
				})),
			),
		)("given status --json in the form of case $form that reports a listed checkout base-missing with a store outside the shared config's directory, the $action action and a prepare that finds no base: should prepare on the shared config's directory and give base-missing guidance with no init or build", async ({
			form,
			action,
		}) => {
			const ws = setup();
			const forms = contract_forms(ws);
			expect([forms.config_store, dirname(forms.config_store)]).not.toContain(
				ws.store,
			);
			contract_cli(ws, {
				"status --json": [forms.listed_no_base[form].status],
			});
			ws.prepare_result(3, "", "fixture store has no base");
			const result = await ws.run({ action });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls(),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
				],
			});
		});

		test.each(
			(["A", "F"] as const).flatMap((form) => [
				{
					form,
					action: "search",
					refused: (root: string) => ["query", "symbol", "--path", root],
				},
				{ form, action: "status", refused: (root: string) => ["status", root] },
			]),
		)("given cached readiness, a $action refused in the form of case $form and a recheck that reports the checkout listed and base-missing with a store outside the shared config's directory: should prepare once on the shared config's directory and give base-missing guidance with no init", async ({
			form,
			action,
			refused,
		}) => {
			const ws = setup();
			const forms = contract_forms(ws);
			const listed = forms.listed_no_base[form];
			contract_cli(ws, {
				"status --json": [forms.shared_status("ready"), listed.status],
				query: [{ stdout: ANSWER }, listed.query],
				status: [listed.plain_status],
			});
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			const warmed = ws.calls().length;
			ws.prepare_result(3, "", "fixture store has no base");
			const result = await ws.run({ action });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls().slice(warmed),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					refused(ws.root),
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
				],
			});
		});

		test("given shared status not-initialized and an init on the prepared base refused on stderr: should give base-missing guidance without another build", async () => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [forms.shared_status("not-initialized")],
				"init --base": [forms.no_base_init],
			});
			const result = await ws.run();
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls(),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
					["init", ws.root, "--base", GENERATION],
				],
			});
		});

		test("given cached readiness, a sync refused on stderr and a recheck that reports base-missing: should prepare once and give guidance when no base exists", async () => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [
					forms.shared_status("ready"),
					forms.shared_status("base-missing"),
				],
				query: [{ stdout: ANSWER }],
				sync: [forms.no_base_sync],
			});
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			const warmed = ws.calls().length;
			ws.prepare_result(3, "", "fixture store has no base");
			const result = await ws.run({ action: "sync" });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls().slice(warmed),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					["sync", ws.root],
					["status", ws.root, "--json"],
					["prepare", "--checkout", ws.root, "--store", ws.store],
				],
			});
		});

		test("given cached readiness and a plain status warning base-missing with exit 0: should prepare, initialize and show the status again", async () => {
			const ws = setup();
			const forms = contract_forms(ws);
			const restored = "CodeGraph Status\n\nℹ Project: restored overlay\n";
			contract_cli(ws, {
				"status --json": [
					forms.shared_status("ready"),
					forms.shared_status("base-missing"),
				],
				query: [{ stdout: ANSWER }],
				status: [forms.no_base_plain_status, { stdout: restored }],
				"init --base": [{ stdout: "Overlay initialized\n" }],
			});
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			const warmed = ws.calls().length;
			expect(await ws.run({ action: "status" })).toEqual({
				text: restored.trimEnd(),
				exit: 0,
			});
			expect(ws.calls().slice(warmed)).toEqual([
				["status", ws.root],
				["status", ws.root, "--json"],
				["prepare", "--checkout", ws.root, "--store", ws.store],
				["init", ws.root, "--base", GENERATION],
				["status", ws.root],
			]);
		});

		test("given cached readiness, a sync refused on stderr and a recheck that still reports ready: should recheck once and give guidance", async () => {
			const ws = setup();
			const forms = contract_forms(ws);
			contract_cli(ws, {
				"status --json": [forms.shared_status("ready")],
				query: [{ stdout: ANSWER }],
				sync: [forms.no_base_sync],
			} satisfies Replies);
			expect(await ws.run()).toEqual({ text: ANSWER, exit: 0 });
			const warmed = ws.calls().length;
			const result = await ws.run({ action: "sync" });
			expect({
				exit: result.exit,
				guidance: GUIDANCE.test(result.text),
				calls: ws.calls().slice(warmed),
			}).toEqual({
				exit: 0,
				guidance: true,
				calls: [
					["sync", ws.root],
					["status", ws.root, "--json"],
					["sync", ws.root],
				],
			});
		});
	},
);

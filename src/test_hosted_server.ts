/**
 * A fake hosted CodeGraph query service for tests: a node:http server on a
 * free local port that records each request and answers with the reply a
 * test sets.
 */

import {
	createServer,
	type IncomingHttpHeaders,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/** One request the fake service received. */
export type SeenRequest = {
	method: string;
	url: string;
	headers: IncomingHttpHeaders;
	body: string;
};

/**
 * How the fake service answers: an HTTP status with a JSON body or raw text
 * and optional extra headers, or no answer.
 */
export type FakeReply =
	| { status: number; body: unknown; headers?: Record<string, string> }
	| { status: number; raw: string; headers?: Record<string, string> }
	| "hang";

/** A running fake service. */
export type FakeService = {
	url: string;
	seen: SeenRequest[];
	reply: FakeReply;
	close: () => Promise<void>;
};

/** Starts a fake query service on 127.0.0.1. */
export const start_fake_service = async (): Promise<FakeService> => {
	const held: ServerResponse[] = [];
	const service: FakeService = {
		url: "",
		seen: [],
		reply: { status: 500, body: {} },
		close: async () => {
			for (const response of held) response.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", () => {
			service.seen.push({
				method: request.method ?? "",
				url: request.url ?? "",
				headers: request.headers,
				body,
			});
			const reply = service.reply;
			if (reply === "hang") {
				held.push(response);
				return;
			}
			const text = "raw" in reply ? reply.raw : JSON.stringify(reply.body);
			response.writeHead(reply.status, {
				"content-type": "application/json",
				...reply.headers,
			});
			response.end(text);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	service.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return service;
};

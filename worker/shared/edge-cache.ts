import type { WaitUntilContext } from "../services/d1-utils.js";

const CACHE_ORIGIN = "https://cache.apple-rag.internal/v1";
const encoder = new TextEncoder();

function defaultCache(): Cache | null {
	return typeof caches !== "undefined" ? caches.default : null;
}

async function cacheRequest(namespace: string, key: string): Promise<Request> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(key));
	const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
	return new Request(`${CACHE_ORIGIN}/${namespace}/${hex}`, { method: "GET" });
}

export async function readEdgeJson<T>(namespace: string, key: string): Promise<T | null> {
	const cache = defaultCache();
	if (!cache) return null;
	try {
		const hit = await cache.match(await cacheRequest(namespace, key));
		if (!hit) return null;
		return (await hit.json()) as T;
	} catch {
		return null;
	}
}

export function writeEdgeJson(
	namespace: string,
	key: string,
	value: unknown,
	ttlSeconds: number,
	ctx?: WaitUntilContext,
): void {
	const cache = defaultCache();
	if (!cache || ttlSeconds <= 0) return;
	const work = (async () => {
		const req = await cacheRequest(namespace, key);
		const res = new Response(JSON.stringify(value), {
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": `public, max-age=${ttlSeconds}`,
			},
		});
		await cache.put(req, res);
	})().catch(() => {});
	if (ctx) ctx.waitUntil(work);
}

export async function readEdgeVector(
	namespace: string,
	key: string,
	dimensions: number,
): Promise<number[] | null> {
	const cache = defaultCache();
	if (!cache) return null;
	try {
		const hit = await cache.match(await cacheRequest(namespace, key));
		if (!hit) return null;
		const buffer = await hit.arrayBuffer();
		if (buffer.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT) return null;
		return Array.from(new Float32Array(buffer));
	} catch {
		return null;
	}
}

export function writeEdgeVector(
	namespace: string,
	key: string,
	vector: readonly number[],
	ttlSeconds: number,
	ctx?: WaitUntilContext,
): void {
	const cache = defaultCache();
	if (!cache || ttlSeconds <= 0 || vector.length === 0) return;
	const work = (async () => {
		const req = await cacheRequest(namespace, key);
		const body = new Float32Array(vector).buffer;
		const res = new Response(body, {
			headers: {
				"Content-Type": "application/octet-stream",
				"Cache-Control": `public, max-age=${ttlSeconds}`,
			},
		});
		await cache.put(req, res);
	})().catch(() => {});
	if (ctx) ctx.waitUntil(work);
}

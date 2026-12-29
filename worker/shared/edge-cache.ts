import type { WaitUntilContext } from "../services/d1-utils.js";

const CACHE_ORIGIN = "https://cache.apple-rag.internal/v1";
const encoder = new TextEncoder();

interface StaleEnvelope<T> {
	__swe: 1;
	freshUntil: number;
	value: T;
}

export type StaleCacheRead<T> =
	| { state: "miss" }
	| { state: "fresh"; value: T }
	| { state: "stale"; value: T };

function defaultCache(): Cache | null {
	return typeof caches !== "undefined" ? caches.default : null;
}

export function hasEdgeCache(): boolean {
	return defaultCache() !== null;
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

export async function writeEdgeJsonNow(
	namespace: string,
	key: string,
	value: unknown,
	ttlSeconds: number,
): Promise<void> {
	const cache = defaultCache();
	if (!cache || ttlSeconds <= 0) return;
	try {
		const req = await cacheRequest(namespace, key);
		const res = new Response(JSON.stringify(value), {
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": `public, max-age=${ttlSeconds}`,
			},
		});
		await cache.put(req, res);
	} catch {}
}

export async function deleteEdgeKey(
	namespace: string,
	key: string,
	ctx?: WaitUntilContext,
): Promise<void> {
	const cache = defaultCache();
	if (!cache) return;
	const work = (async () => {
		const req = await cacheRequest(namespace, key);
		await cache.delete(req);
	})().catch(() => {});
	if (ctx) ctx.waitUntil(work);
	else await work;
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

export async function readEdgeJsonWithStale<T>(
	namespace: string,
	key: string,
	now = Date.now(),
): Promise<StaleCacheRead<T>> {
	const raw = await readEdgeJson<StaleEnvelope<T> | T>(namespace, key);
	if (raw === null) return { state: "miss" };
	if (
		typeof raw === "object" &&
		raw !== null &&
		"__swe" in raw &&
		(raw as StaleEnvelope<T>).__swe === 1 &&
		typeof (raw as StaleEnvelope<T>).freshUntil === "number"
	) {
		const env = raw as StaleEnvelope<T>;
		return now < env.freshUntil
			? { state: "fresh", value: env.value }
			: { state: "stale", value: env.value };
	}
	return { state: "fresh", value: raw as T };
}

export function writeEdgeJsonWithStale<T>(
	namespace: string,
	key: string,
	value: T,
	freshTtlSeconds: number,
	staleTtlSeconds: number,
	ctx?: WaitUntilContext,
	now = Date.now(),
): void {
	const maxAge = Math.max(freshTtlSeconds, staleTtlSeconds);
	const envelope: StaleEnvelope<T> = {
		__swe: 1,
		freshUntil: now + freshTtlSeconds * 1000,
		value,
	};
	writeEdgeJson(namespace, key, envelope, maxAge, ctx);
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

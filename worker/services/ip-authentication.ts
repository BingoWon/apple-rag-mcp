import { canonicalIP } from "../../shared/ip.js";
import { effectivePlanType } from "../api/utils/subscription.js";
import {
	deleteEdgeKey,
	hasEdgeCache,
	readEdgeJsonWithStale,
	writeEdgeJsonWithStale,
} from "../shared/edge-cache.js";
import { backgroundD1Write, type WaitUntilContext, withD1Timeout } from "./d1-utils.js";
import type { UserTokenData } from "./types.js";

const IP_SET_NAMESPACE = "ip-auth-set-v1";
const IP_SET_KEY = "all";
const IP_USER_NAMESPACE = "ip-auth-v1";
const IP_CACHE_FRESH_SECONDS = 30;
const IP_CACHE_STALE_SECONDS = 600;
const IP_STALE_BACKOFF_SECONDS = 15;
const MAX_SNAPSHOT_IPS = 500;

interface AuthorizedIpSetSnapshot {
	ips: string[];
	complete: boolean;
}

interface UserRecord {
	user_id: string;
	email?: string;
	name?: string;
	plan_type?: string | null;
	sub_status?: string | null;
	payment_type?: string | null;
	current_period_end?: string | null;
}

export async function invalidateAuthorizedIpCache(
	ipAddress?: string,
	ctx?: WaitUntilContext,
): Promise<void> {
	const canonical = ipAddress ? canonicalIP(ipAddress) : null;
	await deleteEdgeKey(IP_SET_NAMESPACE, IP_SET_KEY, ctx);
	if (canonical) {
		await deleteEdgeKey(IP_USER_NAMESPACE, canonical, ctx);
	}
}

export class IPAuthenticationService {
	constructor(
		private d1: D1Database,
		private ctx: WaitUntilContext,
	) {}

	async checkIPAuthentication(clientIP: string): Promise<UserTokenData | null> {
		const ip = canonicalIP(clientIP);
		if (!ip) return null;

		if (hasEdgeCache()) {
			const membership = await this.checkMembershipWithEdgeCache(ip);
			if (membership === "not_authorized") return null;
			return this.lookupAuthorizedIpWithEdgeCache(ip);
		}

		const user = await withD1Timeout(() => this.queryIP(ip), "ip_auth");
		if (!user) return null;
		backgroundD1Write(this.ctx, () => this.updateLastUsed(ip, user.user_id), "ip_last_used");
		return this.toUserTokenData(user);
	}

	private async checkMembershipWithEdgeCache(
		ip: string,
	): Promise<"not_authorized" | "maybe_authorized"> {
		const cached = await readEdgeJsonWithStale<AuthorizedIpSetSnapshot>(
			IP_SET_NAMESPACE,
			IP_SET_KEY,
		);
		if (cached.state === "fresh" && cached.value) {
			if (cached.value.complete && !cached.value.ips.includes(ip)) {
				return "not_authorized";
			}
			return "maybe_authorized";
		}

		try {
			const rows = await withD1Timeout(() => this.queryAuthorizedIpSet(), "ip_auth_set");
			const complete = rows.length <= MAX_SNAPSHOT_IPS;
			const ips = rows.slice(0, MAX_SNAPSHOT_IPS);
			writeEdgeJsonWithStale(
				IP_SET_NAMESPACE,
				IP_SET_KEY,
				{ ips, complete },
				IP_CACHE_FRESH_SECONDS,
				IP_CACHE_STALE_SECONDS,
				this.ctx,
			);
			return complete && !ips.includes(ip) ? "not_authorized" : "maybe_authorized";
		} catch (error) {
			if (cached.state === "stale" && cached.value) {
				// Extend stale snapshot briefly so concurrent requests during a short D1 blip
				// do not repeatedly wait 3s on D1 timeouts.
				writeEdgeJsonWithStale(
					IP_SET_NAMESPACE,
					IP_SET_KEY,
					cached.value,
					IP_STALE_BACKOFF_SECONDS,
					IP_CACHE_STALE_SECONDS,
					this.ctx,
				);
				if (cached.value.complete && !cached.value.ips.includes(ip)) {
					return "not_authorized";
				}
				return "maybe_authorized";
			}
			throw error;
		}
	}

	private async lookupAuthorizedIpWithEdgeCache(ip: string): Promise<UserTokenData | null> {
		const cached = await readEdgeJsonWithStale<UserTokenData | null>(IP_USER_NAMESPACE, ip);
		if (cached.state === "fresh") {
			if (cached.value) {
				backgroundD1Write(
					this.ctx,
					() => this.updateLastUsed(ip, cached.value!.userId),
					"ip_last_used",
				);
			}
			return cached.value;
		}

		try {
			const user = await withD1Timeout(() => this.queryIP(ip), "ip_auth");
			const tokenData = user ? this.toUserTokenData(user) : null;
			writeEdgeJsonWithStale(
				IP_USER_NAMESPACE,
				ip,
				tokenData,
				IP_CACHE_FRESH_SECONDS,
				IP_CACHE_STALE_SECONDS,
				this.ctx,
			);
			if (user) {
				backgroundD1Write(this.ctx, () => this.updateLastUsed(ip, user.user_id), "ip_last_used");
			}
			return tokenData;
		} catch (error) {
			if (cached.state === "stale") {
				writeEdgeJsonWithStale(
					IP_USER_NAMESPACE,
					ip,
					cached.value,
					IP_STALE_BACKOFF_SECONDS,
					IP_CACHE_STALE_SECONDS,
					this.ctx,
				);
				return cached.value;
			}
			throw error;
		}
	}

	private toUserTokenData(user: UserRecord): UserTokenData {
		return {
			userId: user.user_id,
			email: user.email || "ip-authenticated",
			name: user.name || "IP User",
			planType: effectivePlanType({
				plan_type: user.plan_type,
				status: user.sub_status,
				payment_type: user.payment_type,
				current_period_end: user.current_period_end,
			}),
		};
	}

	private async queryAuthorizedIpSet(): Promise<string[]> {
		const result = await this.d1
			.prepare(`SELECT DISTINCT ip_address FROM user_authorized_ips LIMIT ${MAX_SNAPSHOT_IPS + 1}`)
			.all<{ ip_address: string }>();
		if (!result.success) throw new Error("Failed to read authorized IP set");
		return (result.results ?? []).map((row) => row.ip_address);
	}

	private async queryIP(clientIP: string): Promise<UserRecord | null> {
		const result = await this.d1
			.prepare(
				`SELECT uai.user_id, u.email, u.name,
                us.plan_type, us.status as sub_status, us.payment_type, us.current_period_end
         FROM user_authorized_ips uai
         JOIN users u ON uai.user_id = u.id
         LEFT JOIN user_subscriptions us ON us.user_id = u.id
         WHERE uai.ip_address = ? LIMIT 2`,
			)
			.bind(clientIP)
			.all<UserRecord>();

		return result.results?.length === 1 ? result.results[0] : null;
	}

	private async updateLastUsed(ipAddress: string, userId: string): Promise<void> {
		await this.d1
			.prepare(
				"UPDATE user_authorized_ips SET last_used_at = ? WHERE ip_address = ? AND user_id = ?",
			)
			.bind(new Date().toISOString(), ipAddress, userId)
			.run();
	}
}

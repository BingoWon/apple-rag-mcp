import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { PLATFORM_URL } from "../../shared/contracts.js";
import { hashString } from "../api/utils/security.js";
import { effectivePlanType } from "../api/utils/subscription.js";
import { challenge, OAuthError, randomSecret } from "../cli/authorization.js";
import { withD1Timeout } from "../services/d1-utils.js";
import type { AuthContext } from "../services/types.js";

export const MCP_OAUTH_ISSUER = "https://mcp.apple-rag.com";
export const MCP_OAUTH_SCOPE = "mcp:tools";
export const MCP_ACCESS_TOKEN_PREFIX = "ar_mcp_a_";
export const MCP_REFRESH_TOKEN_PREFIX = "ar_mcp_r_";

const ACCESS_MS = 60 * 60_000;
const SESSION_MS = 30 * 86400_000;
const REQUEST_MS = 10 * 60_000;
const MAX_ACTIVE_SESSIONS = 20;

const SAFE_DESKTOP_SCHEMES = new Set([
	"cursor:",
	"vscode:",
	"vscode-insiders:",
	"windsurf:",
	"claude:",
	"zed:",
	"raycast:",
	"trae:",
	"kiro:",
	"antigravity:",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const clientNameSchema = z.string().trim().min(1).max(100);
const pkceChallengeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const pkceVerifierSchema = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);

interface MCPOAuthClientRow {
	client_id: string;
	client_name: string;
	redirect_uris: string;
	created_at: number;
}

interface MCPOAuthAuthorizationRow {
	id: string;
	client_id: string;
	client_name: string;
	code_hash: string | null;
	code_challenge: string;
	redirect_uri: string;
	state: string | null;
	scope: string;
	resource: string | null;
	user_id: string | null;
	status: "pending" | "approved" | "denied";
	expires_at: number;
	created_at: number;
}

interface MCPOAuthSessionRow {
	id: string;
	user_id: string;
	client_id: string;
	client_name: string;
	refresh_token_hash: string | null;
	scope: string;
	expires_at: number;
	revoked_at: number | null;
	created_at: number;
	email?: string;
	plan_type?: string | null;
	sub_status?: string | null;
	payment_type?: string | null;
	current_period_end?: string | null;
}

export interface MCPOAuthTokenResponse {
	access_token: string;
	refresh_token: string;
	token_type: "Bearer";
	expires_in: number;
	scope: string;
}

const invalidGrant = () =>
	new OAuthError("invalid_grant", "The authorization has expired, was revoked, or is not valid.");

function isPrivateOrLocalHostname(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return true;
	}
	if (host.startsWith("[")) {
		const inner = host.slice(1, -1);
		return (
			inner === "::1" ||
			inner === "::" ||
			inner.startsWith("fc") ||
			inner.startsWith("fd") ||
			inner.startsWith("fe80:")
		);
	}
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4) {
		const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 100 && b >= 64 && b <= 127)
		) {
			return true;
		}
	}
	return false;
}

export function validateMCPRedirectUri(value: string): string {
	if (!value || value.length > 1024) {
		throw new OAuthError("invalid_redirect_uri", "Invalid redirect URI.");
	}
	let u: URL;
	try {
		u = new URL(value);
	} catch {
		throw new OAuthError("invalid_redirect_uri", "Invalid redirect URI.");
	}
	if (u.username || u.password || u.hash) {
		throw new OAuthError(
			"invalid_redirect_uri",
			"Redirect URI must not include credentials or a fragment.",
		);
	}
	if (u.protocol === "http:") {
		if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
			throw new OAuthError(
				"invalid_redirect_uri",
				"HTTP redirect URIs are only allowed for loopback hosts.",
			);
		}
		return u.href;
	}
	if (u.protocol === "https:") {
		if (!u.hostname || isPrivateOrLocalHostname(u.hostname)) {
			throw new OAuthError(
				"invalid_redirect_uri",
				"HTTPS redirect URIs must use a public hostname.",
			);
		}
		return u.href;
	}
	if (SAFE_DESKTOP_SCHEMES.has(u.protocol)) {
		return u.href;
	}
	throw new OAuthError("invalid_redirect_uri", "Unsupported redirect URI scheme.");
}

export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
	if (registered.includes(requested)) return true;
	let reqUrl: URL;
	try {
		reqUrl = new URL(requested);
	} catch {
		return false;
	}
	// RFC 8252 §7.3: loopback redirects allow an ephemeral port when scheme, host, and path match.
	if (
		reqUrl.protocol !== "http:" ||
		!LOOPBACK_HOSTS.has(reqUrl.hostname.toLowerCase()) ||
		reqUrl.search ||
		reqUrl.hash ||
		reqUrl.username ||
		reqUrl.password
	) {
		return false;
	}
	return registered.some((candidate) => {
		try {
			const regUrl = new URL(candidate);
			return (
				regUrl.protocol === "http:" &&
				regUrl.hostname.toLowerCase() === reqUrl.hostname.toLowerCase() &&
				regUrl.pathname === reqUrl.pathname &&
				!regUrl.search &&
				!regUrl.hash
			);
		} catch {
			return false;
		}
	});
}

function normalizeScope(scope?: unknown): string {
	if (scope === undefined || scope === null || String(scope).trim() === "") {
		return MCP_OAUTH_SCOPE;
	}
	const raw = String(scope).trim();
	if (raw.length > 512 || /[\r\n\0]/.test(raw)) {
		throw new OAuthError("invalid_scope", `Supported scope: ${MCP_OAUTH_SCOPE}.`);
	}
	// Per RFC 6749 §3.3, down-scope extra client defaults (e.g. openid, offline_access)
	// cleanly to the supported MCP tool scope rather than aborting authorization.
	return MCP_OAUTH_SCOPE;
}

function normalizeResource(resource: unknown, mcpOrigin: string, webOrigin: string): string | null {
	if (resource === undefined || resource === null || String(resource).trim() === "") {
		return null;
	}
	const trimmed = String(resource).trim().replace(/\/+$/, "");
	const validResources = new Set([
		mcpOrigin.replace(/\/+$/, ""),
		`${mcpOrigin.replace(/\/+$/, "")}/mcp`,
		`${webOrigin.replace(/\/+$/, "")}/mcp`,
	]);
	if (!validResources.has(trimmed)) {
		throw new OAuthError("invalid_target", "The credential is only for Apple RAG MCP.");
	}
	return trimmed;
}

export function mcpProtectedResourceMetadata(mcpOrigin = MCP_OAUTH_ISSUER, resource = mcpOrigin) {
	const issuer = mcpOrigin.replace(/\/+$/, "");
	return {
		resource: resource.replace(/\/+$/, ""),
		authorization_servers: [issuer],
		bearer_methods_supported: ["header"],
		scopes_supported: MCP_OAUTH_SCOPE.split(" "),
		resource_documentation: `${PLATFORM_URL}/connect`,
	};
}

export function mcpAuthorizationServerMetadata(mcpOrigin = MCP_OAUTH_ISSUER) {
	const issuer = mcpOrigin.replace(/\/+$/, "");
	return {
		issuer,
		authorization_endpoint: `${issuer}/oauth/authorize`,
		token_endpoint: `${issuer}/oauth/token`,
		registration_endpoint: `${issuer}/oauth/register`,
		revocation_endpoint: `${issuer}/oauth/revoke`,
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none"],
		scopes_supported: MCP_OAUTH_SCOPE.split(" "),
	};
}

export function mcpWwwAuthenticateHeader(mcpOrigin = MCP_OAUTH_ISSUER): string {
	const issuer = mcpOrigin.replace(/\/+$/, "");
	return `Bearer realm="apple-rag-mcp", resource_metadata="${issuer}/.well-known/oauth-protected-resource", error="invalid_token"`;
}

export class MCPOAuthService {
	readonly mcpOrigin: string;
	readonly webOrigin: string;

	constructor(
		private readonly db: D1Database,
		private readonly secret: string | undefined,
		mcpOrigin = MCP_OAUTH_ISSUER,
		webOrigin = PLATFORM_URL,
	) {
		this.mcpOrigin = mcpOrigin.replace(/\/+$/, "");
		this.webOrigin = webOrigin.replace(/\/+$/, "");
	}

	private async first<T>(sql: string, ...values: (string | number | null)[]): Promise<T | null> {
		return withD1Timeout(
			() =>
				this.db
					.prepare(sql)
					.bind(...values)
					.first<T>(),
			"mcp_oauth",
		);
	}

	private async run(sql: string, ...values: (string | number | null)[]): Promise<void> {
		const result = await withD1Timeout(
			() =>
				this.db
					.prepare(sql)
					.bind(...values)
					.run(),
			"mcp_oauth_write",
		);
		if (!result.success) throw new Error("MCP OAuth state could not be saved.");
	}

	private async key(): Promise<Uint8Array> {
		if (!this.secret) throw new Error("MCP OAuth is unavailable.");
		const raw = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(this.secret),
			"HKDF",
			false,
			["deriveBits"],
		);
		return new Uint8Array(
			await crypto.subtle.deriveBits(
				{
					name: "HKDF",
					hash: "SHA-256",
					salt: new TextEncoder().encode("apple-rag-mcp"),
					info: new TextEncoder().encode("mcp-oauth-v1"),
				},
				raw,
				256,
			),
		);
	}

	async rateLimit(ip: string, bucket: string, limit: number): Promise<void> {
		const now = Date.now();
		const window = Math.floor(now / 60_000);
		const id = `${bucket}:${ip}:${window}`;
		const row = await this.first<{ count: number }>(
			"INSERT INTO mcp_oauth_limits(id,count,expires_at) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1 WHERE count<? RETURNING count",
			id,
			(window + 2) * 60_000,
			limit,
		);
		if (!row) {
			throw new OAuthError("slow_down", "Too many authorization attempts. Wait one minute.", 429);
		}
	}

	async registerClient(input: Record<string, unknown>) {
		const rawRedirects = z.array(z.string()).min(1).max(10).safeParse(input.redirect_uris);
		if (!rawRedirects.success) {
			throw new OAuthError(
				"invalid_client_metadata",
				"redirect_uris must be a non-empty array of valid URIs.",
			);
		}
		const redirectUris = [...new Set(rawRedirects.data.map(validateMCPRedirectUri))];

		if (
			input.token_endpoint_auth_method !== undefined &&
			input.token_endpoint_auth_method !== "none"
		) {
			throw new OAuthError(
				"invalid_client_metadata",
				"Only public PKCE clients (token_endpoint_auth_method=none) are supported.",
			);
		}
		if (input.grant_types !== undefined) {
			const grants = z.array(z.string()).safeParse(input.grant_types);
			if (
				!grants.success ||
				grants.data.some((g) => g !== "authorization_code" && g !== "refresh_token")
			) {
				throw new OAuthError("invalid_client_metadata", "Unsupported grant_types.");
			}
		}
		if (input.response_types !== undefined) {
			const responses = z.array(z.string()).safeParse(input.response_types);
			if (!responses.success || responses.data.some((r) => r !== "code")) {
				throw new OAuthError("invalid_client_metadata", "Unsupported response_types.");
			}
		}

		const clientName =
			typeof input.client_name === "string" && input.client_name.trim()
				? clientNameSchema.parse(input.client_name)
				: "MCP Client";
		const clientId = `mcp_${randomSecret().slice(0, 24)}`;
		const now = Date.now();
		await this.run(
			"INSERT INTO mcp_oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES(?,?,?,?)",
			clientId,
			clientName,
			JSON.stringify(redirectUris),
			now,
		);
		return {
			client_id: clientId,
			client_name: clientName,
			redirect_uris: redirectUris,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			client_id_issued_at: Math.floor(now / 1000),
		};
	}

	async startAuthorize(input: Record<string, unknown>) {
		if (input.response_type !== "code") {
			throw new OAuthError("unsupported_response_type", "Only response_type=code is supported.");
		}
		if (input.code_challenge_method !== "S256") {
			throw new OAuthError("invalid_request", "PKCE S256 is required.");
		}
		const codeChallenge = pkceChallengeSchema.parse(input.code_challenge);
		const clientId = z.string().min(4).max(128).parse(input.client_id);
		const client = await this.first<MCPOAuthClientRow>(
			"SELECT * FROM mcp_oauth_clients WHERE client_id=?",
			clientId,
		);
		if (!client) {
			throw new OAuthError("invalid_client", "Unknown MCP OAuth client.");
		}
		const registeredUris = JSON.parse(client.redirect_uris) as string[];
		const requestedUri = validateMCPRedirectUri(z.string().parse(input.redirect_uri));
		if (!redirectUriMatches(registeredUris, requestedUri)) {
			throw new OAuthError(
				"invalid_redirect_uri",
				"redirect_uri does not match this registered client.",
			);
		}
		const scope = normalizeScope(input.scope);
		const resource = normalizeResource(input.resource, this.mcpOrigin, this.webOrigin);
		const state =
			input.state !== undefined && String(input.state).length > 0
				? z.string().min(1).max(4096).parse(input.state)
				: null;

		const id = randomSecret();
		const now = Date.now();
		await this.run(
			"INSERT INTO mcp_oauth_authorizations(id,client_id,client_name,code_challenge,redirect_uri,state,scope,resource,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
			id,
			client.client_id,
			client.client_name,
			codeChallenge,
			requestedUri,
			state,
			scope,
			resource,
			now + REQUEST_MS,
			now,
		);
		return {
			authorization_url: `${this.webOrigin}/mcp/authorize?request=${id}`,
		};
	}

	private async getAuthorization(id: string): Promise<MCPOAuthAuthorizationRow> {
		const row = await this.first<MCPOAuthAuthorizationRow>(
			"SELECT * FROM mcp_oauth_authorizations WHERE id=?",
			id,
		);
		if (!row || row.expires_at <= Date.now()) throw invalidGrant();
		return row;
	}

	async describe(id: string) {
		const row = await this.getAuthorization(id);
		return {
			client_id: row.client_id,
			client_name: row.client_name,
			redirect_uri: row.redirect_uri,
			scope: row.scope,
			status: row.status,
			expires_at: new Date(row.expires_at).toISOString(),
		};
	}

	async decide(userId: string, approve: boolean, id: string) {
		const row = await this.getAuthorization(id);
		const code = approve ? randomSecret() : null;
		const now = Date.now();
		const changed = await this.first<{ id: string }>(
			"UPDATE mcp_oauth_authorizations SET status=?,user_id=?,code_hash=?,expires_at=? WHERE id=? AND status='pending' AND expires_at>? RETURNING id",
			approve ? "approved" : "denied",
			userId,
			code ? await hashString(code) : null,
			Math.min(row.expires_at, now + 180_000),
			row.id,
			now,
		);
		if (!changed) {
			throw new OAuthError(
				"invalid_request",
				"This authorization request has already been handled.",
				409,
			);
		}
		const target = new URL(row.redirect_uri);
		if (approve) {
			target.searchParams.set("code", code!);
		} else {
			target.searchParams.set("error", "access_denied");
		}
		if (row.state) target.searchParams.set("state", row.state);
		target.searchParams.set("iss", this.mcpOrigin);
		return {
			approved: approve,
			client_name: row.client_name,
			redirect_uri: target.href,
		};
	}

	private async signPair(session: {
		id: string;
		user_id: string;
		client_id: string;
		scope: string;
		expires_at: number;
	}): Promise<MCPOAuthTokenResponse> {
		const key = await this.key();
		const now = Math.floor(Date.now() / 1000);
		const common = {
			sub: session.user_id,
			sid: session.id,
			client_id: session.client_id,
			scope: session.scope,
		};
		const access = await new SignJWT(common)
			.setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
			.setIssuer(this.mcpOrigin)
			.setAudience(this.mcpOrigin)
			.setIssuedAt(now)
			.setExpirationTime(now + ACCESS_MS / 1000)
			.sign(key);
		const refresh = await new SignJWT(common)
			.setProtectedHeader({ alg: "HS256", typ: "rt+jwt" })
			.setIssuer(this.mcpOrigin)
			.setAudience(this.mcpOrigin)
			.setIssuedAt(now)
			.setJti(crypto.randomUUID())
			.setExpirationTime(Math.floor(session.expires_at / 1000))
			.sign(key);
		return {
			access_token: `${MCP_ACCESS_TOKEN_PREFIX}${access}`,
			refresh_token: `${MCP_REFRESH_TOKEN_PREFIX}${refresh}`,
			token_type: "Bearer",
			expires_in: ACCESS_MS / 1000,
			scope: session.scope,
		};
	}

	private async verifyJwt(token: string, kind: "a" | "r") {
		const prefix = kind === "a" ? MCP_ACCESS_TOKEN_PREFIX : MCP_REFRESH_TOKEN_PREFIX;
		if (!token.startsWith(prefix)) throw invalidGrant();
		try {
			const result = await jwtVerify(token.slice(prefix.length), await this.key(), {
				algorithms: ["HS256"],
				issuer: this.mcpOrigin,
				audience: this.mcpOrigin,
				typ: kind === "a" ? "at+jwt" : "rt+jwt",
			});
			const p = result.payload;
			if (
				typeof p.sub !== "string" ||
				typeof p.sid !== "string" ||
				typeof p.client_id !== "string" ||
				typeof p.scope !== "string" ||
				typeof p.exp !== "number"
			) {
				throw invalidGrant();
			}
			return {
				userId: p.sub,
				sessionId: p.sid,
				clientId: p.client_id,
				scope: p.scope,
			};
		} catch {
			throw invalidGrant();
		}
	}

	async exchange(input: Record<string, unknown>): Promise<MCPOAuthTokenResponse> {
		if (input.resource !== undefined) {
			normalizeResource(input.resource, this.mcpOrigin, this.webOrigin);
		}
		if (input.grant_type === "refresh_token") {
			const refreshToken = z.string().min(20).max(4096).parse(input.refresh_token);
			const clientId =
				input.client_id !== undefined
					? z.string().min(1).max(128).parse(input.client_id)
					: undefined;
			return this.refresh(refreshToken, clientId);
		}
		if (input.grant_type !== "authorization_code") {
			throw new OAuthError("unsupported_grant_type", "Unsupported MCP OAuth grant_type.");
		}
		const code = z.string().min(20).max(200).parse(input.code);
		const clientId = z.string().min(4).max(128).parse(input.client_id);
		const redirectUri = z.string().min(1).max(1024).parse(input.redirect_uri);
		const codeVerifier = pkceVerifierSchema.safeParse(input.code_verifier);
		if (!codeVerifier.success) throw invalidGrant();

		const row = await this.first<MCPOAuthAuthorizationRow>(
			"SELECT * FROM mcp_oauth_authorizations WHERE code_hash=?",
			await hashString(code),
		);
		if (
			!row ||
			row.expires_at <= Date.now() ||
			row.status !== "approved" ||
			!row.user_id ||
			row.client_id !== clientId ||
			row.redirect_uri !== redirectUri ||
			(await challenge(codeVerifier.data)) !== row.code_challenge
		) {
			throw invalidGrant();
		}

		const now = Date.now();
		const session = {
			id: crypto.randomUUID(),
			user_id: row.user_id,
			client_id: row.client_id,
			client_name: row.client_name,
			scope: row.scope,
			expires_at: now + SESSION_MS,
		};
		const pair = await this.signPair(session);
		const refreshHash = await hashString(pair.refresh_token);

		const results = await withD1Timeout(
			() =>
				this.db.batch([
					this.db
						.prepare(
							"INSERT INTO mcp_oauth_sessions(id,user_id,client_id,client_name,refresh_token_hash,scope,expires_at,created_at) SELECT ?,user_id,client_id,client_name,?,scope,?,? FROM mcp_oauth_authorizations WHERE id=? AND status='approved' AND expires_at>? AND (SELECT count(*) FROM mcp_oauth_sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>?)<?",
						)
						.bind(
							session.id,
							refreshHash,
							session.expires_at,
							now,
							row.id,
							now,
							row.user_id,
							now,
							MAX_ACTIVE_SESSIONS,
						),
					this.db
						.prepare(
							"DELETE FROM mcp_oauth_authorizations WHERE id=? AND status='approved' AND expires_at>? AND EXISTS(SELECT 1 FROM mcp_oauth_sessions WHERE id=?) RETURNING id",
						)
						.bind(row.id, now, session.id),
				]),
			"mcp_oauth_consume",
		);
		if (!results.every((r) => r.success)) {
			throw new Error("MCP OAuth session could not be saved.");
		}
		if (results[1].results?.length !== 1) {
			if ((await this.listSessions(row.user_id)).length >= MAX_ACTIVE_SESSIONS) {
				throw new OAuthError(
					"access_denied",
					"Revoke an existing MCP client connection in website settings first.",
					409,
				);
			}
			throw invalidGrant();
		}
		return pair;
	}

	private async refresh(token: string, clientId?: string): Promise<MCPOAuthTokenResponse> {
		const claims = await this.verifyJwt(token, "r");
		if (clientId && clientId !== claims.clientId) throw invalidGrant();
		const session = await this.first<MCPOAuthSessionRow>(
			"SELECT * FROM mcp_oauth_sessions WHERE id=? AND user_id=? AND client_id=? AND revoked_at IS NULL AND expires_at>?",
			claims.sessionId,
			claims.userId,
			claims.clientId,
			Date.now(),
		);
		if (!session) throw invalidGrant();
		const hash = await hashString(token);
		if (hash !== session.refresh_token_hash) {
			await this.revokeSession(session.id, session.user_id);
			throw invalidGrant();
		}
		const pair = await this.signPair(session);
		const changed = await this.first<{ id: string }>(
			"UPDATE mcp_oauth_sessions SET refresh_token_hash=? WHERE id=? AND refresh_token_hash=? AND revoked_at IS NULL RETURNING id",
			await hashString(pair.refresh_token),
			session.id,
			hash,
		);
		if (!changed) {
			await this.revokeSession(session.id, session.user_id);
			throw invalidGrant();
		}
		return pair;
	}

	async authenticateAccessToken(token: string): Promise<AuthContext | null> {
		if (!token.startsWith(MCP_ACCESS_TOKEN_PREFIX)) return null;
		let claims: { userId: string; sessionId: string; clientId: string; scope: string };
		try {
			claims = await this.verifyJwt(token, "a");
		} catch {
			return null;
		}
		const session = await this.first<MCPOAuthSessionRow>(
			"SELECT s.*,u.email,us.plan_type,us.status AS sub_status,us.payment_type,us.current_period_end FROM mcp_oauth_sessions s JOIN users u ON u.id=s.user_id LEFT JOIN user_subscriptions us ON us.user_id=s.user_id WHERE s.id=? AND s.user_id=? AND s.client_id=? AND s.revoked_at IS NULL AND s.expires_at>?",
			claims.sessionId,
			claims.userId,
			claims.clientId,
			Date.now(),
		);
		if (!session) return null;
		return {
			isAuthenticated: true,
			userId: session.user_id,
			email: session.email,
			credentialId: session.id,
			sessionId: session.id,
			planType: effectivePlanType({
				plan_type: session.plan_type,
				status: session.sub_status,
				payment_type: session.payment_type,
				current_period_end: session.current_period_end,
			}),
			authMethod: "oauth",
		};
	}

	async listSessions(userId: string) {
		const rows = await withD1Timeout(
			() =>
				this.db
					.prepare(
						"SELECT id,client_id,client_name,scope,expires_at,created_at FROM mcp_oauth_sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC",
					)
					.bind(userId, Date.now())
					.all(),
			"mcp_oauth_sessions_list",
		);
		if (!rows.success) throw new Error("MCP OAuth sessions unavailable.");
		return rows.results;
	}

	async revokeSession(id: string, userId: string): Promise<void> {
		await this.run(
			"UPDATE mcp_oauth_sessions SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
			Date.now(),
			id,
			userId,
		);
	}

	async revokeToken(token: string): Promise<void> {
		try {
			if (token.startsWith(MCP_REFRESH_TOKEN_PREFIX)) {
				const claims = await this.verifyJwt(token, "r");
				await this.revokeSession(claims.sessionId, claims.userId);
			} else if (token.startsWith(MCP_ACCESS_TOKEN_PREFIX)) {
				const claims = await this.verifyJwt(token, "a");
				await this.revokeSession(claims.sessionId, claims.userId);
			}
		} catch (error) {
			if (!(error instanceof OAuthError)) throw error;
		}
	}

	async cleanup(): Promise<void> {
		const now = Date.now();
		const retainCutoff = now - 7 * 86400_000;
		const clientCutoff = now - 90 * 86400_000;
		await this.run("DELETE FROM mcp_oauth_authorizations WHERE expires_at<?", now);
		await this.run("DELETE FROM mcp_oauth_limits WHERE expires_at<?", now);
		await this.run(
			"DELETE FROM mcp_oauth_sessions WHERE expires_at<? OR revoked_at<?",
			retainCutoff,
			retainCutoff,
		);
		await this.run(
			"DELETE FROM mcp_oauth_clients WHERE created_at<? AND client_id NOT IN (SELECT DISTINCT client_id FROM mcp_oauth_sessions WHERE revoked_at IS NULL AND expires_at>?)",
			clientCutoff,
			now,
		);
	}
}

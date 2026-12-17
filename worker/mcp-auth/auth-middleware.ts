import type { WaitUntilContext } from "../services/d1-utils.js";
import { IPAuthenticationService } from "../services/ip-authentication.js";
import { extractClientInfo } from "../services/request-info.js";
import { type AuthContext, MCP_TOKEN_FORMAT } from "../services/types.js";
import { logger } from "../shared/logger.js";
import { MCP_ACCESS_TOKEN_PREFIX, MCP_OAUTH_ISSUER, MCPOAuthService } from "./mcp-oauth.js";
import { TokenValidator } from "./token-validator.js";

export class MCPAuthenticationError extends Error {
	constructor() {
		super("Invalid MCP token.");
	}
}

export class AuthMiddleware {
	private readonly tokenValidator: TokenValidator;
	private readonly ipAuthService: IPAuthenticationService;
	private readonly mcpOAuth: MCPOAuthService | null;

	constructor(
		d1: D1Database,
		ctx: WaitUntilContext,
		jwtSecret?: string,
		mcpOrigin = MCP_OAUTH_ISSUER,
	) {
		this.tokenValidator = new TokenValidator(d1, ctx);
		this.ipAuthService = new IPAuthenticationService(d1, ctx);
		this.mcpOAuth = jwtSecret ? new MCPOAuthService(d1, jwtSecret, mcpOrigin) : null;
	}

	private extractBearerToken(authHeader?: string): string | null {
		if (!authHeader) return null;
		return /^Bearer ([^\s]+)$/i.exec(authHeader)?.[1] ?? null;
	}

	async optionalAuth(request: Request): Promise<AuthContext> {
		const authHeader = request.headers.get("authorization");
		const token = this.extractBearerToken(authHeader || undefined);
		const { ip: clientIP } = extractClientInfo(request);

		// Explicit credentials must never fall back to another identity.
		if (authHeader !== null) {
			if (!token) throw new MCPAuthenticationError();

			if (MCP_TOKEN_FORMAT.test(token)) {
				const validation = await this.tokenValidator.validateToken(token);

				if (validation.valid) {
					logger.info(`Token authentication successful for userId: ${validation.userData?.userId}`);

					return {
						isAuthenticated: true,
						userId: validation.userData?.userId,
						email: validation.userData?.email,
						credentialId: validation.userData?.credentialId,
						planType: validation.userData?.planType,
						authMethod: "token",
					};
				}

				logger.warn("MCP token authentication rejected.");
				throw new MCPAuthenticationError();
			}

			if (token.startsWith(MCP_ACCESS_TOKEN_PREFIX) && this.mcpOAuth) {
				const oauthAuth = await this.mcpOAuth.authenticateAccessToken(token);
				if (oauthAuth) {
					logger.info(`MCP OAuth authentication successful for userId: ${oauthAuth.userId}`);
					return oauthAuth;
				}
				logger.warn("MCP OAuth access token rejected.");
				throw new MCPAuthenticationError();
			}

			logger.warn("MCP credential format rejected.");
			throw new MCPAuthenticationError();
		}

		// Try IP-based authentication
		const ipAuthResult = await this.ipAuthService.checkIPAuthentication(clientIP);
		if (ipAuthResult) {
			logger.info(
				`IP-based authentication successful for userId: ${ipAuthResult.userId} from IP: ${clientIP}`,
			);

			return {
				isAuthenticated: true,
				userId: ipAuthResult.userId,
				email: ipAuthResult.email,
				planType: ipAuthResult.planType,
				authMethod: "ip",
			};
		}

		// No authentication method succeeded
		logger.info(
			`No authentication provided - allowing unauthenticated access from IP: ${clientIP}`,
		);

		return { isAuthenticated: false, authMethod: "anonymous" };
	}
}

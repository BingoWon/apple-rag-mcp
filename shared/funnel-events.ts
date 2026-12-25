export const PUBLIC_FUNNEL_EVENTS = [
	"copy_mcp_prompt",
	"copy_cli_prompt",
	"connect_guide_view",
	"pricing_view",
	"upgrade_click",
	"github_star_click",
] as const;

export const SERVER_FUNNEL_EVENTS = [
	"mcp_initialize",
	"mcp_tools_list",
	"mcp_auth_challenge",
	"oauth_register",
	"oauth_authorize_start",
	"oauth_authorize_error",
	"oauth_approve",
	"oauth_deny",
	"oauth_token_issued",
	"oauth_token_error",
	"cli_auth_start",
	"cli_auth_complete",
	"rate_limit_hit",
	"signup_completed",
	"checkout_started",
	"checkout_completed",
] as const;

export const ALL_FUNNEL_EVENTS = [...PUBLIC_FUNNEL_EVENTS, ...SERVER_FUNNEL_EVENTS] as const;

export type PublicFunnelEvent = (typeof PUBLIC_FUNNEL_EVENTS)[number];
export type ServerFunnelEvent = (typeof SERVER_FUNNEL_EVENTS)[number];
export type FunnelEvent = (typeof ALL_FUNNEL_EVENTS)[number];
export type FunnelChannel = "web" | "mcp" | "cli" | "oauth";

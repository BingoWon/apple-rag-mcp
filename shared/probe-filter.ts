export type ToolLogTable = "search_logs" | "fetch_logs" | "browse_logs";

const PROBE_CLIENT_NAMES = [
	"faceabotprobe",
	"brickbluebot",
	"mcpyp-incremental",
	"evyai mcp check",
] as const;

/**
 * Returns a SQL boolean predicate that evaluates to TRUE for genuine user traffic
 * and FALSE for automated MCP directory/registry probes and empty-arg scanner bursts.
 */
export function notProbeSql(table: ToolLogTable): string {
	const nameList = PROBE_CLIENT_NAMES.map((n) => `'${n}'`).join(",");
	const clientChecks = [
		`lower(coalesce(client_name,'')) NOT IN (${nameList})`,
		"instr(lower(coalesce(client_name,'')), 'probe') = 0",
		"instr(lower(coalesce(client_name,'')), 'crawler') = 0",
		"instr(lower(coalesce(reported_client,'')), 'probe') = 0",
	];
	if (table === "search_logs") {
		clientChecks.push(
			"NOT (outcome = 'invalid' AND error_code = 'INVALID_ARGUMENTS' AND trim(coalesce(requested_query,'')) = '')",
		);
	} else if (table === "fetch_logs") {
		clientChecks.push(
			"NOT (outcome = 'invalid' AND error_code = 'INVALID_ARGUMENTS' AND trim(coalesce(requested_url,'')) = '')",
		);
	}
	return `(${clientChecks.join(" AND ")})`;
}

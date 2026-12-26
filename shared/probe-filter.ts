export type ToolLogTable = "search_logs" | "fetch_logs" | "browse_logs";

const agents = [
	"brickbluebot",
	"kitscout-livecheck",
	"mcpyp-incremental",
	"faceabotprobe",
	"teppi-probe",
	"agentvalcon-collector",
	"agent-collector",
	"agent-index",
	"evyai mcp check",
	"rokmcp-collector",
	"storkmcpdirectory",
	"botco-mcp-check",
	"mcp-ad-measurement",
]
	.map((name) => `'${name}'`)
	.join(",");

// Compare the first product token so version suffixes don't change attribution.
export function notProbeSql(table: ToolLogTable, alias: "" | "f." | "s." = ""): string {
	const ua = `lower(trim(coalesce(${alias}client_name,'')))`;
	const product = `substr(${ua},1,instr(${ua}||'/','/')-1)`;
	const checks = [
		`NOT (${product}='mozilla' AND instr(${ua},'compatible')>0 AND (instr(${ua},'crawler')>0 OR instr(${ua},'probe')>0))`,
		`${product} NOT IN (${agents})`,
		`instr(${product},'probe')=0 AND instr(${product},'crawler')=0`,
		`instr(lower(coalesce(${alias}reported_client,'')),'probe')=0`,
	];
	if (table !== "browse_logs") {
		const field = table === "search_logs" ? "requested_query" : "requested_url";
		checks.push(
			`NOT (${alias}outcome='invalid' AND coalesce(${alias}error_code,'')='INVALID_ARGUMENTS' AND trim(coalesce(${alias}${field},''))='')`,
		);
	}
	return "(" + checks.join(" AND ") + ")";
}

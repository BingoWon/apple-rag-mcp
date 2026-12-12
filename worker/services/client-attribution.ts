// Match the first product token, never client names buried in a URL or comment.
const familySQL = `CASE
 WHEN ua='' THEN 'missing'
 WHEN agent='opencode' THEN 'opencode'
 WHEN agent='claude-code' THEN 'claude'
 WHEN agent='codex-mcp-client' OR (agent='openai-mcp' AND instr(ua,'(codex)')>0) THEN 'codex'
 WHEN agent IN ('dsh-mcp-client','deepseek-harness','deepseek harness') THEN 'deepseek-harness'
 WHEN agent='workbuddy' THEN 'workbuddy'
 WHEN agent IN ('trae','trae-cn') THEN 'trae'
 WHEN agent='pi-coding-agent' THEN 'pi'
 WHEN agent IN ('vscode','vscode-insiders') THEN 'vscode'
 WHEN agent='cline' THEN 'cline'
 WHEN agent='antigravity' THEN 'antigravity'
 WHEN agent='cursor' THEN 'cursor'
 WHEN agent='apple-rag-cli' THEN 'apple_cli'
 WHEN agent IN ('brickbluebot','kitscout-livecheck','mcpyp-incremental','faceabotprobe','teppi-probe','agentvalcon-collector',
 'agent-collector','agent-index','evyai mcp check','rokmcp-collector','storkmcpdirectory','botco-mcp-check','mcp-ad-measurement') THEN 'probe'
 WHEN agent IN ('curl','python-urllib','python-httpx','python-httpx2','python-requests','python-aiohttp','go-http-client','undici','node','mozilla') THEN 'http'
 ELSE 'unrecognized' END`;

const environment = `CASE
 WHEN family='unrecognized' AND length(agent) BETWEEN 2 AND 28 AND agent GLOB '[a-z]*' AND agent NOT GLOB '*[^a-z-]*'
 AND tail GLOB '[0-9]*' THEN agent
 WHEN family!=ua_family THEN NULL
 WHEN family IN ('probe','http') THEN CASE WHEN agent='mozilla' THEN 'browser' ELSE agent END
 WHEN family='claude' AND host IN ('claude-vscode','claude-desktop','cli','sdk-cli','t3-code') THEN host
 WHEN family='cursor' AND host IN ('darwin arm64','darwin x64','win32 x64','win32 arm64','linux x64','linux arm64') THEN host
 WHEN family='opencode' AND ua GLOB 'opencode/*/cli' THEN 'cli'
 ELSE NULL END`;
const version = `CASE WHEN length(candidate) BETWEEN 1 AND 32
 AND candidate GLOB '[0-9]*' AND candidate NOT GLOB '*[^0-9a-z.+-]*'
 AND family=ua_family AND family NOT IN ('unrecognized','missing') AND agent!='mozilla' THEN candidate END`;

// Use the same bounded client dimensions in live reports and daily aggregates.
export function attributedCalls(raw: string) {
	return `WITH raw AS (${raw}), tokens AS (
 SELECT *,substr(ua,1,instr(ua||'/','/')-1) agent FROM raw
 ), detected AS (SELECT *,${familySQL} ua_family FROM tokens),
 classified AS (SELECT *,coalesce(reported_client,ua_family) family FROM detected), 
 parts AS (
 SELECT *,CASE WHEN family='opencode' AND ua LIKE 'opencode/latest/%' THEN substr(ua,17)
 ELSE substr(ua,instr(ua,'/')+1) END tail,
 ltrim(substr(ua,instr(ua,'(')+1)) host_tail FROM classified
 ), parsed AS (SELECT *,
 CASE WHEN family='apple_cli' AND nullif(trim(client_version),'') IS NOT NULL THEN lower(trim(client_version))
 ELSE substr(tail,1,instr(replace(replace(tail,'/',' '),'(',' ')||' ',' ')-1) END candidate,
 substr(host_tail,1,instr(replace(host_tail,')',',')||',',',')-1) host FROM parts),
 attributed AS (
 SELECT tool,channel,outcome,status_code,created_at,user_id,visitor_key,family,
 ${environment} AS environment, CASE WHEN family IN ('probe','http') THEN agent END AS version_label,
 ${version} AS version FROM parsed)`;
}

import { CODE_MODE_TOOLS, LITE_MODE_TOOLS, XboxCatalog } from "@xbox-codemode/core";

const CHARS_PER_TOKEN = 4;

function estTokens(obj: unknown): { chars: number; tokens: number } {
  const chars = JSON.stringify(obj).length;
  return { chars, tokens: Math.ceil(chars / CHARS_PER_TOKEN) };
}

function main(): void {
  const catalog = new XboxCatalog();

  // Build what a naive 1-tool-per-endpoint MCP server would register for all 763 PlayFab REST ops
  const naivePlayFabTools = catalog.index.playfab.map((op) => ({
    name: `playfab_${op.service.toLowerCase()}_${op.op}`,
    description: `${op.method} ${op.path} — ${op.summary}`,
    inputSchema: op.req ? catalog.resolveSchema(op.req, 2) : { type: "object", properties: {} },
  }));

  const naive = estTokens(naivePlayFabTools);
  const codeMode = estTokens(CODE_MODE_TOOLS);
  const liteMode = estTokens(LITE_MODE_TOOLS);
  const reductionPct = (((naive.tokens - codeMode.tokens) / naive.tokens) * 100).toFixed(2);

  console.log("| Mode | Tools registered | Schema chars | Est. tokens (~4 chars/tok) | Reduction vs naive |");
  console.log("| --- | ---: | ---: | ---: | ---: |");
  console.log(`| Naive PlayFab MCP (1 tool / endpoint) | ${naivePlayFabTools.length} | ${naive.chars.toLocaleString()} | ~${naive.tokens.toLocaleString()} | baseline |`);
  console.log(`| **xbox-codemode (Code Mode)** | **${CODE_MODE_TOOLS.length}** | **${codeMode.chars.toLocaleString()}** | **~${codeMode.tokens.toLocaleString()}** | **-${reductionPct}%** |`);
  console.log(`| xbox-codemode Worker (Free Lite Mode) | ${LITE_MODE_TOOLS.length} | ${liteMode.chars.toLocaleString()} | ~${liteMode.tokens.toLocaleString()} | -${(((naive.tokens - liteMode.tokens) / naive.tokens) * 100).toFixed(2)}% |`);
}

main();

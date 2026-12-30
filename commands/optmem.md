---
description: OptMem memory status, recall, config, autonote, autonap, model
argument-hint: "[status|recall <regex>|config [global] ...|autonote [on|off]|autonap [on|off]|model <name|default>]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/src/optmem-cli.ts" *)
---
Run this exact command with the Bash tool and reply with its output verbatim, with no extra commentary and no other tool calls:

node "${CLAUDE_PLUGIN_ROOT}/src/optmem-cli.ts" "--project-cwd=${CLAUDE_PROJECT_DIR}" <<'__OPT_MEM_ARGS_EOF_4b9e__'
$ARGUMENTS
__OPT_MEM_ARGS_EOF_4b9e__

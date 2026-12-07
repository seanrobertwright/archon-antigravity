import type { ProviderCapabilities } from '@archon/provider-contract';

/**
 * What the provider promises Archon. Each `false` is a feature `agy` print mode has no
 * per-invocation control for, or one this provider could not verify.
 */
export const AGY_CAPABILITIES: ProviderCapabilities = {
  // Print mode waits for agy's own background tasks before its result, but the stream
  // carries no lifecycle for them (or for subagents), so nothing is reported.
  backgroundWork: 'unobserved',
  sessionResume: true, // `--conversation <id>`
  // Print mode has no fork: `sessionFork` and `turnMessages` are left out.
  mcp: false, // agy reads MCP servers only from its own config files
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  // `--json-schema` returns `result.structured_output`. Whether agy constrains decoding
  // with a grammar could not be verified, so this is the weaker tier and Archon validates.
  structuredOutput: 'best-effort',
  structuredOutputCorrection: 'same-session',
  requiresAllPropertiesRequired: false,
  envInjection: true,
  costControl: false,
  costReporting: false, // agy reports tokens, never a price
  tokenReporting: true,
  stopReasonReporting: true,
  // `result.num_turns` counts the whole conversation, not this turn, so it is not reported.
  turnCountReporting: false,
  // `init.model` echoes the requested id rather than a resolved one.
  resolvedModelReporting: false,
  effortControl: true, // `--effort`, clamped to the rungs the model lists
  fallbackModel: false,
  sandbox: false, // Archon's per-node `sandbox:` shape; `assistants.agy.sandbox` maps to `--sandbox`
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};

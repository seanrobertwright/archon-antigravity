import type {
  ProviderChunk,
  ProviderFailure,
  ProviderFailureClass,
} from '@archon/provider-contract';

export type ResultChunk = Extract<ProviderChunk, { type: 'result' }>;

/** Longest evidence kept on a failure. agy's invalid-model error lists every model. */
const EVIDENCE_MAX_CHARS = 2000;

function capEvidence(text: string): string {
  return text.length <= EVIDENCE_MAX_CHARS ? text : `${text.slice(0, EVIDENCE_MAX_CHARS)}…`;
}

/**
 * A failed turn as the one `result` chunk the contract requires, keeping agy's own text as
 * evidence (or the subtype when agy said nothing). The class always comes from a structured
 * signal, never from that text.
 */
export function failureResult(
  failureClass: ProviderFailureClass,
  errorSubtype: string,
  evidence: string | undefined,
  extra: Pick<ProviderFailure, 'resetAt'> = {}
): ResultChunk {
  const failure: ProviderFailure = {
    class: failureClass,
    evidence: capEvidence(evidence?.trim() || errorSubtype),
    ...extra,
  };
  return { type: 'result', isError: true, errorSubtype, errors: [failure.evidence], failure };
}

/** An error whose thrower already knows its class, such as a binary that cannot be found. */
export class ClassifiedProviderError extends Error {
  constructor(
    readonly failureClass: ProviderFailureClass,
    readonly errorSubtype: string,
    message: string
  ) {
    super(message);
    this.name = 'ClassifiedProviderError';
  }
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
/** Shorter values are too likely to be ordinary words to blank out everywhere. */
const SECRET_MIN_CHARS = 8;

/**
 * Blanks the value of every environment variable whose name suggests a secret. This
 * provider reads no credentials, but agy's own error output is kept as evidence, and it
 * runs with the environment Archon gives it.
 */
export function redactEnvSecrets(text: string, env: NodeJS.ProcessEnv): string {
  let redacted = text;
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < SECRET_MIN_CHARS || !SECRET_NAME.test(name)) continue;
    redacted = redacted.split(value).join('[redacted]');
  }
  return redacted;
}

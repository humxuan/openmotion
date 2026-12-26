/**
 * Local provider registry for the self-hosted model gateway.
 *
 * S1 ships the built-in registry surface consumed by `/motion-api/models/providers/:provider/reference`.
 * S2 extends this module with real channel adapters (Volcengine Ark, DeepSeek, Bailian, ...).
 */
export interface LocalProviderReference {
  readonly id: string;
  readonly label: string;
  readonly uri: string;
  readonly content: string;
}

const SELF_HOSTED_REFERENCE = `# Self-hosted model gateway

This deployment routes image, video and speech generation through model providers
configured by the workspace administrator. Credentials never leave the server.

- \`MODEL_GATEWAY_MODE=own\` uses the configured provider registry.
- \`MODEL_GATEWAY_MODE=mock\` produces deterministic local media for development and tests.
- Provider availability is reported by \`GET /motion-api/models/status\`.
`;

const LEGACY_REFERENCE = `# Legacy gateway reference

This deployment keeps the legacy cloud gateway reference for backward compatibility.
New workspaces should use \`own\` providers configured on the server.
`;

export const LOCAL_PROVIDER_REFERENCES: Readonly<Record<string, LocalProviderReference>> = {
  own: {
    id: 'own',
    label: 'Self-hosted gateway',
    uri: 'openmotion://workflow/media/own',
    content: SELF_HOSTED_REFERENCE,
  },
  opendesign: {
    id: 'opendesign',
    label: 'Legacy gateway',
    uri: 'openmotion://workflow/media/legacy',
    content: LEGACY_REFERENCE,
  },
};

export function findLocalProviderReference(id: string): LocalProviderReference | undefined {
  return Object.hasOwn(LOCAL_PROVIDER_REFERENCES, id) ? LOCAL_PROVIDER_REFERENCES[id] : undefined;
}

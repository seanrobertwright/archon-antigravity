import {
  PROVIDER_PLUGIN_PROTOCOL,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import packageJson from '../package.json';
import { AGY_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';
import { AGY_PROVIDER_ID } from './provider';

const installSchema = z.toJSONSchema(configSchemas.install, { io: 'input' });

/**
 * What the plugin tells Archon about itself in the handshake. It declares no credentials:
 * agy signs in with its own login, so Archon has nothing to store or deliver.
 */
export const descriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: AGY_PROVIDER_ID,
  displayName: 'Antigravity CLI (Google)',
  version: packageJson.version,
  capabilities: AGY_CAPABILITIES,
  credentials: { kind: 'static', specs: [] },
  configSchema: installSchema,
  config: {
    install: installSchema,
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});

// A bridge spawned by a daemon holds an allowlisted environment: no store login in any spelling, no token-file path, no key.
import { describe, expect, it } from 'vitest';
import { forBridge } from '../src/interactive/bridge-pool.js';

describe('forBridge', () => {
  it('keeps the plumbing and the bridge\'s own scoped values, drops everything else (denylist-proof)', () => {
    const out = forBridge({
      WICKED_STORE_URL: 'postgres://u:p@h/db', WICKED_MEMORY_DB: 'postgres://u:p@h/m', WICKED_KNOWLEDGE_DB: 'postgres://u:p@h/k', WICKED_XEDGE_DB: 'postgres://u:p@h/x', // ggignore: made-up test values
      WICKED_CREW_TOKENS: '/x/tokens.json', PGPASSWORD: 'p', PGHOST: 'h', DATABASE_URL: 'postgres://u:p@h/d', WICKED_SOME_NEW_DB: 'x', OPENAI_API_KEY: 'k', // ggignore: made-up test values
      'npm_config_//registry.example/:_authToken': 'abc', HTTPS_PROXY: 'http://proxy:3128',
      NPM_CONFIG_KEY: 'private-key', npm_config_cert: 'c', NPM_CONFIG_PASSPHRASE: 'p', WI_EXPORT_ASSET_ROOTS: '/assets',
      LD_LIBRARY_PATH: '/nix/lib', FONTCONFIG_PATH: '/f', NODE_EXTRA_CA_CERTS: '/ca.pem', NODE_TLS_REJECT_UNAUTHORIZED: '0',
      PATH: '/usr/bin', HOME: '/h', LANG: 'C', npm_config_cache: '/c', PLAYWRIGHT_BROWSERS_PATH: '/pw',
      WICKED_CREW_API: 'http://127.0.0.1:1/_bridge/k', WICKED_BRIDGE_SPAWN_TOKEN: 't', WICKED_BUS_DATA_DIR: '/bus',
    });
    expect(Object.keys(out).sort()).toEqual(['FONTCONFIG_PATH', 'HOME', 'HTTPS_PROXY', 'LANG', 'LD_LIBRARY_PATH', 'NODE_EXTRA_CA_CERTS', 'PATH', 'PLAYWRIGHT_BROWSERS_PATH', 'WI_EXPORT_ASSET_ROOTS', 'WICKED_BRIDGE_SPAWN_TOKEN', 'WICKED_BUS_DATA_DIR', 'WICKED_CREW_API', 'npm_config_cache'].sort());
  });
});

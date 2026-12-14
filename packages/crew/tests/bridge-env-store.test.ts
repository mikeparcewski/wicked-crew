// A bridge spawned by a team daemon is not handed the team store's URL or the path to the token file (c-deckrc3 note).
import { describe, expect, it } from 'vitest';
import { forBridge } from '../src/interactive/bridge-pool.js';

describe('forBridge', () => {
  it('drops the team store URL and the token-file path, keeps what a bridge needs', () => {
    const out = forBridge({ WICKED_STORE_URL: 'postgres://u:p@h/db', // ggignore: made-up test value
      WICKED_CREW_TOKENS: '/x/tokens.json', PATH: '/usr/bin', HOME: '/h', WICKED_CREW_API: 'http://127.0.0.1:1' });
    expect(out['WICKED_STORE_URL']).toBeUndefined();
    expect(out['WICKED_CREW_TOKENS']).toBeUndefined();
    expect(out).toMatchObject({ PATH: '/usr/bin', HOME: '/h', WICKED_CREW_API: 'http://127.0.0.1:1' });
  });
});

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from '../zod.js';
import type { Actor, RosterSeat, SeatDefaults, SeatProvider } from '../core/types.js';
import { managedSeatProvider } from '../core/managed-seat-key.js';
import { chatModelClis, chatModelId, chatModelInvocation } from './chat-model.js';
import { modelCatalogClis } from './model-catalog.js';
import { isHumanOperator } from './watch-routes.js';

const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const defaultsSchema = z.strictObject({
  name: z.string().trim().min(1).max(80).refine((name) => !/[\x00-\x1f\x7f]/.test(name)),
  provider: z.strictObject({ kind: z.literal('cli'), key: z.string().max(32) }),
  model: z.string().regex(chatModelId).nullable(),
  effort: effort.nullable(),
});
const entriesSchema = z.array(z.strictObject({ key: z.string(), defaults: defaultsSchema }));
type Entry = z.infer<typeof entriesSchema>[number];

const efforts: Partial<Record<string, SeatProvider['efforts']>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh'],
  pi: ['low', 'medium', 'high', 'xhigh', 'max'],
};
const effortArgs = {
  claude: { prefix: 'claude', flag: ' --effort=' },
  codex: { prefix: 'codex exec', flag: ' -c model_reasoning_effort=' },
  pi: { prefix: 'pi', flag: ' --thinking ' },
} as const;
function invocationFor(base: RosterSeat, defaults: SeatDefaults): string | null {
  if (typeof base.headless_invocation !== 'string') return null;
  let invocation = base.headless_invocation;
  if (defaults.effort !== null) {
    if (!efforts[base.key]?.includes(defaults.effort)) return null;
    const spec = effortArgs[base.key as keyof typeof effortArgs];
    if (spec === undefined) return null;
    const { prefix, flag } = spec;
    if (!invocation.startsWith(prefix + ' ') ||
      /(?:^|\s)--(?:effort|thinking)(?:[=\s]|$)|model_reasoning_effort\s*=/.test(invocation)) return null;
    invocation = prefix + flag + defaults.effort + invocation.slice(prefix.length);
  }
  return defaults.model === null ? invocation : chatModelInvocation(base.key, invocation, defaults.model);
}

export class ManagedSeats {
  private entries: Entry[];
  private readonly path: string;

  constructor(stateHome: string) {
    // The state-home registry reserves daemon-* for operator data outside worker read roots.
    this.path = join(stateHome, 'daemon-managed-seats.json');
    try {
      this.entries = entriesSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.entries = [];
    }
  }

  providers(roster: readonly RosterSeat[]): SeatProvider[] {
    return roster.filter((seat) => chatModelClis.includes(seat.key) && seat.category !== 'judge').map((seat) => ({
      key: seat.key,
      name: seat.display_name,
      ready: seat.auth === 'signed_in' || seat.local_only === true,
      modelCatalog: modelCatalogClis.includes(seat.key),
      efforts: efforts[seat.key] ?? [],
    }));
  }

  save(defaults: SeatDefaults, roster: readonly RosterSeat[], key?: string): Entry | null {
    const previous = key === undefined ? undefined : this.entries.find((entry) => entry.key === key);
    if (key !== undefined && previous === undefined) return null;
    if (previous !== undefined && previous.defaults.provider.key !== defaults.provider.key) {
      throw new Error('A seat keeps its provider. Add a new seat to use a different provider.');
    }
    const base = roster.find((seat) => seat.key === defaults.provider.key);
    if (base === undefined || !this.providers([base]).length || invocationFor(base, defaults) === null) {
      throw new Error('This provider does not support those defaults.');
    }
    const entry = { key: key ?? `${base.key}#studio_${randomUUID().replaceAll('-', '')}`, defaults };
    const next = previous === undefined ? [...this.entries, entry] : this.entries.map((row) => row.key === key ? entry : row);
    const scratch = `${this.path}.${randomUUID()}.tmp`;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(scratch, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(scratch, this.path);
    } finally {
      rmSync(scratch, { force: true });
    }
    this.entries = next;
    return entry;
  }

  addToRoster(roster: RosterSeat[]): RosterSeat[] {
    const existing = new Map(roster.map((seat) => [seat.key, seat]));
    const added = this.entries.flatMap(({ key, defaults }) => {
      if (managedSeatProvider(key) !== defaults.provider.key || existing.has(key)) return [];
      const base = existing.get(defaults.provider.key);
      if (base === undefined) return [];
      const invocation = invocationFor(base, defaults);
      if (invocation === null) return [];
      // Named seats share their provider's credentials. Only the provider offers sign-in.
      const transport = { ...base };
      delete transport.login_invocation;
      delete transport.logout_invocation;
      delete transport.sign_in;
      delete transport.sign_in_on;
      return [{
        ...transport, key, display_name: defaults.name, headless_invocation: invocation, seat_defaults: defaults,
      }];
    });
    return [...roster, ...added];
  }
}

export function registerManagedSeatRoutes(
  app: FastifyInstance,
  path: string,
  seats: ManagedSeats,
  roster: () => RosterSeat[],
  actorOf: (req: { actor?: Actor }) => Actor,
): void {
  app.get(path, async () => ({ providers: seats.providers(roster()) }));
  for (const method of ['POST', 'PUT'] as const) {
    app.route({
      method,
      url: method === 'POST' ? path : path + '/:key',
      handler: async (req, reply) => {
        if (!isHumanOperator(actorOf(req))) return reply.code(403).send({ error: 'Only an operator can manage seats.' });
        const parsed = defaultsSchema.safeParse(req.body);
        if (!parsed.success) return reply.code(400).send({ error: 'Enter a seat name, provider and supported defaults.' });
        const key = method === 'PUT' ? (req.params as { key: string }).key : undefined;
        const currentRoster = roster();
        if (key !== undefined && managedSeatProvider(key) === null) return reply.code(404).send({ error: 'Seat not found.' });
        const base = currentRoster.find((seat) => seat.key === parsed.data.provider.key);
        if (base === undefined || !seats.providers([base]).length || invocationFor(base, parsed.data) === null) {
          return reply.code(400).send({ error: 'This provider does not support those defaults.' });
        }
        if (key !== undefined && currentRoster.find((seat) => seat.key === key)?.seat_defaults?.provider.key !== parsed.data.provider.key) {
          return reply.code(409).send({ error: 'Choose the seat’s current provider.' });
        }
        const entry = seats.save(parsed.data, currentRoster, key);
        return entry === null ? reply.code(404).send({ error: 'Seat not found.' }) : reply.code(method === 'POST' ? 201 : 200).send(entry);
      },
    });
  }
}

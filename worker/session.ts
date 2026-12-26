import { NOW, all, statement } from './db';
import type { Env } from './types';

export type SessionPayload = { sub: string; iat: number; exp: number };
const encoder = new TextEncoder();

const adjectives =
  'Anxious Bashful Bewildered Bouncy Brave Brisk Bubbly Buttered Candid Chatty Cheerful Chilly Clammy Clumsy Confused Cosmic Crispy Crooked Cuddly Curious Damp Dapper Dazzled Determined Devoted Dizzy Doomed Dopey Doubtful Drowsy Eager Earnest Elastic Elegant Emotional Enormous Fearless Feral Fidgety Flustered Fluffy Forgetful Frantic Fussy Gallant Gentle Giddy Gloomy Glorious Grumpy Hasty Haunted Hopeful Humble Hungry Idle Impatient Jolly Jumpy Lanky Lonely Loyal Lucid Lumpy Melodic Mighty Misty Moody Naked Nervous Noble Nosy Obedient Optimistic Peaceful Peckish Pensive Plucky Polite Precious Prickly Proud Puzzled Quiet Radiant Reckless Restless Rowdy Rusty Sandy Serene Shameless Sincere Sleepy Slippery Sneaky Soggy Solemn Sticky Stubborn'.split(' ');
const nouns =
  'Aardvark Acorn Anchovy Antelope Armadillo Badger Bagpipe Barnacle Beetle Bison Blanket Bobcat Bonfire Buffalo Bumblebee Cactus Camel Capybara Caterpillar Chameleon Chestnut Chinchilla Cinnamon Clarinet Cockatoo Compass Cormorant Crayfish Cricket Crocodile Cucumber Cymbal Dandelion Dolphin Donkey Dormouse Dragonfly Dumpling Eagle Eel Elk Falcon Ferret Firefly Flamingo Flapjack Gazelle Gecko Gerbil Gibbon Goblin Gopher Grasshopper Guppy Hamster Hedgehog Heron Hornet Ibis Iguana Jackdaw Jellyfish Kestrel Kettle Kingfisher Koala Lantern Lemming Lemon Lobster Magpie Mammoth Mandolin Manatee Marmot Meerkat Mongoose Moose Moth Muffin Narwhal Newt Nightjar Ocelot Octopus Otter Owl Pancake Pangolin Parsnip Pelican Penguin Pickle Platypus Puffin Quokka Raccoon Radish Walrus Wombat'.split(' ');

/** The same sequence of names as the former generate_burner_name(). */
export function burnerName(sequence: number) {
  const total = adjectives.length * nouns.length;
  const index = ((sequence % total) * 104729) % total;
  const cycle = Math.floor(sequence / total);
  return `${adjectives[Math.floor(index / nouns.length)]} ${nouns[index % nouns.length]}${cycle > 0 ? ` ${cycle + 1}` : ''}`;
}

function base64url(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64url(value: string) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function hmac(secret: string, value: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}

function equalBytes(left: Uint8Array, right: Uint8Array) {
  let different = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) different |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return different === 0;
}

export async function signSession(env: Env, payload: SessionPayload) {
  const body = base64url(encoder.encode(JSON.stringify(payload)));
  return `${body}.${base64url(await hmac(env.SESSION_SECRET, body))}`;
}

export async function verifySession(env: Env, token: string | null): Promise<SessionPayload | null> {
  if (!token) return null;
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra) return null;
  try {
    const expected = await hmac(env.SESSION_SECRET, body);
    if (!equalBytes(expected, decodeBase64url(signature))) return null;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64url(body))) as SessionPayload;
    if (typeof payload.sub !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(payload.sub)) return null;
    if (!Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function bearer(request: Request) {
  const value = request.headers.get('authorization');
  return value?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
}

export async function requireSession(request: Request, env: Env) {
  return verifySession(env, bearer(request));
}

export async function createAnonymousSession(env: Env) {
  const now = Math.floor(Date.now() / 1000);
  const sub = crypto.randomUUID();
  // The former register_anon_user(). The counter replaces the burner_name_seq sequence.
  // shortcut: a failure between the two steps leaves a user without a profile whose token was never issued.
  const [, counter] = await env.DB.batch<{ value: number }>([
    statement(env, (bind) => `insert into auth_users (id, created_at, last_sign_in_at) values (${bind(sub)}, ${NOW}, ${NOW})`),
    statement(env, () => `update counters set value = value + 1 where name = 'burner_name' returning value`)
  ]);
  await all(env, (bind) => `insert into profiles (id, display_name) values (${bind(sub)}, ${bind(burnerName(counter.results[0].value - 1))})`);
  const payload = { sub, iat: now, exp: now + 60 * 60 * 24 * 365 * 2 };
  return { token: await signSession(env, payload), user_id: sub, expires_at: new Date(payload.exp * 1000).toISOString() };
}

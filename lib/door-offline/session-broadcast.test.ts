// Run from the worktree root:
//   TSX_TSCONFIG_PATH=$PWD/tsconfig.json pnpm exec tsx --test lib/door-offline/session-broadcast.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  announceSignedOut,
  DOOR_SESSION_CHANNEL,
  DOOR_SESSION_SIGNAL_KEY,
  listenForSignedOut,
  type BroadcastChannelLike,
  type SessionBroadcastEnv,
} from './session-broadcast';

// A tiny bus: channels with the same name hear each other, like tabs of one browser.
function makeBus() {
  const channels: Array<{ name: string; channel: BroadcastChannelLike }> = [];
  const storageHandlers: Array<Parameters<SessionBroadcastEnv['addStorageListener']>[0]> = [];
  const items = new Map<string, string>();
  const env = (withChannel: boolean): SessionBroadcastEnv => ({
    createChannel: withChannel
      ? (name) => {
          const channel: BroadcastChannelLike = {
            onmessage: null,
            close: () => {
              const at = channels.findIndex((entry) => entry.channel === channel);
              if (at >= 0) channels.splice(at, 1);
            },
            postMessage: (message) => {
              for (const other of channels) {
                if (other.name === name && other.channel !== channel) {
                  other.channel.onmessage?.({ data: message });
                }
              }
            },
          };
          channels.push({ name, channel });
          return channel;
        }
      : null,
    storage: {
      setItem: (key, value) => {
        items.set(key, value);
        for (const handler of storageHandlers) handler({ key, newValue: value });
      },
    },
    addStorageListener: (handler) => {
      storageHandlers.push(handler);
      return () => storageHandlers.splice(storageHandlers.indexOf(handler), 1);
    },
    nonce: () => String(items.size + 1),
  });
  return { env };
}

test('a BroadcastChannel signal reaches the other tab', () => {
  const bus = makeBus();
  let heard = 0;
  const stop = listenForSignedOut(() => {
    heard += 1;
  }, bus.env(true));
  announceSignedOut(bus.env(true));
  assert.equal(heard, 2); // the channel message and the storage write both arrive: receivers must be idempotent
  stop();
  announceSignedOut(bus.env(true));
  assert.equal(heard, 2);
});

test('without BroadcastChannel the storage event carries the signal', () => {
  const bus = makeBus();
  let heard = 0;
  listenForSignedOut(() => {
    heard += 1;
  }, bus.env(false));
  announceSignedOut(bus.env(false));
  assert.equal(heard, 1);
});

test('a sender with BroadcastChannel still reaches a receiver without it', () => {
  const bus = makeBus();
  let heard = 0;
  listenForSignedOut(() => {
    heard += 1;
  }, bus.env(false));
  announceSignedOut(bus.env(true));
  assert.equal(heard, 1);
});

test('an unrelated storage key or message is ignored; the names are stable', () => {
  const bus = makeBus();
  let heard = 0;
  const env = bus.env(false);
  listenForSignedOut(() => {
    heard += 1;
  }, env);
  env.storage?.setItem('other-key', 'signed-out:1');
  assert.equal(heard, 0);
  assert.equal(DOOR_SESSION_CHANNEL, 'saoc-door-session');
  assert.ok(DOOR_SESSION_SIGNAL_KEY.length > 0);
});

test('announce never throws when neither channel nor storage works', () => {
  announceSignedOut({
    createChannel: () => {
      throw new Error('blocked');
    },
    storage: {
      setItem: () => {
        throw new Error('blocked');
      },
    },
    addStorageListener: () => () => undefined,
    nonce: () => '1',
  });
});

test('wiring: the login page announces and wipes; the door hook listens and stops', () => {
  const login = readFileSync('app/admin/login/page.tsx', 'utf8');
  assert.match(login, /announceSignedOut\(\)/);
  assert.match(login, /wipeDoorListBestEffort\(\)/);
  const hook = readFileSync('components/admin/useDoorOffline.ts', 'utf8');
  assert.match(hook, /listenForSignedOut/);
  assert.match(hook, /stopAllDoorControllers|controller\.stop\(\)/);
});

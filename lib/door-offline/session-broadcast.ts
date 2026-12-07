// Tells every open door tab of this browser that the account is signed out. The login page sends
// it on mount: a door tab left open by the previous account must stop its offline controller and
// drop what it holds in memory, not wait for its next request to learn it. BroadcastChannel where
// the browser has it; otherwise a localStorage write, which other tabs see as a `storage` event.
export const DOOR_SESSION_CHANNEL = 'saoc-door-session';
export const DOOR_SESSION_SIGNAL_KEY = 'saoc-door-session-signal';
export const SIGNED_OUT_MESSAGE = 'signed-out';

export interface BroadcastChannelLike {
  postMessage: (message: unknown) => void;
  close: () => void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface SessionBroadcastEnv {
  createChannel: ((name: string) => BroadcastChannelLike) | null;
  storage: Pick<Storage, 'setItem'> | null;
  addStorageListener: (
    handler: (event: { key: string | null; newValue: string | null }) => void,
  ) => () => void;
  nonce: () => string;
}

export function browserSessionBroadcastEnv(): SessionBroadcastEnv {
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null; // storage blocked: only BroadcastChannel can carry the signal
  }
  return {
    createChannel:
      typeof BroadcastChannel === 'undefined'
        ? null
        : (name) => new BroadcastChannel(name) as BroadcastChannelLike, // structurally the same members
    storage,
    addStorageListener: (handler) => {
      const listener = (event: StorageEvent): void =>
        handler({ key: event.key, newValue: event.newValue });
      window.addEventListener('storage', listener);
      return () => window.removeEventListener('storage', listener);
    },
    nonce: () => `${Date.now()}-${Math.random()}`,
  };
}

/** Sends the signed-out signal to the other tabs; never throws. */
export function announceSignedOut(env: SessionBroadcastEnv = browserSessionBroadcastEnv()): void {
  if (env.createChannel !== null) {
    try {
      const channel = env.createChannel(DOOR_SESSION_CHANNEL);
      channel.postMessage(SIGNED_OUT_MESSAGE);
      channel.close();
      return;
    } catch {
      // fall through to the storage event
    }
  }
  try {
    env.storage?.setItem(DOOR_SESSION_SIGNAL_KEY, `${SIGNED_OUT_MESSAGE}:${env.nonce()}`);
  } catch {
    // no channel and no storage: the tab learns at its next request
  }
}

/** Calls `onSignedOut` for each signal from another tab; returns the stop function. */
export function listenForSignedOut(
  onSignedOut: () => void,
  env: SessionBroadcastEnv = browserSessionBroadcastEnv(),
): () => void {
  let channel: BroadcastChannelLike | null = null;
  if (env.createChannel !== null) {
    try {
      channel = env.createChannel(DOOR_SESSION_CHANNEL);
      channel.onmessage = (event) => {
        if (event.data === SIGNED_OUT_MESSAGE) onSignedOut();
      };
    } catch {
      channel = null;
    }
  }
  const stopStorage = env.addStorageListener((event) => {
    if (
      event.key === DOOR_SESSION_SIGNAL_KEY &&
      event.newValue?.startsWith(`${SIGNED_OUT_MESSAGE}:`) === true
    ) {
      onSignedOut();
    }
  });
  return () => {
    stopStorage();
    channel?.close();
  };
}

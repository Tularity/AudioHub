import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'audiohub.ui.sharePrefs';
let saved: Map<string, string>;

/** A fresh module graph is what an app restart looks like to the store. */
async function start() {
  vi.resetModules();
  return import('./store');
}

beforeEach(() => {
  saved = new Map();
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('mode A choices survive a restart', () => {
  it('restores source, backend and bridge per peer', async () => {
    const first = await start();
    first.actions.setSpkSourcePref('peer-a', 'mic');
    first.actions.setSpkBackendPref('peer-a', 'win-device-loopback');
    first.actions.setBridgePref('peer-b', 'CABLE Input');

    const { getState } = await start();
    expect(getState().spkSourcePref).toEqual({ 'peer-a': 'mic' });
    expect(getState().spkBackendPref).toEqual({ 'peer-a': 'win-device-loopback' });
    expect(getState().bridgePref).toEqual({ 'peer-b': 'CABLE Input' });
  });

  it('keeps the rolled-back value when a new choice could not be opened', async () => {
    const first = await start();
    first.actions.setBridgePref('peer-a', 'CABLE Input');
    first.actions.setBridgePref('peer-a', 'BlackHole 2ch');
    first.actions.setBridgePref('peer-a', 'CABLE Input');

    expect((await start()).getState().bridgePref).toEqual({ 'peer-a': 'CABLE Input' });
  });

  it('keeps choices until an authoritative peer list drops the peer', async () => {
    const first = await start();
    first.actions.setSpkSourcePref('peer-a', 'mic');
    first.actions.setSpkSourcePref('peer-b', 'mic');
    first.actions.setPeers('not a list');
    expect((await start()).getState().spkSourcePref).toEqual({ 'peer-a': 'mic', 'peer-b': 'mic' });

    const second = await start();
    second.actions.setPeers([{ fingerprint: 'peer-b' }]);
    expect((await start()).getState().spkSourcePref).toEqual({ 'peer-b': 'mic' });
  });

  it('starts from defaults when the stored value is unusable', async () => {
    saved.set(KEY, '{broken');
    expect((await start()).getState().bridgePref).toEqual({});

    saved.set(KEY, JSON.stringify({ bridgePref: { a: 1, b: 'CABLE Input' }, spkSourcePref: ['mic'] }));
    const { getState } = await start();
    expect(getState().bridgePref).toEqual({ b: 'CABLE Input' });
    expect(getState().spkSourcePref).toEqual({});
  });
});

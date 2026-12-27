import { render, screen, cleanup, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { Component, type ReactNode } from 'react';

// hls.js cannot run in jsdom. Provide a tiny stand-in whose ERROR event can be fired.
const hlsState: { onError?: (event: unknown, data: { fatal: boolean; type: string }) => void } = {};

vi.mock('hls.js', () => {
  class FakeHls {
    static isSupported = () => true;
    static Events = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError' };
    handlers: Record<string, (event: unknown, data: any) => void> = {};
    constructor(_opts?: unknown) {}
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    on = (event: string, cb: (event: unknown, data: any) => void) => {
      this.handlers[event] = cb;
      if (event === 'hlsError') hlsState.onError = cb;
    };
  }
  return { default: FakeHls };
});

import { HlsPlayer } from './HlsPlayer';

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) return <div data-testid="boundary-error">{this.state.error.message}</div>;
    return this.props.children;
  }
}

beforeEach(() => {
  hlsState.onError = undefined;
});

afterEach(cleanup);

describe('HlsPlayer — hook order', () => {
  it('keeps the same hook count when a fatal stream error swaps in the error UI', async () => {
    // Before the fix this render path skipped the 7th hook (useEffect) and threw
    // React #300 "Rendered fewer hooks than expected".
    render(
      <Boundary>
        <HlsPlayer src="https://cdn.test/stream.m3u8" />
      </Boundary>,
    );

    // First render is a <video>. Move to the error UI in the same tree position.
    await act(async () => {
      hlsState.onError?.(null, { fatal: true, type: 'networkError' });
    });

    expect(screen.queryByTestId('boundary-error')).toBeNull();
    expect(screen.getByText('Playback Error')).toBeDefined();
  });
});

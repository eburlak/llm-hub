import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getDaemonArguments, getServeArguments, getSocketPath, getUpArguments } from '../src/tunnel.ts';

describe('tailscale tunnel', () => {
    it('keeps the socket in the state directory while the path is short enough', () => {
        assert.equal(getSocketPath('/srv/llm-hub/.hub/tailscale'), '/srv/llm-hub/.hub/tailscale/tailscaled.sock');
    });

    it('moves the socket to the temp directory when the path is too long for a unix socket', () => {
        const socketPath = getSocketPath(`/srv/${'deep/'.repeat(30)}tailscale`);
        assert.ok(socketPath.length <= 100);
        assert.match(socketPath, /llm-hub-[0-9a-f]{12}\.sock$/);
    });

    it('runs the daemon without root and on a random UDP port', () => {
        assert.deepEqual(getDaemonArguments('/state', '/state/s.sock'), ['--tun=userspace-networking', '--statedir=/state', '--socket=/state/s.sock', '--port=0']);
    });

    it('passes the auth key only when it is set', () => {
        assert.deepEqual(getUpArguments('/s.sock', { hostname: 'llm-hub' }), ['--socket=/s.sock', 'up', '--reset', '--hostname=llm-hub']);
        assert.deepEqual(getUpArguments('/s.sock', { hostname: 'llm-hub', authKey: 'tskey-auth-x' }).at(-1), '--auth-key=tskey-auth-x');
    });

    it('publishes the hub port from loopback', () => {
        assert.deepEqual(getServeArguments('/s.sock', 11500), ['--socket=/s.sock', 'serve', '--bg', '--tcp=11500', 'tcp://127.0.0.1:11500']);
    });
});

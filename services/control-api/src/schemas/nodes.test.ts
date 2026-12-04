import { describe, expect, it } from 'vitest';
import { isNodeAddress, registerNodeSchema } from './nodes.js';

const node = (ipAddress: unknown) => registerNodeSchema.safeParse({ name: 'node-1', hostname: 'node-1.example.com', ipAddress });

describe('the address a node is registered with', () => {
  it.each([
    '192.0.2.10', '0.0.0.0', '127.0.0.1', '2001:db8::10', '[2001:db8::10]', '::1',
    'node-1.example.com', 'NODE-1.Example.COM', 'node-1', 'localhost', 'a.b-c.example', 'xn--nde-1ia.example.com', '1node.example.com',
  ])('accepts the IP address or DNS name %j, unchanged', (address) => {
    const parsed = node(address);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.ipAddress).toBe(address);
  });

  it.each([
    '', ' ', ' node-1.example.com', 'node-1.example.com ', 'node 1.example.com', 'node-1.example.com\n',
    'node-1.example.com:9090', '192.0.2.10:4100', '[2001:db8::10]:4100', 'https://node-1.example.com', '//node-1.example.com',
    'node-1.example.com/path', 'node-1.example.com?x=1', 'node-1.example.com#frag', 'admin@node-1.example.com', 'user:pw@192.0.2.10',
    'node_1.example.com', '-node.example.com', 'node-.example.com', 'node..example.com', '.example.com', 'node-1.example.com.',
    '%6eode.example.com', 'node-1.example.com\\@evil.example', 'javascript:alert(1)', '[node-1.example.com]', '[192.0.2.10]',
    'fe80::1%eth0', '2001:db8::zz', '192.0.2', '192.0.2.256', '3221225985', '0xc0.0.2.1', 'node.example.123', `${'a'.repeat(64)}.example.com`,
    `${'a.'.repeat(127)}example`,
  ])('refuses %j', (address) => {
    expect(isNodeAddress(address)).toBe(false);
    expect(node(address).success).toBe(false);
  });

  it('refuses a value that is not text', () => {
    expect(node(42).success).toBe(false);
    expect(node(undefined).success).toBe(false);
  });
});

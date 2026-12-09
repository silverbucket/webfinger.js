import { describe, it, expect, beforeAll } from 'bun:test';
import WebFinger from '../src/webfinger';

// Type for mocking Node.js process object in tests
type MockProcess = {
  versions: {
    node: string;
  };
  getBuiltinModule?: (id: string) => unknown;
};

// Creates a mock process that serves a fake dns module via getBuiltinModule
function createMockNodeProcess(mockDns: unknown): MockProcess {
  return {
    versions: { node: '22.3.0' },
    getBuiltinModule: (id: string) => id === 'node:dns' ? { promises: mockDns } : undefined
  };
}

function createAbortError(): Error {
  const abortError = new Error('Aborted');
  abortError.name = 'AbortError';
  return abortError;
}

function createAbortablePendingFetch(onAbort?: () => void) {
  return (_url: string | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      return;
    }

    if (signal.aborted) {
      onAbort?.();
      reject(createAbortError());
      return;
    }

    signal.addEventListener('abort', () => {
      onAbort?.();
      reject(createAbortError());
    }, { once: true });
  });
}

describe('WebFinger', () => {
  let webfinger: WebFinger;

  beforeAll(() => {
    webfinger = new WebFinger({
      uri_fallback: true,
      request_timeout: 5000
    });
  });

  describe('Module Loading', () => {
    it('should export WebFinger as a function', () => {
      expect(typeof WebFinger).toBe('function');
    });

    it('should create a WebFinger instance', () => {
      const wf = new WebFinger();
      expect(wf).toBeInstanceOf(WebFinger);
      expect(typeof wf.lookup).toBe('function');
      expect(typeof wf.lookupLink).toBe('function');
    });

    it('should create instance with default config when no params provided', () => {
      const wf = new WebFinger();
      expect(wf).toBeInstanceOf(WebFinger);
    });
  });

  describe('Input Validation', () => {
    it('should reject when called with no parameters', async () => {
      await expect(webfinger.lookup()).rejects.toThrow('address is required');
    });

    it('should reject invalid useraddress format', async () => {
      await expect(webfinger.lookup('asdfg')).rejects.toThrow('invalid useraddress format');
    });

    it('should reject empty string', async () => {
      await expect(webfinger.lookup('')).rejects.toThrow('address is required');
    });

    it('should reject invalid URI format', async () => {
      await expect(webfinger.lookup('http://')).rejects.toThrow('invalid URI format');
    });
  });

  describe('Configuration', () => {
    it('should create instance with custom configuration', () => {
      const customWf = new WebFinger({
        tls_only: false,
        uri_fallback: true,
        request_timeout: 15000
      });
      expect(customWf).toBeInstanceOf(WebFinger);
    });

    it('should handle partial configuration', () => {
      const partialWf = new WebFinger({
        tls_only: false
      });
      expect(partialWf).toBeInstanceOf(WebFinger);
    });
  });

  describe('Localhost Handling', () => {
    it('should handle localhost addresses (expected to fail with connection error)', async () => {
      const localWf = new WebFinger({ request_timeout: 3000 });
      
      await expect(localWf.lookup('me@localhost:8001')).rejects.toThrow();
    });
  });


  describe('lookupLink method', () => {
    it('should reject for unsupported link relations', async () => {
      await expect(webfinger.lookupLink('test@example.com', 'unsupported-rel'))
        .rejects.toThrow('unsupported rel');
    });

  });

  describe('Error Types', () => {
    it('should return WebFingerError instances', async () => {
      try {
        await webfinger.lookup('invalid');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toContain('invalid useraddress format');
      }
    });
  });

  describe('Security Features', () => {
    describe('Private Address Blocking', () => {
      let secureWebfinger: WebFinger;

      beforeAll(() => {
        secureWebfinger = new WebFinger({
          allow_private_addresses: false,
          request_timeout: 1000
        });
      });

      it('should block private IPv4 addresses (10.x.x.x)', async () => {
        await expect(secureWebfinger.lookup('test@10.0.0.1')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block private IPv4 addresses (192.168.x.x)', async () => {
        await expect(secureWebfinger.lookup('test@192.168.1.1')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block private IPv4 addresses (172.16-31.x.x)', async () => {
        await expect(secureWebfinger.lookup('test@172.16.0.1')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@172.31.255.255')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block localhost addresses', async () => {
        await expect(secureWebfinger.lookup('test@127.0.0.1')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@127.1.1.1')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block IPv4 current-network and unspecified addresses', async () => {
        await expect(secureWebfinger.lookup('test@0.0.0.0')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@0.1.2.3')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block link-local addresses (169.254.x.x)', async () => {
        await expect(secureWebfinger.lookup('test@169.254.169.254')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block shared address space before network access (100.64.0.0/10)', async () => {
        const originalFetch = globalThis.fetch;
        let fetchCalled = false;

        globalThis.fetch = async () => {
          fetchCalled = true;
          throw new Error('Network request should not be made for blocked private hosts');
        };

        try {
          const blocked = [
            'test@100.64.0.1',
            'test@100.100.100.200',
            'test@100.127.255.254',
            'test@[::ffff:100.100.100.200]',
            'https://100.100.100.200/latest/meta-data/'
          ];

          for (const address of blocked) {
            await expect(secureWebfinger.lookup(address))
              .rejects.toThrow('private or internal addresses are not allowed');
          }

          expect(fetchCalled).toBe(false);

          globalThis.fetch = async () => new Response(null, {
            status: 302,
            headers: { location: 'http://100.100.100.200/latest/meta-data/ram/security-credentials/' }
          });

          await expect(secureWebfinger.lookup('test@example.com'))
            .rejects.toThrow('redirect to private or internal address blocked');
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should allow addresses outside shared address space (100.64.0.0/10)', async () => {
        const originalFetch = globalThis.fetch;
        const requestedUrls: string[] = [];

        globalThis.fetch = async (url: string | Request) => {
          requestedUrls.push(typeof url === 'string' ? url : url.url);
          return new Response(JSON.stringify({ subject: 'acct:test', links: [] }), {
            status: 200,
            headers: { 'content-type': 'application/jrd+json' }
          });
        };

        try {
          await secureWebfinger.lookup('test@100.63.255.255');
          await secureWebfinger.lookup('test@100.128.0.1');
          expect(requestedUrls).toEqual([
            'https://100.63.255.255/.well-known/webfinger?resource=acct:test@100.63.255.255',
            'https://100.128.0.1/.well-known/webfinger?resource=acct:test@100.128.0.1'
          ]);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should block multicast addresses (224-239.x.x.x)', async () => {
        await expect(secureWebfinger.lookup('test@224.0.0.1')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@239.255.255.255')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block reserved addresses (240+.x.x.x)', async () => {
        await expect(secureWebfinger.lookup('test@240.0.0.1')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@255.255.255.255')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block IPv6 localhost', async () => {
        await expect(secureWebfinger.lookup('test@[::1]')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@[0:0:0:0:0:0:0:1]')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@[::]')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block IPv6 private addresses', async () => {
        await expect(secureWebfinger.lookup('test@[fc00::1]')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@[fd12:3456:789a::1]')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@[fe80::1]')).rejects.toThrow('private or internal addresses are not allowed');
        await expect(secureWebfinger.lookup('test@[febf::1]')).rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block mapped and compatible IPv6 forms of private IPv4 addresses', async () => {
        const mappedAddresses = [
          '[::ffff:127.0.0.1]',
          '[::ffff:10.0.0.1]',
          '[::ffff:192.168.1.1]',
          '[::ffff:169.254.169.254]',
          '[0:0:0:0:0:ffff:7f00:1]',
          '[::127.0.0.1]'
        ];

        for (const address of mappedAddresses) {
          await expect(secureWebfinger.lookup(`test@${address}`))
            .rejects.toThrow('private or internal addresses are not allowed');
        }
      });

      it('should have allow_private_addresses configuration option', () => {
        const permissiveWf = new WebFinger({
          allow_private_addresses: true
        });
        
        expect(permissiveWf.config.allow_private_addresses).toBe(true);
      });

      it('should default to blocking private addresses', () => {
        const defaultWf = new WebFinger();
        expect(defaultWf.config.allow_private_addresses).toBe(false);
      });
    });

    describe('SSRF Prevention (CVE Advisory Tests)', () => {
      it('should block the original PoC attack vector', async () => {
        // Test the exact attack vector from GHSA-8xq3-w9fx-74rv
        const maliciousAddress = 'user@localhost:1234/secret.txt?';
        
        await expect(webfinger.lookup(maliciousAddress))
          .rejects.toThrow('private or internal addresses are not allowed');
      });

      it('should block localhost with port and path combinations', async () => {
        const attackVectors = [
          'user@localhost:8080/admin',
          'user@127.0.0.1:3000/api/internal', 
          'user@localhost:1234/secret.txt?',
          'user@127.0.0.1:9000/config',
          'user@localhost:7000/admin/restricted'
        ];

        for (const maliciousAddress of attackVectors) {
          await expect(webfinger.lookup(maliciousAddress))
            .rejects.toThrow('private or internal addresses are not allowed');
        }
      });

      it('should block internal network probing attempts', async () => {
        const internalProbes = [
          'user@192.168.1.100:22/ssh',
          'user@10.0.0.1:80/admin',
          'user@172.16.0.1:443/internal',
          'user@169.254.169.254:80/latest/meta-data'  // AWS metadata service
        ];

        for (const probe of internalProbes) {
          await expect(webfinger.lookup(probe))
            .rejects.toThrow('private or internal addresses are not allowed');
        }
      });
    });

    describe('Host Canonicalization', () => {
      it('should block non-canonical loopback spellings before network access', async () => {
        const originalFetch = globalThis.fetch;
        let fetchCalled = false;

        globalThis.fetch = async () => {
          fetchCalled = true;
          throw new Error('Network request should not be made for blocked private hosts');
        };

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });

          const attackVectors = [
            'test@2130706433',
            'test@0x7f000001',
            'test@0177.0.0.1',
            'test@127.1',
            'test@2130706433:8080'
          ];

          for (const maliciousAddress of attackVectors) {
            await expect(secureWebfinger.lookup(maliciousAddress))
              .rejects.toThrow('private or internal addresses are not allowed');
          }

          expect(fetchCalled).toBe(false);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should preserve explicit default ports for public hosts after normalization', async () => {
        const originalFetch = globalThis.fetch;
        const requestedUrls: string[] = [];

        globalThis.fetch = async (url: string | Request) => {
          requestedUrls.push(typeof url === 'string' ? url : url.url);
          return new Response(JSON.stringify({
            subject: 'acct:test@example.com:80',
            links: []
          }), {
            status: 200,
            headers: { 'content-type': 'application/jrd+json' }
          });
        };

        try {
          const permissiveWf = new WebFinger({
            allow_private_addresses: true,
            request_timeout: 1000,
            uri_fallback: false
          });

          const result = await permissiveWf.lookup('test@example.com:80');
          expect(result.object.subject).toBe('acct:test@example.com:80');
          expect(requestedUrls).toEqual([
            'https://example.com:80/.well-known/webfinger?resource=acct:test@example.com:80'
          ]);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      describe('internationalized handles', () => {
        function captureRequests() {
          const requestedUrls: string[] = [];
          globalThis.fetch = async (url: string | Request) => {
            requestedUrls.push(typeof url === 'string' ? url : url.url);
            return new Response(JSON.stringify({ subject: 'acct:x', links: [] }), {
              status: 200,
              headers: { 'content-type': 'application/jrd+json' }
            });
          };
          return requestedUrls;
        }

        const permissiveWf = () => new WebFinger({
          allow_private_addresses: true,
          request_timeout: 1000,
          uri_fallback: false
        });

        it('should send an A-label host and percent-encoded userpart for non-ASCII handles', async () => {
          const originalFetch = globalThis.fetch;
          const requestedUrls = captureRequests();
          try {
            await permissiveWf().lookup('jürgen@müller.example');
            expect(requestedUrls).toEqual([
              'https://xn--mller-kva.example/.well-known/webfinger?resource=acct:j%C3%BCrgen@xn--mller-kva.example'
            ]);
          } finally {
            globalThis.fetch = originalFetch;
          }
        });

        it('should handle non-Latin scripts in both userpart and domain', async () => {
          const originalFetch = globalThis.fetch;
          const requestedUrls = captureRequests();
          try {
            await permissiveWf().lookup('玛丽@例子.测试');
            expect(requestedUrls).toEqual([
              'https://xn--fsqu00a.xn--0zwm56d/.well-known/webfinger?resource=acct:%E7%8E%9B%E4%B8%BD@xn--fsqu00a.xn--0zwm56d'
            ]);
          } finally {
            globalThis.fetch = originalFetch;
          }
        });

        it('should NFC-normalize the userpart', async () => {
          const originalFetch = globalThis.fetch;
          const requestedUrls = captureRequests();
          try {
            // 'u' + combining diaeresis (NFD) should be sent as precomposed 'ü' (NFC)
            await permissiveWf().lookup('ju\u0308rgen@example.com');
            expect(requestedUrls).toEqual([
              'https://example.com/.well-known/webfinger?resource=acct:j%C3%BCrgen@example.com'
            ]);
          } finally {
            globalThis.fetch = originalFetch;
          }
        });

        it('should not double the scheme for acct:-prefixed addresses', async () => {
          const originalFetch = globalThis.fetch;
          const requestedUrls = captureRequests();
          try {
            await permissiveWf().lookup('acct:jürgen@müller.example');
            expect(requestedUrls).toEqual([
              'https://xn--mller-kva.example/.well-known/webfinger?resource=acct:j%C3%BCrgen@xn--mller-kva.example'
            ]);
          } finally {
            globalThis.fetch = originalFetch;
          }
        });

        it('should percent-encode non-ASCII characters in URI-form resources', async () => {
          const originalFetch = globalThis.fetch;
          const requestedUrls = captureRequests();
          try {
            await permissiveWf().lookup('https://müller.example/@jürgen');
            expect(requestedUrls).toEqual([
              'https://xn--mller-kva.example/.well-known/webfinger?resource=https://m%C3%BCller.example/@j%C3%BCrgen'
            ]);
          } finally {
            globalThis.fetch = originalFetch;
          }
        });
      });

      it('should block NAT64 embeddings of private IPv4 addresses', async () => {
        const originalFetch = globalThis.fetch;
        let fetchCalled = false;

        globalThis.fetch = async () => {
          fetchCalled = true;
          throw new Error('Network request should not be made for blocked private hosts');
        };

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          const attackVectors = [
            'test@[64:ff9b::127.0.0.1]',
            'test@[64:ff9b::7f00:1]',
            'test@[64:ff9b::10.0.0.1]',
            'test@[64:ff9b::10.0.0.1]:8080',
            'test@[64:ff9b::192.168.0.1]',
            'test@[64:ff9b::172.16.5.1]',
            'test@[64:ff9b::169.254.169.254]',
            'http://[64:ff9b::10.1.2.3]/admin'
          ];

          for (const maliciousAddress of attackVectors) {
            await expect(secureWebfinger.lookup(maliciousAddress))
              .rejects.toThrow('private or internal addresses are not allowed');
          }

          const requestedUrls: string[] = [];
          globalThis.fetch = async (url: string | Request) => {
            requestedUrls.push(typeof url === 'string' ? url : url.url);
            return new Response(null, {
              status: 302,
              headers: { location: 'http://[64:ff9b::169.254.169.254]/latest/meta-data/' }
            });
          };

          await expect(secureWebfinger.lookup('test@example.com'))
            .rejects.toThrow('redirect to private or internal address blocked');
          expect(requestedUrls).toEqual([
            'https://example.com/.well-known/webfinger?resource=acct:test@example.com'
          ]);

          expect(fetchCalled).toBe(false);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should allow NAT64 embeddings of public IPv4 addresses', async () => {
        const originalFetch = globalThis.fetch;
        const requestedUrls: string[] = [];

        globalThis.fetch = async (url: string | Request) => {
          requestedUrls.push(typeof url === 'string' ? url : url.url);
          return new Response(JSON.stringify({ subject: 'acct:test', links: [] }), {
            status: 200,
            headers: { 'content-type': 'application/jrd+json' }
          });
        };

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          await secureWebfinger.lookup('test@[64:ff9b::8.8.8.8]');
          expect(requestedUrls).toEqual([
            'https://[64:ff9b::808:808]/.well-known/webfinger?resource=acct:test@%5B64:ff9b::808:808%5D'
          ]);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should block the local-use NAT64 prefix (64:ff9b:1::/48)', async () => {
        const originalFetch = globalThis.fetch;
        let fetchCalled = false;

        globalThis.fetch = async () => {
          fetchCalled = true;
          throw new Error('Network request should not be made for blocked private hosts');
        };

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          // RFC 8215 local-use prefix. Where the IPv4 address sits depends on
          // the prefix length the operator picks (RFC 6052 §2.2), so the
          // whole /48 is blocked.
          const attackVectors = [
            'test@[64:ff9b:1:a9fe:a9:fe00::]', // 169.254.169.254, /48 layout
            'test@[64:ff9b:1:abcd::a9fe:a9fe]', // 169.254.169.254, /96 sub-prefix
            'test@[64:ff9b:1:808:8:800::]' // 8.8.8.8, still non-global
          ];

          for (const maliciousAddress of attackVectors) {
            await expect(secureWebfinger.lookup(maliciousAddress))
              .rejects.toThrow('private or internal addresses are not allowed');
          }

          const requestedUrls: string[] = [];
          globalThis.fetch = async (url: string | Request) => {
            requestedUrls.push(typeof url === 'string' ? url : url.url);
            return new Response(null, {
              status: 302,
              headers: { location: 'http://[64:ff9b:1:a9fe:a9:fe00::]/latest/meta-data/' }
            });
          };

          await expect(secureWebfinger.lookup('test@example.com'))
            .rejects.toThrow('redirect to private or internal address blocked');
          expect(requestedUrls).toEqual([
            'https://example.com/.well-known/webfinger?resource=acct:test@example.com'
          ]);

          expect(fetchCalled).toBe(false);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should block redirects to non-canonical loopback spellings', async () => {
        const originalFetch = globalThis.fetch;

        try {
          const redirectTargets = [
            'http://2130706433/internal',
            'http://0x7f000001/internal',
            'http://127.1/internal'
          ];

          for (const redirectTarget of redirectTargets) {
            const requestedUrls: string[] = [];

            globalThis.fetch = async (url: string | Request) => {
              requestedUrls.push(typeof url === 'string' ? url : url.url);
              return new Response(null, {
                status: 302,
                headers: { location: redirectTarget }
              });
            };

            const secureWebfinger = new WebFinger({
              allow_private_addresses: false,
              request_timeout: 1000,
              uri_fallback: false
            });

            await expect(secureWebfinger.lookup('test@example.com'))
              .rejects.toThrow('redirect to private or internal address blocked');

            expect(requestedUrls).toEqual([
              'https://example.com/.well-known/webfinger?resource=acct:test@example.com'
            ]);
          }
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it('should block redirects whose hostname resolves to a private IPv4 address', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        let sneakyLookupAttempted = false;
        const mockDns = {
          resolve4: async (hostname: string) => {
            if (hostname === 'initial-source.example') return ['8.8.8.8'];
            if (hostname === 'sneaky-target.example') {
              sneakyLookupAttempted = true;
              return ['127.0.0.1'];
            }
            return [];
          },
          resolve6: async () => []
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;

        globalThis.fetch = async () => new Response(null, {
          status: 302,
          headers: { location: 'https://sneaky-target.example/.well-known/webfinger' }
        });

        try {
          const wf = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          await expect(wf.lookup('test@initial-source.example'))
            .rejects.toThrow('redirect to private or internal address blocked');
          expect(sneakyLookupAttempted).toBe(true);
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });

      it('should block redirects whose hostname resolves to a private IPv6 address', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        const mockDns = {
          resolve4: async () => [],
          resolve6: async (hostname: string) => {
            if (hostname === 'initial-source.example') return ['2001:db8::1'];
            if (hostname === 'sneaky-target.example') return ['::1'];
            return [];
          }
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;

        globalThis.fetch = async () => new Response(null, {
          status: 302,
          headers: { location: 'https://sneaky-target.example/.well-known/webfinger' }
        });

        try {
          const wf = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          await expect(wf.lookup('test@initial-source.example'))
            .rejects.toThrow('redirect to private or internal address blocked');
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });
    });

    describe('DNS Resolution SSRF Protection', () => {
      it('should have DNS resolution protection available in Node.js environments', () => {
        const secureWebfinger = new WebFinger({
          allow_private_addresses: false,
          request_timeout: 1000
        });
        
        // We can't easily test actual DNS resolution without external dependencies,
        // but we can verify the WebFinger instance is properly configured
        expect(secureWebfinger).toBeDefined();
      });

      it('should perform DNS resolution in Node.js environment and block private IPs', async () => {
        const originalProcess = global.process;

        let dnsResolveCalled = false;
        let resolvedHostname = '';

        const mockDns = {
          resolve4: async (hostname: string) => {
            dnsResolveCalled = true;
            resolvedHostname = hostname;
            return ['127.0.0.1']; // Return localhost IP to trigger SSRF protection
          },
          resolve6: async () => []
        };

        // Set up Node.js environment simulation with a mock dns builtin
        global.process = createMockNodeProcess(mockDns) as MockProcess;

        try {
          const webfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });
          
          // Test DNS validation through the lookup method
          await expect(webfinger.lookup('test@malicious-domain.com'))
            .rejects.toThrow('resolves to private address');
          
          // Verify DNS was called
          expect(dnsResolveCalled).toBe(true);
          expect(resolvedHostname).toBe('malicious-domain.com');
        } finally {
          global.process = originalProcess;
        }
      });

      it('should skip DNS resolution for IP addresses', async () => {
        const originalProcess = global.process;

        let dnsResolveCalled = false;
        const mockDns = {
          resolve4: async () => {
            dnsResolveCalled = true;
            return [];
          },
          resolve6: async () => []
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });
          
          // Should be blocked by isPrivateAddress, not DNS resolution
          await expect(secureWebfinger.lookup('test@127.0.0.1'))
            .rejects.toThrow('private or internal addresses are not allowed');
          
          // DNS should not have been called since it's already an IP
          expect(dnsResolveCalled).toBe(false);
        } finally {
          global.process = originalProcess;
        }
      });

      it('should skip DNS resolution for localhost', async () => {
        const originalProcess = global.process;

        let dnsResolveCalled = false;
        const mockDns = {
          resolve4: async () => {
            dnsResolveCalled = true;
            return [];
          },
          resolve6: async () => []
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });
          
          await expect(secureWebfinger.lookup('test@localhost'))
            .rejects.toThrow('private or internal addresses are not allowed');
          
          // DNS should not have been called for localhost
          expect(dnsResolveCalled).toBe(false);
        } finally {
          global.process = originalProcess;
        }
      });

      it('should block hosts-file names that DNS record queries miss', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        let fetchCalled = false;
        const requestedUrls: string[] = [];
        const mockDns = {
          resolve4: async () => {
            throw new Error('ENOTFOUND');
          },
          resolve6: async () => {
            throw new Error('ENOTFOUND');
          },
          lookup: async (hostname: string) => {
            if (hostname === 'ip6-localhost') {
              return [{ address: '::1', family: 6 }];
            }
            return [{ address: '8.8.8.8', family: 4 }];
          }
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;
        globalThis.fetch = async () => {
          fetchCalled = true;
          throw new Error('network should not be contacted');
        };

        try {
          const wf = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          await expect(wf.lookup('user@ip6-localhost'))
            .rejects.toThrow('hostname ip6-localhost resolves to private address ::1');
          expect(fetchCalled).toBe(false);

          globalThis.fetch = async (url: string | Request) => {
            requestedUrls.push(typeof url === 'string' ? url : url.url);
            return new Response(null, {
              status: 302,
              headers: { location: 'https://ip6-localhost:8443/secret' }
            });
          };

          await expect(wf.lookup('user@example.com'))
            .rejects.toThrow('redirect to private or internal address blocked');
          expect(requestedUrls).toEqual([
            'https://example.com/.well-known/webfinger?resource=acct:user@example.com'
          ]);
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });

      it('should block when the system resolver disagrees with public DNS', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;
        let fetchCalled = false;

        const mockDns = {
          resolve4: async () => ['8.8.8.8'],
          resolve6: async () => [],
          lookup: async () => [{ address: '127.0.0.1', family: 4 }]
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;
        globalThis.fetch = async () => {
          fetchCalled = true;
          throw new Error('Network request should not be made');
        };

        try {
          const webfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000,
            uri_fallback: false
          });

          await expect(webfinger.lookup('user@internal.example'))
            .rejects.toThrow('resolves to private address 127.0.0.1');
          expect(fetchCalled).toBe(false);
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });

      it('should allow domains that resolve to public IPs', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        let dnsResolveCalled = false;
        const mockDns = {
          resolve4: async () => {
            dnsResolveCalled = true;
            return ['8.8.8.8']; // Public DNS server IP
          },
          resolve6: async () => []
        };

        global.process = createMockNodeProcess(mockDns) as MockProcess;

        // Mock fetch to simulate network request
        globalThis.fetch = () => Promise.reject(new Error('Network error'));
        
        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });
          
          // Should fail with network error, not DNS security error
          await expect(secureWebfinger.lookup('test@public-domain.com'))
            .rejects.toThrow('Network error');
          
          expect(dnsResolveCalled).toBe(true);
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });

      it('should not perform DNS resolution in browser environments', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        // Simulate browser environment (no process.versions.node)
        delete (global as Record<string, unknown>).process;

        globalThis.fetch = () => Promise.reject(new Error('Network error'));

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });

          // Should fail with network error, DNS resolution should be skipped
          // (lookup must not crash trying to access the missing process object)
          await expect(secureWebfinger.lookup('test@example.com'))
            .rejects.toThrow('Network error');
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });

      it('should skip DNS resolution on runtimes without process.getBuiltinModule', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        // Simulate an older Node.js runtime (< 20.16) with no getBuiltinModule
        global.process = { versions: { node: '18.0.0' } } as MockProcess;

        globalThis.fetch = () => Promise.reject(new Error('Network error'));

        try {
          const secureWebfinger = new WebFinger({
            allow_private_addresses: false,
            request_timeout: 1000
          });

          // Should fall through to the network request, not crash
          await expect(secureWebfinger.lookup('test@example.com'))
            .rejects.toThrow('Network error');
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });

      it('should allow private addresses when allow_private_addresses is true', async () => {
        const permissiveWf = new WebFinger({
          allow_private_addresses: true,
          request_timeout: 100
        });
        
        // These should not be blocked by DNS validation when private addresses are allowed
        // Test with localhost which should be allowed through due to config
        try {
          await permissiveWf.lookup('test@localhost');
        } catch (error) {
          // Should fail with network error, not DNS resolution security error
          expect(error.message).not.toContain('resolves to private address');
          expect(error.message).not.toContain('private or internal addresses are not allowed');
        }
      });

      it('should skip DNS resolution when allow_private_addresses is true', async () => {
        const originalProcess = global.process;
        const originalFetch = globalThis.fetch;

        let dnsResolveCalled = false;
        const mockDns = {
          resolve4: async () => {
            dnsResolveCalled = true;
            return ['127.0.0.1']; // This would normally trigger SSRF protection
          },
          resolve6: async () => []
        };

        // Set up Node.js environment simulation with a mock dns builtin
        global.process = createMockNodeProcess(mockDns) as MockProcess;

        // Mock fetch to prevent real network requests
        globalThis.fetch = async () => {
          throw new Error('Network error - should not reach here');
        };
        
        try {
          const permissiveWf = new WebFinger({
            allow_private_addresses: true,
            request_timeout: 100
          });
          
          // Try to lookup a domain that would normally trigger DNS resolution
          try {
            await permissiveWf.lookup('test@malicious-domain.example');
          } catch (error) {
            // Should fail with network error, not DNS validation error
            expect(error.message).toBe('Network error - should not reach here');
          }
          
          // Verify DNS resolution was NOT called when allow_private_addresses is true
          expect(dnsResolveCalled).toBe(false);
        } finally {
          global.process = originalProcess;
          globalThis.fetch = originalFetch;
        }
      });
    });

    describe('Security Configuration', () => {
      it('should have security features properly configured', () => {
        const testWf = new WebFinger({ 
          allow_private_addresses: false,
          request_timeout: 1000 
        });
        
        expect(testWf.config.allow_private_addresses).toBe(false);
        expect(testWf).toBeDefined();
      });
    });
  });

  describe('HTTP Fallback Bug', () => {
    it('should fallback to HTTP when tls_only is false and HTTPS fails', async () => {
      const originalFetch = globalThis.fetch;
      let requestCount = 0;
      
      globalThis.fetch = async (url: string | Request) => {
        requestCount++;
        const urlString = typeof url === 'string' ? url : url.url;
        
        if (urlString.startsWith('https://')) {
          throw new Error('HTTPS failed');
        } else if (urlString.startsWith('http://')) {
          return new Response(JSON.stringify({
            subject: 'acct:test@example.com',
            links: []
          }), {
            status: 200,
            headers: { 'content-type': 'application/jrd+json' }
          });
        }
        throw new Error('Unexpected protocol');
      };

      try {
        const webfinger = new WebFinger({
          tls_only: false,
          uri_fallback: false,

          allow_private_addresses: true
        });
        
        const result = await webfinger.lookup('test@example.com');
        expect(result.object.subject).toBe('acct:test@example.com');
        expect(requestCount).toBe(2); // Should make HTTPS then HTTP request
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should NOT fallback to HTTP when tls_only is true (default)', async () => {
      const originalFetch = globalThis.fetch;
      let httpAttempted = false;
      
      globalThis.fetch = async (url: string | Request) => {
        const urlString = typeof url === 'string' ? url : url.url;
        
        if (urlString.startsWith('https://')) {
          throw new Error('HTTPS failed');
        } else if (urlString.startsWith('http://')) {
          httpAttempted = true;
          return new Response('Should not reach HTTP', { status: 200 });
        }
        throw new Error('Unexpected protocol');
      };

      try {
        const webfinger = new WebFinger({
          uri_fallback: false,

          allow_private_addresses: true
          // tls_only defaults to true
        });
        
        await expect(webfinger.lookup('test@example.com')).rejects.toThrow();
        expect(httpAttempted).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Request Timeout', () => {
    it('should timeout a stalled request attempt', async () => {
      const originalFetch = globalThis.fetch;
      let abortCount = 0;

      globalThis.fetch = createAbortablePendingFetch(() => {
        abortCount++;
      });

      try {
        const timeoutWf = new WebFinger({
          allow_private_addresses: true,
          request_timeout: 20,
          uri_fallback: false
        });

        await expect(timeoutWf.lookup('test@example.com'))
          .rejects.toThrow('request timed out');

        expect(abortCount).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should fallback to HTTP after an HTTPS timeout when tls_only is false', async () => {
      const originalFetch = globalThis.fetch;
      let requestCount = 0;
      let abortCount = 0;

      globalThis.fetch = (url: string | Request, init?: RequestInit) => {
        requestCount++;
        const urlString = typeof url === 'string' ? url : url.url;

        if (urlString.startsWith('https://')) {
          return createAbortablePendingFetch(() => {
            abortCount++;
          })(url, init);
        }

        return Promise.resolve(new Response(JSON.stringify({
          subject: 'acct:test@example.com',
          links: []
        }), {
          status: 200,
          headers: { 'content-type': 'application/jrd+json' }
        }));
      };

      try {
        const timeoutWf = new WebFinger({
          allow_private_addresses: true,
          request_timeout: 20,
          tls_only: false,
          uri_fallback: false
        });

        const result = await timeoutWf.lookup('test@example.com');
        expect(result.object.subject).toBe('acct:test@example.com');
        expect(requestCount).toBe(2);
        expect(abortCount).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should timeout when headers arrive but the body stalls', async () => {
      const originalFetch = globalThis.fetch;
      let bodyAbortCount = 0;

      globalThis.fetch = (_url: string | Request, init?: RequestInit) => {
        const signal = init?.signal;
        const body = new ReadableStream({
          start(controller) {
            if (!signal) return;
            const onAbort = () => {
              bodyAbortCount++;
              controller.error(createAbortError());
            };
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
          }
        });

        return Promise.resolve(new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/jrd+json' }
        }));
      };

      try {
        const timeoutWf = new WebFinger({
          allow_private_addresses: true,
          request_timeout: 20,
          uri_fallback: false
        });

        await expect(timeoutWf.lookup('test@example.com'))
          .rejects.toThrow('request timed out');

        expect(bodyAbortCount).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('should give redirect follow-up requests their own timeout budget', async () => {
      const originalFetch = globalThis.fetch;
      const requestedUrls: string[] = [];
      let abortCount = 0;

      globalThis.fetch = (url: string | Request, init?: RequestInit) => {
        const urlString = typeof url === 'string' ? url : url.url;
        requestedUrls.push(urlString);

        if (requestedUrls.length === 1) {
          return Promise.resolve(new Response(null, {
            status: 302,
            headers: {
              location: 'https://redirected.example/.well-known/webfinger?resource=acct:test@example.com'
            }
          }));
        }

        return createAbortablePendingFetch(() => {
          abortCount++;
        })(url, init);
      };

      try {
        const timeoutWf = new WebFinger({
          allow_private_addresses: true,
          request_timeout: 20,
          uri_fallback: false
        });

        await expect(timeoutWf.lookup('test@example.com'))
          .rejects.toThrow('request timed out');

        expect(requestedUrls).toEqual([
          'https://example.com/.well-known/webfinger?resource=acct:test@example.com',
          'https://redirected.example/.well-known/webfinger?resource=acct:test@example.com'
        ]);
        expect(abortCount).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Content-Type Warnings', () => {
    it('should debug log when server returns application/json', async () => {
      const originalFetch = globalThis.fetch;
      const originalConsoleDebug = console.debug;
      let debugMessage = '';

      // Mock console.debug to capture debug messages
      console.debug = (message: string) => {
        debugMessage = message;
      };

      // Mock fetch to return application/json instead of application/jrd+json
      globalThis.fetch = async () => {
        return new Response(JSON.stringify({
          subject: 'acct:test@example.com',
          links: []
        }), {
          status: 200,
          headers: {
            'content-type': 'application/json'
          }
        });
      };

      try {
        const testWf = new WebFinger({ 
          request_timeout: 1000,
          allow_private_addresses: true // Allow example.com for testing
        });
        await testWf.lookup('test@example.com');
        
        expect(debugMessage).toContain('WebFinger: Server uses "application/json"');
        expect(debugMessage).toContain('RFC 7033 recommended "application/jrd+json"');
      } finally {
        globalThis.fetch = originalFetch;
        console.debug = originalConsoleDebug;
      }
    });

    it('should warn when server returns unexpected content type', async () => {
      const originalFetch = globalThis.fetch;
      const originalConsoleWarn = console.warn;
      let warningMessage = '';

      // Mock console.warn to capture warnings
      console.warn = (message: string) => {
        warningMessage = message;
      };

      // Mock fetch to return unexpected content type
      globalThis.fetch = async () => {
        return new Response(JSON.stringify({
          subject: 'acct:test@example.com',
          links: []
        }), {
          status: 200,
          headers: {
            'content-type': 'text/html'
          }
        });
      };

      try {
        const testWf = new WebFinger({ 
          request_timeout: 1000,
          allow_private_addresses: true // Allow example.com for testing
        });
        await testWf.lookup('test@example.com');
        
        expect(warningMessage).toContain('WebFinger: Server returned unexpected content-type "text/html"');
        expect(warningMessage).toContain('RFC 7033');
      } finally {
        globalThis.fetch = originalFetch;
        console.warn = originalConsoleWarn;
      }
    });

    it('should not warn when server returns correct content type', async () => {
      const originalFetch = globalThis.fetch;
      const originalConsoleWarn = console.warn;
      const originalConsoleDebug = console.debug;
      let warningCalled = false;
      let debugCalled = false;

      // Mock console functions to detect if they're called
      console.warn = () => { warningCalled = true; };
      console.debug = () => { debugCalled = true; };

      // Mock fetch to return correct application/jrd+json
      globalThis.fetch = async () => {
        return new Response(JSON.stringify({
          subject: 'acct:test@example.com',
          links: []
        }), {
          status: 200,
          headers: {
            'content-type': 'application/jrd+json'
          }
        });
      };

      try {
        const testWf = new WebFinger({ 
          request_timeout: 1000,
          allow_private_addresses: true // Allow example.com for testing
        });
        await testWf.lookup('test@example.com');
        
        expect(warningCalled).toBe(false);
        expect(debugCalled).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
        console.warn = originalConsoleWarn;
        console.debug = originalConsoleDebug;
      }
    });

    it('should handle content-type with charset parameter', async () => {
      const originalFetch = globalThis.fetch;
      const originalConsoleDebug = console.debug;
      let debugMessage = '';

      console.debug = (message: string) => {
        debugMessage = message;
      };

      // Mock fetch to return application/json with charset
      globalThis.fetch = async () => {
        return new Response(JSON.stringify({
          subject: 'acct:test@example.com',
          links: []
        }), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8'
          }
        });
      };

      try {
        const testWf = new WebFinger({ 
          request_timeout: 1000,
          allow_private_addresses: true // Allow example.com for testing
        });
        await testWf.lookup('test@example.com');
        
        expect(debugMessage).toContain('WebFinger: Server uses "application/json"');
      } finally {
        globalThis.fetch = originalFetch;
        console.debug = originalConsoleDebug;
      }
    });
  });

  describe('RFC 7033 Link Properties', () => {
    it('should preserve link properties objects instead of converting to string', async () => {
      const originalFetch = globalThis.fetch;

      globalThis.fetch = async () => {
        return new Response(JSON.stringify({
          subject: 'acct:test@example.com',
          links: [
            {
              rel: 'http://webfinger.net/rel/avatar',
              href: 'https://example.com/avatar.png',
              type: 'image/png',
              properties: {
                'http://example.com/ns/size': '128',
                'http://example.com/ns/default': null
              }
            }
          ]
        }), {
          status: 200,
          headers: { 'content-type': 'application/jrd+json' }
        });
      };

      try {
        const testWf = new WebFinger({
          request_timeout: 1000,
          allow_private_addresses: true
        });
        const result = await testWf.lookup('test@example.com');

        const avatarLinks = result.idx.links.avatar;
        expect(avatarLinks).toHaveLength(1);
        expect(avatarLinks[0].href).toBe('https://example.com/avatar.png');
        expect(typeof avatarLinks[0].properties).toBe('object');
        expect(avatarLinks[0].properties).toEqual({
          'http://example.com/ns/size': '128',
          'http://example.com/ns/default': null
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});

import dns from 'node:dns';

// Query the configured resolver directly for QQ endpoints. macOS lookup may
// still be waiting for an IPv6 response when the SDK login deadline expires.
const lookup = dns.lookup;
const resolver = new dns.Resolver({ timeout: 1500, tries: 2 });
dns.lookup = function (host, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const family = typeof options === 'number' ? options : options?.family;
  const endpoint = /^(bots|[a-z0-9-]+\.sgroup|grouppro\.grouppro)\.qq\.com$/i;
  const media = /(^|\.)(multimedia\.nt\.qq\.com(\.cn)?|qpic\.cn|gtimg\.cn)$/i;
  if ((!endpoint.test(host) && !media.test(host)) || family === 6 || family === 'IPv6') {
    return lookup(host, options, callback);
  }
  resolver.resolve4(host, (error, addresses) => {
    if (error || !addresses?.length) return lookup(host, options, callback);
    if (options?.all) return callback(null, addresses.map(address => ({ address, family: 4 })));
    callback(null, addresses[0], 4);
  });
};

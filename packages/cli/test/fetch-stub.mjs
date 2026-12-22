// Loaded into a CLI child before the network guard (NODE_OPTIONS --import, the caller's preload first): stands in for
// the real fetch, so a request the guard lets through never reaches the network and is named on stderr instead.
globalThis.fetch = async function fetchStub(input) {
  const target = typeof input === 'string' ? input : String(input?.url ?? input);
  process.stderr.write(`fetch stub: a request reached ${target}\n`);
  throw new TypeError('fetch stub: no network in tests');
};

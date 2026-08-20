// Maps a source event to the Slack thread that represents it, so later
// comments/updates reply into the right thread. In-memory implementation
// (a SQLite-backed one lands when we wire persistence).

class InMemoryThreadMap {
  constructor() {
    this._m = new Map();
  }

  _key(source, id) {
    return `${source}:${id}`;
  }

  set(source, id, ts) {
    this._m.set(this._key(source, id), ts);
  }

  get(source, id) {
    return this._m.get(this._key(source, id));
  }
}

module.exports = { InMemoryThreadMap };
